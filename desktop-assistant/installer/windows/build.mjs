import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import sharp from 'sharp'

const [from, to, version = '1.0.0'] = process.argv.slice(2)
assert(from && to && /^\d+\.\d+\.\d+$/.test(version), 'Usage: node build.mjs <runtime dir> <setup.exe> <version>')
const runtime = resolve(from), output = resolve(to)
assert.equal(basename(runtime), 'runtime')
const src = import.meta.dirname
const agent = resolve(src, '../..')
const scripts = ['agent.mjs', 'codex.mjs', 'config.mjs']
assert(readFileSync(join(agent, 'agent.mjs'), 'utf8').includes("const version = '" + version + "'"), 'Match assistant and installer versions')
const bundle = mkdtempSync(join(src, '.build-'))
const payload = join(bundle, 'payload.zip')
const tmp = output + '.tmp-' + process.pid
const win = { GOOS:'windows', GOARCH:'amd64', GOAMD64:'v1', CGO_ENABLED:'0' }
const go = (args, env = {}) => execFileSync('go', args, { cwd:bundle, stdio:'inherit', env:{...process.env,GOWORK:'off',GOFLAGS:'',...env} })
const pack = (cwd, sources) => execFileSync('zip', ['-q', '-X', '-1', '-r', '-y', payload, ...sources], { cwd, stdio:'inherit' })
const digest = async file => {
  const hash = createHash('sha256')
  for await (const c of createReadStream(file)) hash.update(c)
  return hash.digest('hex')
}
async function icon() {
  const sizes = [16,24,32,40,48,64,96,128,192,256]
  const logo = join(agent, '../public/brand/xiaoxiang-mark.png')
  const images = await Promise.all(sizes.map(n => sharp(logo).resize(n, n).ensureAlpha().png().toBuffer()))
  const header = Buffer.alloc(6 + images.length * 16)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = header.length
  images.forEach((image, i) => {
    const at = 6 + i * 16
    header[at] = header[at+1] = sizes[i] % 256
    header.writeUInt16LE(1, at+4)
    header.writeUInt16LE(32, at+6)
    header.writeUInt32LE(image.length, at+8)
    header.writeUInt32LE(offset, at+12)
    offset += image.length
  })
  return Buffer.concat([header,...images])
}
function compile(name, flags='') {
  const options = '-s -w -H=windowsgui -buildid= -X main.version=' + version + ' ' + flags
  go(['build', '-trimpath', '-buildvcs=false', '-ldflags='+options, '-o', name, '.'],win)
  const binary = readFileSync(join(bundle,name))
  assert(binary.includes('requestedExecutionLevel level="asInvoker"') && binary.includes('https://ai.miwuj.cn'))
  assert(binary.includes('.rsrc'))
}
try {
  for (const file of ['go.mod','go.sum','archive.go','archive_test.go','main_windows.go','ui_windows.go','app.manifest']) {
    copyFileSync(join(src,file),join(bundle,file))
  }
  for (const file of scripts) {
    const source = join(agent, file)
    execFileSync(process.execPath, ['--check', source])
    copyFileSync(source,join(bundle,file))
  }
  writeFileSync(join(bundle, 'app.ico'), await icon())
  go(['test','-count=1','./...'])
  go(['tool','rsrc','-arch','amd64','-ico','app.ico','-manifest','app.manifest'])
  go(['vet','./...'],win)
  compile('Xiaoxiang.exe')
  console.log('Packaging Windows runtime and assistant')
  pack(bundle, ['Xiaoxiang.exe', ...scripts])
  pack(dirname(runtime),['runtime'])
  const size = statSync(payload).size
  const hash = await digest(payload)
  compile('Setup.exe','-X main.payloadSize=' + size + ' -X main.payloadHash=' + hash)
  mkdirSync(dirname(output),{ recursive:true })
  copyFileSync(join(bundle,'Setup.exe'),tmp)
  appendFileSync(tmp, Buffer.alloc((8 - (statSync(tmp).size + size) % 8) % 8))
  await pipeline(createReadStream(payload),createWriteStream(tmp,{flags:'a'}))
  go(['test','-count=1','-run','TestBuiltPackage','./...'],{XX_TEST_EXE:tmp,XX_TEST_SHA256:hash,XX_TEST_SIZE:String(size)})
  renameSync(tmp,output)
  console.log(output, statSync(output).size, 'bytes', 'SHA256', await digest(output))
} finally {
  rmSync(tmp,{force:true})
  rmSync(bundle,{force:true,recursive:true})
}
