import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { snapshot } from '../codex.mjs'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xx-agent-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

test('file observations include ordinary subfiles but skip links, hidden files and temporary Office data', t => {
  const dir = temp(t)
  const work = join(dir, '工作')
  mkdirSync(join(work, '报表'), { recursive: true })
  writeFileSync(join(work, '报表', '汇总.xlsx'), 'fixture')
  writeFileSync(join(work, '.hidden'), 'fixture')
  writeFileSync(join(work, '~$临时文件.xlsx'), 'fixture')
  if (process.platform !== 'win32') symlinkSync(dir, join(work, 'outside'))
  assert.deepEqual(Array.from(snapshot(realpathSync.native(work)).files.keys()), [join('报表', '汇总.xlsx')])
})

async function until(predicate) {
  for (let i = 0; i < 240; i++) {
    if (predicate()) return
    await sleep(20)
  }
  assert.fail('fixture timed out')
}

test('loopback agent pairs, retries one batch without replaying work and recovers an interrupted receipt', {
  skip: process.platform === 'win32', timeout: 18000
}, async t => {
  const dir = temp(t)
  const folder = join(dir, 'work')
  const stateDir = join(dir, 'state')
  const codex = join(dir, 'fixture')
  const file = join(dir, 'config.json')
  const pairingCode = 'AABBCCDDEE'
  const expiresAt = new Date(Date.now() + 120000).toISOString()
  const task = {
    taskId: 'ct_test', type: 'start', gatewayToken: 'x'.repeat(43), instruction: '测试任务',
    model: 'mock', gatewayPath: '/api/computer/v1', expiresAt
  }
  let registered = 0, renewed = 0, paired = false, unauthorized = false, polls = 0
  const received = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const data = JSON.parse(raw)
    const answer = object => res.setHeader('content-type', 'application/json').end(JSON.stringify(object))
    if (req.url === '/api/computer/agent/register') {
      assert.equal(req.headers.authorization, 'Bearer provision')
      registered++
      answer({ deviceId: 'device', deviceToken: 'bound', pairingCode: 'EXPIRED', expiresAt: new Date(0).toISOString() })
      return
    }
    assert.equal(req.headers.authorization, 'Bearer bound')
    if (unauthorized) return res.writeHead(401).end()
    if (req.url === '/api/computer/agent/renew') {
      renewed++
      answer({ pairingCode, expiresAt })
    } else if (req.url === '/api/computer/agent/poll') {
      if (paired && !data.taskId) polls++
      answer({ paired, command: paired && !data.taskId ? task : undefined })
    } else {
      assert.equal(req.url, '/api/computer/agent/events')
      received.push(data)
      if (received.length === 1) return res.writeHead(503).end()
      answer({ ok: true, seq: data.seq })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  writeFileSync(file, JSON.stringify({ server: 'http://127.0.0.1:' + server.address().port, folder, stateDir, codex }))
  writeFileSync(codex, '#!' + process.execPath + '\n' + String.raw`
    const fs = require('node:fs')
    const reply = data => console.log(JSON.stringify(data))
    const threadId = 'test-id', turnId = 'turn-id'
    require('node:readline').createInterface({ input: process.stdin }).on('line', text => {
      const { id, params: p } = JSON.parse(text)
      if (id === 1) reply({id, result:{}})
      if (id === 2) reply({ id, result: {thread: {id:threadId}, modelProvider:p.modelProvider, cwd:p.cwd,
        activePermissionProfile:{id:p.permissions}, approvalPolicy:p.approvalPolicy,
        sandbox:{type:'workspaceWrite', networkAccess:false, excludeTmpdirEnvVar:true, excludeSlashTmp:true, writableRoots:[]},
        runtimeWorkspaceRoots:p.runtimeWorkspaceRoots} })
      if (id === 3) {
        fs.appendFileSync('created.txt','once')
        reply({ id, result: { turn:{id:turnId,status:'inProgress'} } })
        reply({ method:'item/completed', params:{threadId,turnId,item:{type:'agentMessage',text:'已完成'}} })
        reply({ method:'turn/completed', params:{threadId,turn:{id:turnId,status:'completed'}} })
      }
    })
  `, { mode: 0o700 })
  let logs = ''
  function launch() {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'agent.mjs'), '--config', file, '--test-loopback'],
      { env: { ...process.env, COMPUTER_ENROLLMENT_KEY: 'provision' }, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', data => { logs += data })
    child.stderr.on('data', data => { logs += data })
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
    return child
  }
  const first = launch()
  await until(() => logs.includes(pairingCode))
  assert.equal(renewed, 1)
  paired = true
  await until(() => received.some(x => x.status === 'completed') && polls >= 3)
  assert.deepEqual(received[0], received[1])
  assert.ok(received.flatMap(r => r.events).some(e => e.kind === 'file' && e.text === 'created.txt'))
  assert.equal(readFileSync(join(folder, 'created.txt'), 'utf8'), 'once')
  writeFileSync(join(stateDir, 'stop-agent'), '')
  await once(first, 'close')
  assert.equal(first.exitCode, 0)
  assert.equal(existsSync(join(stateDir, 'stop-agent')), false)
  const progress = join(stateDir, 'progress.json')
  assert.ok(!existsSync(progress))
  writeFileSync(progress, JSON.stringify({ taskId: 'previous', seq: 4,
    batch: { taskId: 'previous', seq: 4, events: [{ kind: 'status', text: 'pending' }] } }))
  const second = launch()
  await until(() => received.some(x => x.taskId === 'previous' && x.status === 'failed'))
  assert.deepEqual(received.filter(x => x.taskId === 'previous').map(x => x.seq), [4, 5])
  unauthorized = true
  await once(second, 'close')
  assert.equal(second.exitCode, 1)
  assert.equal(registered, 1)
  assert.equal(readFileSync(join(folder, 'created.txt'), 'utf8'), 'once')
  assert.ok(!logs.includes('provision') && !logs.includes('bound') && !logs.includes(task.gatewayToken))
})
