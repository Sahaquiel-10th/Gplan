import { spawn, spawnSync } from 'node:child_process'
import { lstatSync, opendirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { privateDir } from './config.mjs'

const windows = process.platform === 'win32'
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)
const maxFrame = 2 * 1024 * 1024

export function validCommand(c) {
  return c?.type === 'start' && validId(c.taskId) && (c.threadId == null || validId(c.threadId)) &&
    typeof c.instruction === 'string' && c.instruction.trim().length > 0 &&
    typeof c.model === 'string' && c.model.length > 0 && c.model.length <= 256 && !/[\x00-\x1f]/.test(c.model) &&
    c.gatewayPath === '/api/computer/v1' && /^[a-zA-Z0-9_-]{43}$/.test(c.gatewayToken) && Date.parse(c.expiresAt) > Date.now()
}

// Mirrors ONE's private CODEX_HOME and per-attempt provider overrides. Never inherit
// the employee's configured models, keys, shell startup scripts or project hooks.
function launch(config, command, home, scratch) {
  const folder = config.folder
  const env = {
    PATH: windows ? [process.env.SystemRoot, join(process.env.SystemRoot, 'System32'),
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';') : '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: scratch, TMPDIR: scratch, TEMP: scratch, TMP: scratch, LANG: 'en_US.UTF-8'
  }
  if (windows) {
    for (const key of ['SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'PATHEXT', 'ComSpec']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  } else {
    env.SHELL = '/bin/sh'
  }
  const quote = JSON.stringify
  const shell = Object.entries(env).map(([key, value]) => key + '=' + quote(value)).join(',')
  const opts = [
    'model_provider="xiaoxiang"', 'model=' + quote(command.model),
    'model_providers.xiaoxiang.name="Xiaoxiang"',
    'model_providers.xiaoxiang.base_url=' + quote(config.server + command.gatewayPath),
    'model_providers.xiaoxiang.wire_api="responses"', 'model_providers.xiaoxiang.env_key="XX_TASK_TOKEN"',
    'model_providers.xiaoxiang.requires_openai_auth=false', 'model_providers.xiaoxiang.supports_websockets=false',
    'model_providers.xiaoxiang.request_max_retries=0', 'model_providers.xiaoxiang.stream_max_retries=0',
    'check_for_update_on_startup=false', 'analytics.enabled=false', 'web_search="disabled"',
    'features.shell_snapshot=false', 'features.multi_agent=false', 'features.plugins=false', 'features.hooks=false',
    'features.memories=false', 'project_doc_max_bytes=0', 'project_root_markers=[]',
    'projects.' + quote(folder) + '.trust_level="untrusted"',
    'allow_login_shell=false', 'shell_environment_policy.inherit="none"', 'shell_environment_policy.set={' + shell + '}',
    'approval_policy="never"', 'default_permissions="workbench"',
    'permissions.workbench.filesystem={":minimal"="read",":workspace_roots"={"."="write",".codex"="deny",".agents"="deny",".git"="deny",".env"="deny"},' + quote(scratch) + '="write"}',
    'permissions.workbench.network.enabled=false'
  ]
  if (windows) opts.push('windows.sandbox=' + quote(config.windowsSandbox))
  if (config.test) {
    env.HTTPS_PROXY = env.HTTP_PROXY = 'http://127.0.0.1:9'
    env.NO_PROXY = '127.0.0.1'
  }
  env.CODEX_HOME = home
  env.XX_TASK_TOKEN = command.gatewayToken
  return spawn(config.codex, ['app-server', '--listen', 'stdio://', ...opts.flatMap(option => ['-c', option])], {
    cwd: folder, env, stdio: ['pipe', 'pipe', 'ignore'], detached: !windows, windowsHide: true
  })
}

// Codex can put a shell in another process group. Like ONE, only act on the
// descendants of the PID we spawned and verify parent + start identity again
// before signalling. Never select by executable name or working directory.
function descendants(root) {
  const ps = spawnSync('/bin/ps', ['-x', '-U', String(process.getuid()), '-o', 'pid=,ppid=,uid=,lstart='],
    { timeout: 800, encoding: 'utf8', env: { LC_ALL: 'C' } })
  if (ps.status !== 0) throw new Error('子进程状态不可用')
  const nodes = new Map()
  for (const row of ps.stdout.trim().split('\n')) {
    const [pid, ppid, uid, ...stamp] = row.trim().split(/\s+/)
    if (+uid === process.getuid() && +pid > 1 && stamp.length) nodes.set(+pid, { parent: +ppid, identity: row.trim() })
  }
  if (nodes.get(root)?.parent !== process.pid) throw new Error('执行进程已退出')
  const owned = new Map([[root, nodes.get(root).identity]])
  for (const [parent] of owned) {
    for (const [pid, node] of nodes) {
      if (node.parent === parent && pid !== process.pid) owned.set(pid, node.identity)
    }
    if (owned.size > 512) throw new Error('本轮子进程超过上限')
  }
  return owned
}

async function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return false
  if (windows) {
    return spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
      { timeout: 3000, windowsHide: true, stdio: 'ignore' }).status === 0
  }
  // Freeze the app-server while enumerating, then terminate leaves first.
  if (!child.kill('SIGSTOP')) return false
  let success = true
  try {
    const first = descendants(child.pid)
    const fresh = descendants(child.pid)
    for (const [pid, identity] of [...fresh].reverse()) {
      if (pid === child.pid) continue
      if (first.get(pid) !== identity) { success = false; continue }
      try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') success = false }
    }
  } catch { success = false }
  finally { child.kill('SIGKILL') }
  return success
}

