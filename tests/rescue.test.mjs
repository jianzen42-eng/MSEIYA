import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, utimesSync, readdirSync } from 'node:fs'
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

// Native process tests require Windows utilities. The remaining tests use injected inputs.
const native = process.platform === 'win32' ? test : test.skip

native('start/stop lifecycle with isolated port base', () => {
  const { root, dshHome } = makeTempRoot()
  const env = { DSH_RESCUE_PORT_BASE: '56200' }
  try {
    const start = runRescue(root, dshHome, ['start'], env)
    assert.equal(start.status, 0, start.stderr || start.stdout)
    const state = readStateFile(root)
    assert.ok(state && state.pid > 0)
    assert.equal(state.port, 56200)
    assert.equal(state.url, undefined)
    assert.equal(state.processStartedAt, state.startedAt)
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

native('port conflict moves the rescue instance to the next port', async () => {
  const { root, dshHome } = makeTempRoot()
  const occupied = await listen(56210)
  const env = { DSH_RESCUE_PORT_BASE: '56210' }
  try {
    const start = runRescue(root, dshHome, ['start'], env)
    assert.equal(start.status, 0, start.stderr || start.stdout)
    const state = readStateFile(root)
    assert.equal(state.port, 56211)
  } finally {
    runRescue(root, dshHome, ['stop'], env)
    await close(occupied)
    cleanup(root)
  }
})

native('concurrent start calls merge into one instance', async () => {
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
  } finally {
    runRescue(root, dshHome, ['stop'], env)
    cleanup(root)
  }
})

native('stop refuses a PID-reused unrelated process and preserves state', async () => {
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

native('reap adopts an instance whose state file disappeared', async () => {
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
    assert.equal(state.processStartedAt, first.processStartedAt)
  } finally {
    runRescue(root, dshHome, ['stop'], env)
    cleanup(root)
  }
})

native('idle stop while desktop is absent does not immediately auto-start again', async () => {
  core.clearState()
  const started = await core.startServer({ browser: false })
  try {
    const future = Date.now() + 31 * 60 * 1000
    await core.reapOnce({ desktop: false, now: future, connections: () => new Set() })
    assert.ok(core.readState(), 'Reaper must wait for a real exit')
    await waitForExit(started)
    await core.reapOnce({ desktop: false, now: future + 5000 })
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

async function waitForExit(state) {
  const deadline = Date.now() + 12000
  // A socket can close before the child has exited. Signal 0 only checks its existence.
  const stillRunning = () => {
    try { process.kill(state.pid, 0); return true }
    catch (error) { if (error.code === 'ESRCH') return false; throw error }
  }
  while (Date.now() < deadline && stillRunning()) await wait(100)
  assert.equal(stillRunning(), false, 'Guard process was expected to exit')
  assert.equal(findPortPid(state.port), null, 'Guard was expected to exit')
}

native('Guard and Reaper together protect a running job after the last tab closes', async () => {
  const active = join(coreHome.root, 'task-active')
  writeFileSync(active, '1')
  const state = await core.startServer()
  const url = `http://127.0.0.1:${state.port}/rescue-guard/`
  try {
    for (const path of ['ping?id=page', 'bye']) {
      const response = await fetch(url + path, { method: 'POST', body: 'page' })
      assert.equal(response.status, 204)
    }
    const now = Date.now() + 3 * 60 * 1000
    await core.reapOnce({ desktop: true, now, connections: () => new Set() })
    await wait(2200)
    assert.equal(findPortPid(state.port), state.pid)
    assert.equal(core.readState().pid, state.pid)
    rmSync(active)
    await waitForExit(state)
  } finally {
    rmSync(active, { force: true })
    await core.stopAll()
  }
})

native('process start mismatch survives stopAll and manual stop persists until an explicit start', async () => {
  const state = await core.startServer()
  try {
    core.writeState({ ...state, startedAt: new Date(0).toISOString() })
    assert.deepEqual(await core.stopAll(), { failed: 1, stopped: 0 })
    assert.equal(findPortPid(state.port), state.pid)
    assert.equal(core.readState().pid, state.pid)
    core.writeState(state)
    assert.deepEqual(await core.stopAll(), { failed: 0, stopped: 1 })
    core.writeReaper({ ...core.readReaper(), absentSince: 1, cooldownUntil: 0 })
    await core.reapOnce({ desktop: false })
    assert.equal(core.readState(), null)
    assert.equal((await core.status()).autoStartDisabled, true)
    await core.startServer()
    assert.equal(core.readReaper().manualStop, undefined)
  } finally { await core.stopAll() }
})

test('corrupt, blank and expired start locks are recovered in the same call', async () => {
  const path = join(coreHome.root, 'start.lock')
  for (const text of ['', '{', JSON.stringify({ pid: process.pid, createdAt: 1 })]) {
    writeFileSync(path, text)
    utimesSync(path, new Date(0), new Date(0))
    const lock = await core.acquireStartLock()
    try { assert.equal(JSON.parse(readFileSync(path)).id, lock.id) }
    finally { core.releaseStartLock(lock) }
    assert.equal(existsSync(path), false)
  }
})

test('releasing an old lock cannot remove another owner’s lock', async () => {
  const path = join(coreHome.root, 'start.lock')
  const lock = await core.acquireStartLock()
  writeFileSync(path, JSON.stringify({ id: 'other' }))
  core.releaseStartLock(lock)
  assert.equal(JSON.parse(readFileSync(path)).id, 'other')
  rmSync(path)
})

test('a rejected primary PID never gets a second chance as an orphan', async () => {
  const port = core.PORT_BASE
  const state = { pid: process.pid, port, startedAt: new Date(0).toISOString(), cli: 'untrusted' }
  const logfile = join(coreHome.root, 'logs', `web-${port}-${Date.now()}.log`)
  writeFileSync(logfile, 'dsh web: http://127.0.0.1:' + port + '/?token=fixture')
  core.writeState(state)
  let checks = 0
  try {
    const result = await core.stopAll({
      listeners: () => new Map([[port, process.pid], [port + 1, process.pid]]),
      verify: (_pid, opts) => {
        checks++
        assert.notEqual(opts.cliPath, 'untrusted')
        return { ok: false, reason: 'start-time-mismatch' }
      },
      kill: () => assert.fail('unexpected termination'),
    })
    assert.deepEqual(result, { stopped: 0, failed: 1 })
    assert.equal(checks, 1)
    assert.deepEqual(core.readState(), state)
    assert.equal(core.readReaper().manualStop, true)
  } finally { core.clearState(); rmSync(logfile) }
})

test('Reaper requests are scoped, expire and are consumed once without terminating the process', async () => {
  const { consumeReapRequest, createGuard } = await import('../guard-plugin/index.js')
  const port = core.PORT_BASE
  const now = Date.now()
  const logfile = join(coreHome.root, 'logs', `web-${port}-${now}.log`)
  const request = logfile + '.reap'
  writeFileSync(logfile, '')
  const state = { pid: process.pid, port, startedAt: new Date(now).toISOString() }
  core.writeState(state)
  let clock = now
  let active = true
  const guard = createGuard({ now: () => clock, exit: () => {}, hasActiveAgents: () => active })
  guard.ping('a'); guard.bye('a')
  const opts = { now: now + 180000, desktop: true, connections: () => new Set(), verify: () => ({ ok: true }), health: () => true }
  try {
    await core.reapOnce(opts)
    assert.equal(consumeReapRequest(request), true)
    assert.equal(consumeReapRequest(request), false)
    clock += 180000
    guard.requestReap()
    assert.equal(guard.snapshot().waitingForTask, true)
    assert.equal(guard.snapshot().exited, false)
    assert.deepEqual(core.readState(), state)
    await core.reapOnce(opts)
    assert.equal(consumeReapRequest(request, process.pid, Date.now() + 31000), false)
    await core.reapOnce(opts)
    assert.equal(consumeReapRequest(request, process.pid + 1), false)
    active = false
    guard.check(); clock += 15000; guard.check()
    assert.equal(guard.snapshot().exited, true)
  } finally { core.clearState(); rmSync(logfile); rmSync(request, { force: true }) }
})

test('health or connection inspection failures do not discard a live instance', async () => {
  const state = { pid: process.pid, port: core.PORT_BASE, startedAt: new Date(0).toISOString() }
  core.writeState(state)
  try {
    for (const pairs of [null, new Set()]) {
      await core.reapOnce({ desktop: true, now: Date.now() + (pairs ? 180000 : 0), connections: () => pairs,
        health: () => false, verify: () => assert.fail('unknown availability') })
      assert.deepEqual(core.readState(), state)
    }
  } finally { core.clearState() }
})


test('profile backup verifies hashes and saves a rollback copy before restoring damaged JSON', async () => {
  const dir = join(coreHome.dshHome, 'profiles', 'rescue')
  mkdirSync(dir, { recursive: true })
  const pkg = join(dir, 'package.json')
  const original = JSON.stringify({ dsh: { profile: { bundles: ['@local/dsh-rescue-guard'] } } })
  writeFileSync(pkg, original)
  const id = core.backupProfile()
  assert.equal(core.readSnapshot(id), original)
  assert.throws(() => core.readSnapshot('../' + id))
  writeFileSync(pkg, 'broken')
  await assert.rejects(core.restoreProfile(id, async () => true), /停止应急版/)
  assert.equal(readFileSync(pkg, 'utf8'), 'broken')
  const rollback = await core.restoreProfile(id, async () => null)
  assert.equal(readFileSync(pkg, 'utf8'), original)
  const backups = join(coreHome.root, 'profile-backups')
  assert.equal(JSON.parse(readFileSync(join(backups, rollback))).text, 'broken')
  const record = JSON.parse(readFileSync(join(backups, id)))
  writeFileSync(join(backups, id), JSON.stringify({ ...record, text: original + ' ' }))
  await assert.rejects(core.restoreProfile(id, async () => null), /校验失败/)
  assert.equal(readFileSync(pkg, 'utf8'), original)
})
test('a corrupt reaper state cannot silently turn auto-start back on', async () => {
  writeFileSync(join(coreHome.root, 'reaper.json'), '{')
  assert.equal(core.readReaper().manualStop, true)
})

test('writing state never persists a login URL', () => {
  core.writeState({ pid: 42, port: 56789, url: 'http://127.0.0.1:56789/?token=secret' })
  assert.deepEqual(core.readState(), { pid: 42, port: 56789 })
  core.clearState()
})

test.after(() => cleanup(coreHome.root))
