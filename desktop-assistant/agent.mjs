import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { readConfig, readJSON, saveJSON, privateDir } from './config.mjs'
import { runTurn, validCommand } from './codex.mjs'

process.umask(0o077)
const version = process.platform === 'darwin' ? '1.1.0' : '1.0.0'

class Problem extends Error {}
class HttpError extends Error {
  constructor(status) { super(); this.status = status }
}

function openPairPage(config, code) {
  if (!/^[A-HJ-NP-Z2-9]{10}$/.test(code)) throw new Problem('配对码格式无效。')
  // Only the workstation receives the fragment. Never put it in a query or send it to a shell.
  const url = config.server + '/computer/pair#code=' + code
  const opener = process.platform === 'win32'
    ? spawn(join(process.env.SystemRoot, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url],
      { windowsHide: true, stdio: 'ignore' })
    : spawn('/usr/bin/open', [url], { stdio: 'ignore' })
  opener.on('error', () => console.error('未能打开默认浏览器，请手动输入本机配对码。'))
  opener.unref()
}

function show(config, pair) {
  if (config.test) {
    console.log(JSON.stringify({ pairingCode: pair.pairingCode, expiresAt: pair.expiresAt }))
    return
  }
  if (pair.pairingCode) openPairPage(config, pair.pairingCode)
  const text = pair.notice || (pair.pairingCode
    ? '本机配对码  ' + pair.pairingCode + '\n\n请在打开的网页核对本机信息并确认绑定。若网页未打开，请在小象「电脑执行」输入此码，切勿转发。\n有效期至 ' + new Date(pair.expiresAt).toLocaleTimeString() + '。'
    : '此设备已经配对，请在小象工作台使用「电脑执行」。')
  const child = process.platform === 'win32'
    ? spawn(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "(New-Object -ComObject WScript.Shell).Popup($env:XX_NOTICE,600,'小象电脑助手',64) | Out-Null"],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, XX_NOTICE: text } })
    : spawn('/usr/bin/osascript', ['-e', 'on run argv', '-e',
      'display dialog (item 1 of argv) with title "小象电脑助手" buttons {"知道了"} default button 1 giving up after 600',
      '-e', 'end run', text], { stdio: 'ignore' })
  child.on('error', () => console.error('无法显示本机提示，请联系管理员检查桌面环境。'))
  child.unref()
  return child
}

async function post(config, token, action, body) {
  const response = await fetch(config.server + '/api/computer/agent/' + action, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new HttpError(response.status)
  }
  return response.json()
}

async function deviceSession(config) {
  const file = join(config.stateDir, 'device.json')
  const { folder, name, platform, server } = config
  if (!existsSync(file)) {
    const key = process.env.COMPUTER_ENROLLMENT_KEY ||
      (config.enrollmentFile && readFileSync(config.enrollmentFile, 'utf8').trim())
    const registration = await post(config, key, key ? 'register' : 'bootstrap', { name, platform, folder, version })
    const { deviceId, deviceToken, pairingCode, expiresAt } = registration
    if (!deviceId || !deviceToken || !pairingCode) throw new Problem('设备登记响应无效。')
    saveJSON(file, { deviceId, deviceToken, server, folder, pairingCode, expiresAt })
  }
  delete process.env.COMPUTER_ENROLLMENT_KEY
  const state = readJSON(file)
  if (state.server !== server || state.folder !== folder || !state.deviceToken) throw new Problem('绑定的服务地址或文件夹已变更，请管理员撤销旧设备后重新登记。')
  const api = (action, body = {}) => post(config, state.deviceToken, action, body)
  function paired() {
    if (!state.paired) {
      delete state.pairingCode
      delete state.expiresAt
      state.paired = true
      saveJSON(file, state)
    }
  }
  async function display() {
    if (!state.paired && !(Date.parse(state.expiresAt) > Date.now() + 30000)) {
      const { pairingCode, expiresAt } = await api('renew')
      state.pairingCode = pairingCode
      state.expiresAt = expiresAt
      saveJSON(file, state)
    }
    return show(config, state)
  }
  return { api, paired, display, state }
}

