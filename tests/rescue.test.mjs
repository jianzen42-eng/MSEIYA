import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RESCUE_SRC, cleanup, findPortPid, makeTempRoot, readStateFile, runRescue, startRescueAsync, wait,
} from './helpers.mjs'

const coreHome = makeTempRoot('dsh-rescue-core-')
process.env.DSH_RESCUE_HOME = coreHome.root
process.env.DSH_HOME = coreHome.dshHome
process.env.DSH_RESCUE_PORT_BASE = '56150'
process.env.DSH_RESCUE_START_TIMEOUT_MS = '20000'
const core = await import(pathToFileURL(RESCUE_SRC).href)

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => { res.statusCode = 401; res.end() })
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

test('redactText removes token query and bearer values', () => {
  const masked = core.redactText('http://127.0.0.1:55800/?token=abc123DEF&x=1 Bearer xyz.abc')
  assert.match(masked, /token=<redacted>/)
  assert.doesNotMatch(masked, /abc123DEF/)
  assert.doesNotMatch(masked, /xyz\.abc/)
})

test('isRescueCommandLine matches only our CLI path, profile and port', () => {
  const cliPath = 'C:\\DshRescue\\cli\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
  const good = `"C:\\Program Files\\nodejs\\node.exe" "${cliPath}" --profile rescue --no-open --port 55800`
  assert.equal(core.isRescueCommandLine(good, { cliPath, port: 55800 }), true)
  assert.equal(core.isRescueCommandLine(good, { cliPath, port: 55801 }), false)
  assert.equal(core.isRescueCommandLine(good.replace('rescue', 'other'), { cliPath, port: 55800 }), false)
  assert.equal(core.isRescueCommandLine('node.exe C:\\other\\bin.js --profile rescue --port 55800', { cliPath, port: 55800 }), false)
  assert.equal(core.isRescueCommandLine('', { cliPath, port: 55800 }), false)
})

test('writeJsonAtomic writes valid JSON and leaves no temp file', () => {
  const file = join(coreHome.root, 'atomic.json')
  core.writeJsonAtomic(file, { ok: true })
  assert.deepEqual(JSON.parse(spawnSync(process.execPath, ['-e',
    `process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))`, file], { encoding: 'utf8' }).stdout), { ok: true })
  assert.equal(readdirSync(coreHome.root).some((name) => name.endsWith('.tmp')), false)
})

test('restrictFilePermissions on a directory keeps newly created files readable', () => {
  const dir = join(coreHome.root, 'acl-dir')
  mkdirSync(dir, { recursive: true })
  core.restrictFilePermissions(dir, { directory: true })
  writeFileSync(join(dir, 'child.log'), 'hello')
  assert.equal(readFileSync(join(dir, 'child.log'), 'utf8'), 'hello')
})

test('pruneOldWebLogs keeps the newest N logs', () => {
  const logsDir = join(coreHome.root, 'logs')
  mkdirSync(logsDir, { recursive: true })
  const names = ['web-55800.log', 'web-55801.log', 'web-55802-1.log', 'web-55803-1.log']
  names.forEach((name, index) => {
    const file = join(logsDir, name)
    writeFileSync(file, 'x')
    const time = new Date(Date.now() - index * 60000)
    utimesSync(file, time, time)
  })
  core.pruneOldWebLogs(2)
  const left = readdirSync(logsDir).filter((name) => name.startsWith('web-'))
  assert.deepEqual(left.sort(), ['web-55800.log', 'web-55801.log'])
})