// Compare only regular files. Do not read contents or follow links. A clipped
// initial snapshot cannot prove that an unseen pre-existing file was created.
export function snapshot(folder) {
  const files = new Map()
  let count = 0, limited = false
  function visit(dir, depth) {
    if (depth > 5 || count >= 1500 || realpathSync.native(dir) !== dir) { limited = true; return }
    const iterator = opendirSync(dir)
    try {
      let item
      while (count < 1500 && (item = iterator.readSync())) {
        count++
        if (/^(?:\.|~\$)/.test(item.name) || /[\x00-\x1f]/.test(item.name) || item.isSymbolicLink()) continue
        const path = join(dir, item.name)
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat?.isDirectory()) visit(path, depth + 1)
        if (stat?.isFile() && stat.nlink === 1) {
          files.set(relative(folder, path), [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'))
        }
      }
      if (count >= 1500) limited = true
    } finally { iterator.closeSync() }
  }
  try { visit(folder, 0) } catch { limited = true }
  return { files, limited }
}

function changes(folder, before, emit) {
  const after = snapshot(folder)
  let reported = 0
  for (const [name, version] of after.files) {
    if ((!before.limited || before.files.has(name)) && before.files.get(name) !== version) {
      if (++reported > 50) break
      emit('file', name)
    }
  }
  if (before.limited || after.limited || reported > 50) emit('status', '已限制文件清单长度或目录深度，请在工作文件夹核对完整结果。')
  return reported
}

// One app-server process per approved turn. A resumed thread uses the same device's
// private state and is keyed by the exact thread ID returned to the workbench.
export async function runTurn(config, command, emit, signal) {
  if (!validCommand(command)) {
    emit('error', '本轮授权已失效或任务参数无效，未执行。')
    return 'failed'
  }
  if (signal.aborted) return 'cancelled'
  const folder = config.folder
  if (realpathSync.native(folder) !== folder || !lstatSync(folder).isDirectory()) throw new Error('工作文件夹已变更')
  if (['.codex', '.agents'].some(name => lstatSync(join(folder, name), { throwIfNoEntry: false }))) {
    emit('error', '授权目录含项目配置，请联系管理员使用独立工作目录。')
    return 'failed'
  }
  const before = snapshot(folder)
  const home = privateDir(config.stateDir, 'codex')
  const scratch = mkdtempSync(join(home, 'attempt-'))
  let child, status, observed = false
  try {
    child = launch(config, command, home, scratch)
    status = await drive(child, folder, scratch, command, emit, signal, () => { observed = true })
  } finally {
    if (child && !await stopTree(child)) {
      child.kill('SIGKILL')
      if (status !== 'failed') emit('error', '本轮进程退出情况未确认，请核对工作目录。')
      status = 'failed'
    }
    rmSync(scratch, { recursive: true, force: true })
  }
  const reported = changes(folder, before, emit)
  if (status === 'completed' && !observed && !reported) {
    emit('status', '本轮仅收到文字回复，没有可核实的本机操作，请核对结果。')
  }
  return status
}

function drive(child, folder, scratch, c, emit, signal, observed) {
  return new Promise(resolve => {
    let ended = false, sent = false, stopRequested = false, ack = false, interrupted = false
    let threadId, turnId, hadFailure = false, finalMessage = '', watchdog, interruptTimer
    const pending = new Set()
    const early = []
    const expiry = setTimeout(() => fail('任务授权已到期，已中止，请核对文件。'), Math.max(1, Math.min(3600000, Date.parse(c.expiresAt) - Date.now())))
    function report(kind, text) {
      if (!ended && typeof text === 'string' && text) emit(kind, text.split(c.gatewayToken).join('[已隐藏]').slice(0, 120000))
    }
    function finish(status) {
      if (ended) return
      ended = true
      clearTimeout(watchdog)
      clearTimeout(interruptTimer)
      clearTimeout(expiry)
      signal.removeEventListener('abort', stop)
      resolve(status)
    }
    function fail(reason) {
      report('error', reason)
      finish('failed')
    }
    function send(data) {
      if (!ended) child.stdin.write(JSON.stringify(data) + '\n')
    }
    function request(id, method, params) {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => fail('电脑助手等待 Codex 响应超时，已中止，请核对执行情况。'), 20000)
      send({ id, method, params })
    }
    function stop() {
      if (ended || stopRequested) return
      stopRequested = true
      if (!sent) return finish('cancelled')
      interruptTimer = setTimeout(() => fail('未确认停止，已终止本轮进程，请核对文件。'), 5000)
      if (turnId) request(4, 'turn/interrupt', { threadId, turnId })
    }
    function confirmStop() {
      if (!ack || !interrupted) return
      if (pending.size) fail('任务已中断，仍有未确认结果的操作，请检查文件。')
      else finish('cancelled')
    }
    function deny(m) {
      hadFailure = true
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(m.method)) {
        send({ id: m.id, result: { decision: 'decline' } })
      } else if (m.method === 'item/permissions/requestApproval') {
        send({ id: m.id, result: { permissions: {}, scope: 'turn' } })
      } else {
        send({ id: m.id, error: { code: -32601, message: 'Unsupported request' } })
      }
      report('error', '这项操作需要额外权限，助手已拒绝，未扩大本轮授权。')
    }
    function event(m) {
      const p = m.params
      if (p?.threadId !== threadId || (p?.turn?.id ?? p?.turnId) !== turnId) return
      if (m.method === 'turn/completed') {
        if (stopRequested && p.turn.status === 'interrupted') {
          interrupted = true
          return confirmStop()
        }
        if (p.turn.status !== 'completed') return fail('Codex 本轮未正常完成，请核对网关、模型与本机沙箱。')
        if (pending.size || hadFailure) return fail('存在未完成、被拒绝或失败的操作，请核对文件，助手不会自动重跑。')
        if (!finalMessage.trim()) return fail('未收到有效的执行结果，请核对文件。')
        return finish('completed')
      }
      if (m.method === 'item/agentMessage/delta') return report('delta', p.delta)
      if (!['item/started', 'item/completed'].includes(m.method) || !p.item) return
      const item = p.item
      if (item.type === 'agentMessage' && m.method === 'item/completed') {
        finalMessage = item.text || ''
        report('message', finalMessage)
      }
      if (!['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'].includes(item.type)) return
      if (m.method === 'item/started') {
        pending.add(item.id)
        if (item.type === 'commandExecution') report('command', String(item.command || '运行本机命令').slice(0, 600))
      } else {
        pending.delete(item.id)
        if (item.status !== 'completed' || (item.type === 'commandExecution' && item.exitCode !== 0)) {
          hadFailure = true
          report('error', '本机操作未成功。')
        } else observed()
      }
    }
    function receive(m, size) {
      if (ended) return
      if (m.method && m.id != null) return deny(m)
      if (m.method) {
        if (!sent) return
        if (turnId) return event(m)
        if (early.length >= 256 || (early.bytes || 0) + size > maxFrame) return fail('Codex 暂存消息过大。')
        early.bytes = (early.bytes || 0) + size
        early.push(m)
        return
      }
      if (m.error) return fail('Codex 拒绝执行，请核对本机版本、历史会话和权限配置。')
      const r = m.result
      if (m.id === 1 && !threadId && !sent) {
        send({ method: 'initialized', params: {} })
        request(2, c.threadId ? 'thread/resume' : 'thread/start', {
          ...(c.threadId ? { threadId: c.threadId, excludeTurns: true } : {}),
          model: c.model, modelProvider: 'xiaoxiang', cwd: folder, permissions: 'workbench', runtimeWorkspaceRoots: [folder], approvalPolicy: 'never'
        })
      } else if (m.id === 2 && !sent) {
        threadId = r.thread.id
        if (!validId(threadId) || (c.threadId && c.threadId !== threadId) || r.modelProvider !== 'xiaoxiang') return fail('执行会话与授权不匹配。')
        // This build must understand restricted named profiles. Do not fall back to
        // workspace-write alone, which would also grant unrestricted file reads.
        const sandbox = r.sandbox
        if (r.activePermissionProfile?.id !== 'workbench' || r.activePermissionProfile.extends ||
            r.approvalPolicy !== 'never' || r.cwd !== folder || r.runtimeWorkspaceRoots?.length !== 1 ||
            r.runtimeWorkspaceRoots[0] !== folder || sandbox?.type !== 'workspaceWrite' ||
            sandbox.networkAccess !== false || !sandbox.excludeTmpdirEnvVar || !sandbox.excludeSlashTmp ||
            !sandbox.writableRoots?.every(path => path === scratch || path === folder)) {
          return fail('本机未确认所需的文件和网络隔离设置，未开始执行。')
        }
        report('thread', threadId)
        sent = true
        request(3, 'turn/start', {
          threadId, input: [{ type: 'text', text: c.instruction }], cwd: folder, model: c.model, approvalPolicy: 'never',
          permissions: 'workbench', runtimeWorkspaceRoots: [folder]
        })
      } else if (m.id === 3 && sent && !turnId) {
        clearTimeout(watchdog)
        turnId = r.turn.id
        if (!validId(turnId) || r.turn.status !== 'inProgress') return fail('本轮会话初始化失败。')
        if (stopRequested) request(4, 'turn/interrupt', { threadId, turnId })
        for (const e of early.splice(0)) if (!ended) event(e)
      } else if (m.id === 4 && stopRequested && r && Object.keys(r).length === 0) {
        ack = true
        confirmStop()
      }
    }

    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (ended) return
      buffer += chunk
      try {
        let at
        while ((at = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, at)
          buffer = buffer.slice(at + 1)
          const size = Buffer.byteLength(line)
          if (size > maxFrame) return fail('Codex 输出超过限制。')
          receive(JSON.parse(line), size)
        }
        if (Buffer.byteLength(buffer) > maxFrame) fail('Codex 输出超过限制。')
      } catch { fail('Codex 通信格式异常，已停止本轮。') }
    })
    child.on('error', () => fail('无法启动 Codex，请联系管理员检查本机运行环境。'))
    child.on('close', () => fail('Codex 已退出，未确认执行结果。'))
    child.stdin.on('error', () => fail('Codex 通信中断，未确认执行结果。'))
    signal.addEventListener('abort', stop, { once: true })
    request(1, 'initialize', { capabilities: { experimentalApi: true }, clientInfo: { name: 'xiaoxiang_helper', title: '小象电脑助手', version: '1.0.0' } })
  })
}