// Persist the last unacknowledged batch before sending. Only that exact batch may
// be retried. A crash never schedules the original instruction a second time.
function taskQueue(config, api) {
  const path = join(config.stateDir, 'progress.json')
  const seen = privateDir(config.stateDir, 'seen')
  const saved = existsSync(path) ? readJSON(path) : null
  let active, missedSince, nextSend = 0
  function receipt(entry, batch) {
    saveJSON(path, { taskId: entry.taskId, seq: entry.seq, batch })
    entry.batch = batch
  }
  function stop(reason) {
    if (!active || active.status) return
    active.issue ||= reason
    active.control.abort()
  }
  function emit(entry, kind, text) {
    if (entry.status || active !== entry || !text) return
    entry.bytes += Buffer.byteLength(text)
    if (entry.bytes > 1000000 || entry.queue.length >= 4096) {
      if (!entry.issue) stop('本轮输出超出限制，已停止，请核对文件。')
      return
    }
    const last = entry.queue.at(-1)
    if (kind === 'delta' && last?.kind === kind && last.text.length + text.length <= 120000) last.text += text
    else entry.queue.push({ kind, text })
  }
  function start(command) {
    if (active || !validCommand(command)) return
    const { taskId } = command
    const marker = join(seen, createHash('sha256').update(taskId).digest('hex'))
    if (existsSync(marker)) return
    writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
    const entry = { taskId, seq: 1, control: new AbortController(), queue: [], bytes: 0 }
    receipt(entry)
    active = entry
    emit(entry, 'status', '电脑已接单，正在启动 Codex。')
    runTurn(config, command, (kind, text) => emit(entry, kind, text), entry.control.signal)
      .then(status => {
        if (entry.issue) entry.queue.push({ kind: 'error', text: entry.issue })
        entry.status = entry.issue ? 'failed' : status
      }).catch(() => {
        entry.queue.push({ kind: 'error', text: '本机执行环境异常，未确认结果，助手不会重跑。' })
        entry.status = 'failed'
      })
  }
  if (saved) {
    active = { ...saved, status: 'failed', queue: [{ kind: 'error', text: '助手上次被中断，请核对工作文件夹，未自动重跑。' }] }
  }
  async function flush() {
    const t = active
    if (!t || Date.now() < nextSend) return
    if (!t.batch) {
      if (!t.queue.length && !t.status) return
      let chars = 0
      const events = []
      while (t.queue.length && events.length < 128 && chars + t.queue[0].text.length <= 200000) {
        chars += t.queue[0].text.length
        events.push(t.queue.shift())
      }
      const status = !t.queue.length ? t.status : undefined
      if (!events.length && status) events.push({ kind: 'status', text: status === 'completed' ? '本轮已结束。' : '本轮任务已停止。' })
      receipt(t, { taskId: t.taskId, seq: t.seq, events, status })
    }
    try {
      const result = await api('events', t.batch)
      if (!result.ok || result.seq !== t.seq) throw new HttpError(409)
    } catch (error) {
      if (error.status === 401 || error.status === 403) throw error
      nextSend = Date.now() + (config.test ? 80 : 1500)
      missedSince ||= Date.now()
      if ([400, 404, 409, 410, 413, 422].includes(error.status)) {
        stop('本轮授权或回执已失效。')
        if (!t.status) return
      } else {
        if (Date.now() - missedSince > 30000) stop('回执连续发送失败，已停止，请核对文件。')
        return
      }
      unlinkSync(path)
      active = undefined
      missedSince = undefined
      return
    }
    missedSince = undefined
    if (t.batch.status) {
      unlinkSync(path)
      active = undefined
    } else {
      t.seq++
      receipt(t)
    }
  }
  return { start, stop, flush, get current() { return active } }
}

