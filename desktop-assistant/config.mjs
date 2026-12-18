import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

export function inside(root, path) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function readJSON(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

export function saveJSON(file, object) {
  const temp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(object), { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, file)
}

function localDirectory(path, create) {
  if (!isAbsolute(path) || path.startsWith('\\\\')) throw new Error('请配置本地绝对路径')
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw new Error('工作目录和状态目录必须是实际目录')
  const dir = realpathSync.native(path)
  if (inside(dir, realpathSync.native(homedir())) || inside(dir, realpathSync.native(tmpdir())) || dirname(dir) === dir) {
    throw new Error('请使用单独的工作文件夹')
  }
  return dir
}

export function readConfig(file, test = false) {
  const raw = readJSON(file)
  const url = new URL(raw.server)
  const validOrigin = test ? url.protocol === 'http:' && url.hostname === '127.0.0.1' : url.protocol === 'https:'
  if (!validOrigin || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('服务地址应为工作台 HTTPS 源，隔离测试仅允许 HTTP 127.0.0.1')
  }
  if (!isAbsolute(raw.codex)) throw new Error('请配置 Codex 可执行文件绝对路径')
  const codex = realpathSync.native(raw.codex)
  accessSync(codex, constants.X_OK)
  if (!statSync(codex).isFile()) throw new Error('请配置 Codex 可执行文件')
  const folder = localDirectory(raw.folder, true)
  const stateDir = localDirectory(raw.stateDir, true)
  if (inside(folder, stateDir) || inside(stateDir, folder) || inside(folder, realpathSync.native(file)) ||
      inside(folder, codex) || inside(folder, import.meta.dirname) || inside(folder, process.execPath)) {
    throw new Error('工作文件夹必须与助手配置、程序和状态目录分开')
  }
  if (process.platform !== 'win32' && (statSync(stateDir).mode & 0o077) !== 0) throw new Error('助手状态目录必须仅由当前用户访问')
  const windowsSandbox = raw.windowsSandbox ?? 'mxc'
  if (!['mxc', 'elevated'].includes(windowsSandbox)) throw new Error('Windows 沙箱配置错误')
  let enrollmentFile
  if (raw.enrollmentFile && existsSync(raw.enrollmentFile)) {
    enrollmentFile = realpathSync.native(raw.enrollmentFile)
    if (!isAbsolute(raw.enrollmentFile) || inside(folder, enrollmentFile)) throw new Error('入网文件不能放在工作目录内')
  }
  return {
    test, server: url.origin, folder, stateDir, codex, windowsSandbox, enrollmentFile,
    name: String(raw.name || hostname()).trim().slice(0, 60),
    platform: process.platform
  }
}

export function privateDir(parent, name) {
  const path = join(parent, name)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!lstatSync(path).isDirectory() || !inside(parent, realpathSync.native(path))) throw new Error('状态目录无效')
  return path
}
