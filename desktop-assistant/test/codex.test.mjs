import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { runTurn, validCommand } from '../codex.mjs'
import { readConfig } from '../config.mjs'

const gatewayToken = 'x'.repeat(43)
const turn = {
  taskId: 'ct_a', type: 'start', instruction: '写入测试文件', gatewayToken,
  expiresAt: new Date(Date.now() + 60000).toISOString(), model: 'test-executor', gatewayPath: '/api/computer/v1'
}
test('rejects an unauthorized endpoint, model, binding or expired lease', () => {
  assert.equal(validCommand(turn), true)
  for (const modified of [{ gatewayPath: '//other.invalid' }, { gatewayToken: 'bad' }, { threadId: '../other' },
    { expiresAt: new Date(0).toISOString() }, { model: 'inject\nkey' }]) {
    assert.equal(validCommand({ ...turn, ...modified }), false)
  }
})

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'xx-codex-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { codex: process.execPath, server: 'https://work.invalid', root, stateDir: join(root, 'state'), folder: join(root, 'work') }
}
test('restricts local paths and HTTP testing', t => {
  const config = temporary(t)
  const file = join(config.root, 'config.json')
  writeFileSync(file, JSON.stringify(config))
  assert.ok(readConfig(file))
  assert.throws(() => readConfig(file, true))
  writeFileSync(file, JSON.stringify({ ...config, server: 'http://127.0.0.1:1234' }))
  assert.throws(() => readConfig(file))
  assert.ok(readConfig(file, true))
  writeFileSync(file, JSON.stringify({ ...config, folder: config.root }))
  assert.throws(() => readConfig(file))
})

function sse(res, item) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const r = { id: 'resp_' + item.id, status: 'in_progress', object: 'response', output: [], model: turn.model }
  let seq = 0
  const emit = (type, body) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ sequence_number: seq++, type, ...body }) + '\n\n')
  emit('response.created', { response: r })
  emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [], arguments: '' } })
  if (item.type === 'message') {
    for (const delta of ['模拟', '回执']) emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta })
    emit('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: '模拟回执' })
  } else {
    emit('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments })
    emit('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: item.arguments })
  }
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', { response: { ...r, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
  res.end()
}

const cli = process.env.XIAOXIANG_TEST_CODEX
test('real local Codex with mock Responses executes, denies escape, resumes and stops', { skip: !cli, timeout: 35000 }, async t => {
  const options = temporary(t)
  const abort = new AbortController()
  const activeAbort = new AbortController()
  const returns = []
  const calls = []
  const srv = createServer(async (req, res) => {
    if (req.url !== '/api/computer/v1/responses' || req.headers.authorization !== 'Bearer ' + gatewayToken) return res.writeHead(403).end()
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    calls.push(body)
    const n = calls.length
    if (n === 1 || n === 3 || n === 6) {
      const cmd = n === 1
        ? 'test -z "$XX_TASK_TOKEN" && printf "isolated" > result.txt && cat result.txt'
        : n === 3 ? 'cat ../outside.txt' : 'sleep 1.2 && printf late > late.txt'
      sse(res, { id: 'fc_' + n, type: 'function_call', call_id: 'call_' + n, name: 'exec_command',
        arguments: JSON.stringify({ cmd, login: false }), status: 'completed' })
    } else if (n === 2 || n === 4) {
      returns.push(body.input.filter(x => x.type === 'function_call_output').at(-1)?.output)
      sse(res, { type: 'message', id: 'msg_' + n, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '模拟回执', annotations: [] }] })
    } else {
      setTimeout(() => abort.abort(), 20)
    }
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => { srv.closeAllConnections(); srv.close() })
  const file = join(options.root, 'config.json')
  writeFileSync(file, JSON.stringify({ ...options, server: 'http://127.0.0.1:' + srv.address().port, codex: cli }))
  const config = readConfig(file, true)
  writeFileSync(join(config.folder, '..', 'outside.txt'), 'sibling-file-content')
  const events = []
  const emit = (kind, text) => {
    events.push({ kind, text })
    if (kind === 'command' && text.includes('late.txt')) setTimeout(() => activeAbort.abort(), 100)
  }
  const first = await runTurn(config, turn, emit, abort.signal)
  assert.equal(first, 'completed', JSON.stringify({ events, returns }))
  assert.ok(returns[0].includes('isolated'))
  assert.ok(existsSync(join(config.folder, 'result.txt')))
  assert.equal(readFileSync(join(config.folder, 'result.txt'), 'utf8'), 'isolated')
  assert.equal(events.filter(e => e.kind === 'delta').map(e => e.text).join(''), '模拟回执')
  assert.equal(events.find(e => e.kind === 'message').text, '模拟回执')
  const threadId = events.find(e => e.kind === 'thread').text
  const followup = { ...turn, threadId, taskId: 'ct_b', instruction: '拒绝越界读取' }
  const second = await runTurn(config, followup, emit, abort.signal)
  // 0.179 reports the denied command; 0.178 can report only the text turn.
  // In either case a successful local operation must never be inferred.
  if (events.some(e => e.kind === 'error')) {
    assert.equal(second, 'failed')
    assert.ok(events.some(e => e.kind === 'error' && e.text.includes('本机操作未成功')))
  } else {
    assert.equal(second, 'completed')
    assert.match(events.at(-1).text, /没有可核实的本机操作/)
  }
  assert.match(returns[1], /Operation not permitted|Permission denied|Access is denied|拒绝访问/i)
  assert.deepEqual(events.filter(e => e.kind === 'file').map(e => e.text), ['result.txt'])
  assert.ok(returns[1] && !returns[1].includes('sibling-file-content'), JSON.stringify(returns))
  const third = await runTurn(config, { ...followup, taskId: 'ct_c', instruction: '中止本轮' }, emit, abort.signal)
  assert.equal(third, 'cancelled', JSON.stringify(events))
  const fourth = await runTurn(config, { ...turn, taskId: 'ct_d', instruction: '取消运行中的命令' }, emit, activeAbort.signal)
  assert.ok(activeAbort.signal.aborted)
  assert.ok(['failed', 'cancelled'].includes(fourth))
  await new Promise(resolve => setTimeout(resolve, 1400))
  assert.equal(existsSync(join(config.folder, 'late.txt')), false)
  assert.equal(calls.length, 6)
  assert.ok(!JSON.stringify(calls).includes(gatewayToken))
})