async function run(config, session) {
  const queue = taskQueue(config, session.api)
  let stopping = 0
  function shutdown() {
    if (!stopping) stopping = Date.now()
    queue.stop('电脑助手正在退出，请核对执行结果。')
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  let nextPoll = 0, lastContact = Date.now(), shown = false, popup
  let pendingError
  const showRequest = join(config.stateDir, 'show-code')
  const stopRequest = join(config.stateDir, 'stop-agent')
  const watch = setInterval(() => {
    if (existsSync(stopRequest)) {
      try { unlinkSync(stopRequest) } catch { /* shutdown even on an unwritable marker */ }
      shutdown()
    }
    if (Date.now() - lastContact >= 30000) queue.stop('电脑已离线超过 30 秒，本轮已停止，请核对文件。')
  }, 1000)
  try {
    do {
      try {
        if (!stopping && Date.now() >= nextPoll) {
          const { paired, command } = await session.api('poll', { version, taskId: queue.current?.taskId })
          lastContact = Date.now()
          if (stopping) continue
          if (!paired) {
            if (session.state.paired) throw new HttpError(401)
            if (!shown || existsSync(showRequest)) {
              if (existsSync(showRequest)) unlinkSync(showRequest)
              popup?.kill()
              popup = await session.display()
              shown = true
            }
          } else {
            if (!session.state.paired) popup?.kill()
            session.paired()
            if (existsSync(showRequest)) {
              unlinkSync(showRequest)
              show(config, session.state)
            }
            if (command?.type === 'stop' && queue.current?.taskId === command.taskId) queue.stop()
            if (command?.type === 'start' && !stopping) queue.start(command)
          }
          nextPoll = Date.now() + (config.test ? 100 : queue.current ? 400 : 5000)
        }
        if (!pendingError) await queue.flush()
      } catch (error) {
        if ([401, 403].includes(error.status)) {
          pendingError = error
          shutdown()
        } else if (error instanceof TypeError || error.name === 'TimeoutError' || error instanceof HttpError) {
          nextPoll = Date.now() + (config.test ? 100 : 1500)
        } else {
          pendingError = new Problem('助手本机状态异常，已停止，请联系管理员检查。')
          shutdown()
        }
      }
      if (stopping && (!queue.current || (pendingError && queue.current.status) || Date.now() - stopping > 11000)) break
      await sleep(config.test ? 30 : queue.current ? 180 : 500)
    } while (true)
    if (pendingError) throw pendingError
  } finally {
    clearInterval(watch)
    popup?.kill()
  }
}

let interactiveConfig
async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, 'test-loopback': { type: 'boolean' }, 'show-code': { type: 'boolean' }, 'register-only': { type: 'boolean' }
  } })
  if (!values.config) throw new Problem('需要指定 --config 配置文件。')
  let config
  try { config = readConfig(values.config, values['test-loopback']) }
  catch { throw new Problem('电脑助手配置无效，请核对服务地址、文件夹和 Codex 程序路径。') }
  if (values['show-code']) {
    writeFileSync(join(config.stateDir, 'show-code'), '', { mode: 0o600 })
    return
  }
  if (!values['register-only'] && !config.test) interactiveConfig = config
  const lock = join(config.stateDir, 'agent.pid')
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'))
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Problem('进程标识无效，请联系管理员。')
    try { process.kill(pid, 0); throw new Problem('助手已经运行。') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
    unlinkSync(lock)
  }
  writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  try {
    const statePath = join(config.stateDir, 'device.json')
    const stopPath = join(config.stateDir, 'stop-agent')
    let attempts = 0
    while (true) {
      if (existsSync(stopPath)) { unlinkSync(stopPath); return }
      let session
      try {
        session = await deviceSession(config)
        if (!values['register-only']) await run(config, session)
        return
      } catch (e) {
        const rejected = e instanceof HttpError && [401, 403].includes(e.status)
        if (session && rejected) {
          // Forget an invalid credential. Only an explicit subsequent launch can re-pair
          // a previously bound computer. Never resubmit the prior user's work.
          if (existsSync(statePath)) unlinkSync(statePath)
          const progress = join(config.stateDir, 'progress.json')
          if (existsSync(progress)) unlinkSync(progress)
          if (!session.state.paired && !attempts++) continue
          throw new Problem('电脑授权已失效，任务已停止。需要重新绑定时，请再次打开「小象电脑助手」。')
        }
        if (session || config.test || values['register-only'] || e instanceof Problem || rejected) throw e
        if (++attempts >= 3) throw new Problem('未能连接小象工作台，请检查网络后重新打开「小象电脑助手」。')
        await sleep(1800)
      }
    }
  } finally {
    unlinkSync(lock)
  }
}

main().catch(error => {
  const notice = error instanceof Problem ? error.message : '无法启动电脑助手，请检查服务、配置文件与本机权限。'
  console.error(notice)
  if (interactiveConfig) show(interactiveConfig, { notice })
  process.exitCode = 1
})