test('stopServer keeps state when taskkill/wait fails', async () => {
  const state = {
    pid: process.pid,
    port: 55999,
    startedAt: new Date().toISOString(),
    cli: join(coreHome.root, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  }
  core.writeState(state)
  const result = await core.stopServer({
    state,
    verify: () => ({ ok: true }),
    kill: () => true,
    waitExit: async () => false,
  })
  assert.equal(result.stopped, false)
  assert.equal(result.reason, 'kill-failed')
  assert.deepEqual(core.readState(), state)
})

test('stopServer refuses to kill when identity check fails and keeps state', async () => {
  const state = {
    pid: process.pid,
    port: 55998,
    startedAt: new Date().toISOString(),
    cli: join(coreHome.root, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  }
  core.writeState(state)
  let killed = false
  const result = await core.stopServer({
    state,
    verify: () => ({ ok: false, reason: 'command-line-mismatch' }),
    kill: () => { killed = true; return true },
    waitExit: async () => true,
  })
  assert.equal(result.stopped, false)
  assert.equal(result.reason, 'command-line-mismatch')
  assert.equal(killed, false)
  assert.deepEqual(core.readState(), state)
})

test('start/stop lifecycle with isolated port base', () => {
  const { root, dshHome } = makeTempRoot()
  const env = { DSH_RESCUE_PORT_BASE: '56200' }
  try {
    const start = runRescue(root, dshHome, ['start'], env)
    assert.equal(start.status, 0, start.stderr || start.stdout)
    const state = readStateFile(root)
    assert.ok(state && state.pid > 0)
    assert.equal(state.port, 56200)
    assert.equal(findPortPid(state.port), state.pid)

    const status = JSON.parse(runRescue(root, dshHome, ['status'], env).stdout)
    assert.equal(status.rescueRunning, true)
    assert.equal(JSON.stringify(status).includes('token='), false)

    const stop = runRescue(root, dshHome, ['stop'], env)
    assert.equal(stop.status, 0, stop.stderr || stop.stdout)
    assert.equal(readStateFile(root), null)
    assert.equal(findPortPid(state.port), null)
  } finally {
    runRescue(root, dshHome, ['stop'], env)
    cleanup(root)
  }
})

test('port conflict moves the rescue instance to the next port', async () => {
  const { root, dshHome } = makeTempRoot()
  const occupied = await listen(56210)
  const env = { DSH_RESCUE_PORT_BASE: '56210' }
  try {
    const start = runRescue(root, dshHome, ['start'], env)
    assert.equal(start.status, 0, start.stderr || start.stdout)
    const state = readStateFile(root)
    assert.equal(state.port, 56211)
    runRescue(root, dshHome, ['stop'], env)
  } finally {
    await close(occupied)
    cleanup(root)
  }
})

test('concurrent start calls merge into one instance', async () => {
  const { root, dshHome } = makeTempRoot()
  const env = { DSH_RESCUE_PORT_BASE: '56220' }
  try {
    const a = startRescueAsync(root, dshHome, ['start'], env)
    const b = startRescueAsync(root, dshHome, ['start'], env)
    const [ra, rb] = await Promise.all([a.done, b.done])
    assert.equal(ra.code, 0, ra.stderr || ra.stdout)
    assert.equal(rb.code, 0, rb.stderr || rb.stdout)
    const state = readStateFile(root)
    assert.ok(state)
    assert.equal(findPortPid(state.port), state.pid)
    const listeners = [state.port]
      .concat([...Array(19).keys()].map((i) => 56221 + i))
      .filter((port) => findPortPid(port) !== null)
    assert.equal(listeners.length, 1)
    runRescue(root, dshHome, ['stop'], env)
  } finally {
    cleanup(root)
  }
})

test('stop refuses a PID-reused unrelated process and preserves state', async () => {
  const { root, dshHome } = makeTempRoot()
  const port = 56230
  const dummy = spawn(process.execPath, ['-e', `require('http').createServer((q,s)=>{s.statusCode=401;s.end()}).listen(${port},'127.0.0.1')`], {
    stdio: 'ignore', windowsHide: true,
  })
  const env = { DSH_RESCUE_PORT_BASE: String(port) }
  try {
    for (let i = 0; i < 50; i += 1) {
      if (findPortPid(port) === dummy.pid) break
      await wait(100)
    }
    assert.equal(findPortPid(port), dummy.pid)
    const cli = join(root, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    writeFileSync(join(root, 'state.json'), `${JSON.stringify({
      pid: dummy.pid, port, url: `http://127.0.0.1:${port}/?token=fake`, startedAt: new Date().toISOString(), cli,
    }, null, 2)}\n`)
    const stop = runRescue(root, dshHome, ['stop'], env)
    assert.notEqual(stop.status, 0)
    assert.equal(existsSync(join(root, 'state.json')), true)
    assert.equal(findPortPid(port), dummy.pid)
  } finally {
    try { dummy.kill() } catch { /* 已退出 */ }
    cleanup(root)
  }
})

test('reap adopts an instance whose state file disappeared', async () => {
  const { root, dshHome } = makeTempRoot()
  const env = { DSH_RESCUE_PORT_BASE: '56240' }
  try {
    runRescue(root, dshHome, ['start'], env)
    const first = readStateFile(root)
    assert.ok(first)
    // Simulate a lost state file while the instance keeps running.
    writeFileSync(join(root, 'state.json'), '')
    const reap = runRescue(root, dshHome, ['reap'], env)
    assert.equal(reap.status, 0, reap.stderr || reap.stdout)
    const state = readStateFile(root)
    assert.ok(state && state.pid === first.pid && state.port === first.port)
    runRescue(root, dshHome, ['stop'], env)
  } finally {
    cleanup(root)
  }
})

test('idle stop while desktop is absent does not immediately auto-start again', async () => {
  core.clearState()
  const started = await core.startServer({ browser: false })
  try {
    const future = Date.now() + 31 * 60 * 1000
    await core.reapOnce({ desktop: false, now: future })
    assert.equal(core.readState(), null)
    assert.equal(findPortPid(started.port), null)
    const reaper = core.readReaper()
    assert.ok(reaper.cooldownUntil > future, 'cooldown must be recorded')
    await core.reapOnce({ desktop: false, now: future + 60000 })
    assert.equal(core.readState(), null, 'must stay stopped during cooldown')
    await core.reapOnce({ desktop: true, now: future + 120000 })
    assert.equal(core.readReaper().cooldownUntil, 0, 'desktop returning resets cooldown')
  } finally {
    await core.stopAll()
  }
})
