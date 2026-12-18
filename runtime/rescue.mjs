#!/usr/bin/env node
/**
 * DSH 应急版控制脚本。
 *
 * 用法：node rescue.mjs <open|start|stop|status|reap|watch|backup|verify-backup|restore>
 *   open   确保应急实例在跑，然后用默认浏览器打开它
 *   start  只启动，不开浏览器
 *   stop   停止应急实例
 *   status 打印当前状态（JSON，不含凭据）
 *   reap   一次性巡检（计划任务每分钟跑一次）：回收无人使用的应急实例、桌面端消失够久时自动拉起
 *   watch  长驻守护循环（与 reap 同一套逻辑）
 *
 * 应急实例 = 这份自带的 dsh（cli\）用 web 模板的 rescue 配置档启动，
 * 监听 127.0.0.1 的 55800 起的空闲端口，和 ~/.dsh 共用会话、工作区、凭据。
 */
import { localEntry, openBrowser } from '../plugin/browser.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_FILE = fileURLToPath(import.meta.url)
const ROOT = process.env.DSH_RESCUE_HOME
  ? resolve(process.env.DSH_RESCUE_HOME)
  : dirname(dirname(SCRIPT_FILE))
const CLI = join(ROOT, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const STATE_FILE = join(ROOT, 'state.json')
const REAPER_FILE = join(ROOT, 'reaper.json')
const START_LOCK = join(ROOT, 'start.lock')
const WATCH_LOCK = join(ROOT, 'watch.pid')
const LOGS = join(ROOT, 'logs')
const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const PROFILE = 'rescue'
const PORT_BASE = Number(process.env.DSH_RESCUE_PORT_BASE) || 55800
const PORT_SPAN = 20
const IDLE_MS = 30 * 60 * 1000
const QUIET_MS = 2 * 60 * 1000
const COOLDOWN_MS = 60 * 60 * 1000
const AUTO_START_AFTER_MS = 5 * 60 * 1000
const START_TIMEOUT_MS = Number(process.env.DSH_RESCUE_START_TIMEOUT_MS) || 120000
const WATCH_INTERVAL_MS = 60000
const LOG_MAX_BYTES = 1024 * 1024
const WEB_LOG_KEEP = 20

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/** 去掉日志/错误信息里的 token 凭据。 */
function redactText(message) {
  return String(message)
    .replace(/([?&]token=)[^&\s"'<>]+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>')
}

/** Report failed ACL hardening without writing secrets or recursing into the logger. */
function restrictFilePermissions(target, options = {}) {
  if (process.platform !== 'win32') return true
  const user = process.env.USERNAME
  const identity = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user
  const grant = options.directory ? '(OI)(CI)F' : 'F'
  const result = user && spawnSync('icacls.exe', [target, '/inheritance:r', '/grant:r', `${identity}:${grant}`, '/Q'], {
    windowsHide: true, stdio: 'ignore', timeout: 15000,
  })
  if (result?.status === 0) return true
  const warning = '无法收紧文件权限，请检查 ACL：' + target
  console.error('[rescue] ' + warning)
  log(warning)
  return false
}

function rotateIfNeeded(file) {
  try {
    if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) {
      const backup = `${file}.1`
      rmSync(backup, { force: true })
      renameSync(file, backup)
    }
  } catch { /* 日志轮换失败不影响主流程 */ }
}

/** 写一行带时间的日志（自动脱敏、自动轮换），永远不因为日志失败影响主流程。 */
function log(message) {
  try {
    mkdirSync(LOGS, { recursive: true })
    const file = join(LOGS, 'rescue.log')
    rotateIfNeeded(file)
    appendFileSync(file, `[${new Date().toISOString()}] ${redactText(message)}\n`, 'utf8')
  } catch { /* 日志只是辅助 */ }
}

/** 删除过旧的 web-*.log，只保留最近的若干份。 */
function pruneOldWebLogs(keep = WEB_LOG_KEEP) {
  try {
    const files = readdirSync(LOGS)
      .filter((name) => /^web-\d+(?:-\d+)?\.log$/.test(name))
      .map((name) => {
        const full = join(LOGS, name)
        try { return { full, mtime: statSync(full).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)
    for (const file of files.slice(keep)) {
      try {
        for (const suffix of ['', '.reap', '.closed']) rmSync(file.full + suffix, { force: true })
      } catch { /* 仍被占用就下次再删 */ }
    }
  } catch { /* 没有日志目录 */ }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

/** 原子写入 JSON，并收紧权限。 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    restrictFilePermissions(tmp)
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
}

function readState() {
  return readJson(STATE_FILE)
}

function writeState(state) {
  // The token stays in the protected DSH launch log, never in a second file.
  const { url, ...publicState } = state
  writeJsonAtomic(STATE_FILE, publicState)
}

function clearState() {
  rmSync(STATE_FILE, { force: true })
}

function readReaper() {
  if (!existsSync(REAPER_FILE)) return {}
  const value = readJson(REAPER_FILE)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    log('reaper.json 无法读取，暂停自动启动')
    return { manualStop: true }
  }
  return value
}

function writeReaper(state) {
  writeJsonAtomic(REAPER_FILE, state)
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 端口上有没有人应答（没有 token 会得到 401，那也说明服务活着）。 */
function health(port) {
  return new Promise((resolvePromise) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: 4000 }, (response) => {
      response.resume()
      resolvePromise(response.statusCode === 200 || response.statusCode === 401)
    })
    request.on('timeout', () => { request.destroy(); resolvePromise(false) })
    request.on('error', () => resolvePromise(false))
  })
}

function portFree(port) {
  return new Promise((resolvePromise) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.setTimeout(1200)
    socket.once('connect', () => { socket.destroy(); resolvePromise(false) })
    socket.once('timeout', () => { socket.destroy(); resolvePromise(true) })
    socket.once('error', () => { socket.destroy(); resolvePromise(true) })
  })
}

async function pickPort() {
  for (let i = 0; i < PORT_SPAN; i += 1) {
    const port = PORT_BASE + i
    if (await portFree(port)) return port
  }
  throw new Error(`端口 ${PORT_BASE}-${PORT_BASE + PORT_SPAN - 1} 全被占用`)
}

async function handoff(url, port) {
  try { await openBrowser(url) } catch {
    throw new Error(`系统未接受打开请求。请检查默认浏览器后重试，已有登录会话可访问 http://127.0.0.1:${port}/ 。`)
  }
}

/** 等在日志里出现本次启动写入的 `dsh web: <url>` 那一行。 */
async function waitForUrl(logPath, pid, offset) {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (existsSync(logPath)) {
      // 日志是追加的：只搜本次启动之后新写进来的部分，
      // 否则会匹配到上一次运行留下的 URL（token 早就作废了）。
      const text = readFileSync(logPath, 'utf8').slice(offset)
      const match = text.match(/dsh web:\s+(\S+)/)
      if (match) return match[1]
    }
    if (!pidAlive(pid)) return null
    await sleep(400)
  }
  return null
}

/**
 * 端口对应的实例日志：新的按启动时间命名（web-<port>-<ts>.log），老的叫 web-<port>.log。
 * 取最新修改的那个，否则会读到上一次运行留下的旧 URL/token。
 */
function logOfPort(port) {
  const prefix = `web-${port}`
  const candidates = []
  try {
    for (const name of readdirSync(LOGS)) {
      if (name === `${prefix}.log` || (name.startsWith(`${prefix}-`) && name.endsWith('.log'))) {
        const full = join(LOGS, name)
        try { candidates.push([statSync(full).mtimeMs, full]) } catch { /* 刚被清理 */ }
      }
    }
  } catch { /* 没有日志目录 */ }
  candidates.sort((a, b) => b[0] - a[0])
  return candidates.length > 0 ? candidates[0][1] : join(LOGS, `${prefix}.log`)
}

/** 从日志里取最后一条 `dsh web:` URL（同一端口只会有一个实例在写）。 */
function lastUrlInLog(logPath) {
  try {
    const matches = [...readFileSync(logPath, 'utf8').matchAll(/dsh web:\s+(\S+)/g)]
    return matches.length > 0 ? matches[matches.length - 1][1] : null
  } catch {
    return null
  }
}

/** One Windows listener snapshot per scan. Failure is different from no listeners. */
function listeners() {
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  if (result.status !== 0 || !result.stdout?.trim()) throw new Error('无法读取 TCP 监听进程，保留状态')
  const ports = new Map()
  for (const line of result.stdout.split('\n')) {
    const match = line.trim().match(/^TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i)
    if (match) ports.set(Number(match[1]), Number(match[2]))
  }
  if (/\bTCP\b/i.test(result.stdout) && /\s0\.0\.0\.0:0\s/.test(result.stdout) && !/LISTENING/i.test(result.stdout)) {
    throw new Error('无法识别系统返回的监听状态，拒绝继续')
  }
  return ports
}

function pidListeningOn(port) {
  return listeners().get(port) ?? null
}

/** 带 token 的地址能不能真的打开（旧日志里的 token 早就作废，会返回 401）。 */
function tokenLive(url) {
  return new Promise((resolvePromise) => {
    const request = http.get(url, { timeout: 4000 }, (response) => {
      response.resume()
      resolvePromise(response.statusCode >= 200 && response.statusCode < 400)
    })
    request.on('timeout', () => { request.destroy(); resolvePromise(false) })
    request.on('error', () => resolvePromise(false))
  })
}

/** 通过 PowerShell 读取进程命令行与启动时间；读不到返回 null。 */
function processInfo(pid) {
  const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference='SilentlyContinue'; ` +
    `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; ` +
    `if ($null -ne $p) { $c = (Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine; ` +
    `[pscustomobject]@{ commandLine = [string]$c; startTime = $p.StartTime.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 8000,
  })
  if (result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.trim() === '') return null
  try { return JSON.parse(result.stdout.trim()) } catch { return null }
}

/** Match the actual CLI argument, not a partial path in an unrelated command. */
function isRescueCommandLine(commandLine, { cliPath = CLI, port } = {}) {
  if (typeof commandLine !== 'string') return false
  const args = [...commandLine.matchAll(/"([^"]*)"|([^\s"]+)/g)].map(m => m[1] ?? m[2])
  const normalize = path => path.replaceAll('/', '\\').toLowerCase()
  if (args.length !== 7 || normalize(args[1]) !== normalize(cliPath)) return false
  return args[2] === '--profile' && args[3] === PROFILE && args[4] === '--no-open'
    && args[5] === '--port' && /^\d+$/.test(args[6]) && (port === undefined || String(port) === args[6])
}

function verifyRescueProcess(pid, { port, startedAt, processStartedAt, launchedAt, cliPath = CLI } = {}) {
  if (!pidAlive(pid)) return { ok: false, reason: 'process-not-running' }
  if (!Number.isInteger(port) || pidListeningOn(port) !== pid) return { ok: false, reason: 'port-owner-mismatch' }
  const info = processInfo(pid)
  const actual = Date.parse(info?.startTime)
  if (!info?.commandLine || !Number.isFinite(actual)) return { ok: false, reason: 'identity-unavailable' }
  if (!isRescueCommandLine(info.commandLine, { cliPath, port })) return { ok: false, reason: 'command-line-mismatch' }
  // New state preserves the full Windows timestamp. Legacy state used readiness time.
  if (processStartedAt !== undefined) {
    if (info.startTime !== processStartedAt || Date.parse(startedAt) !== actual) return { ok: false, reason: 'start-time-mismatch' }
  } else if (launchedAt !== undefined) {
    if (!Number.isFinite(launchedAt) || actual < launchedAt - 2000 || actual > launchedAt + 15000) {
      return { ok: false, reason: 'start-time-mismatch' }
    }
  } else {
    const expected = Date.parse(startedAt)
    if (!Number.isFinite(expected) || actual > expected + 1000 || actual < expected - START_TIMEOUT_MS - 5000) {
      return { ok: false, reason: 'start-time-mismatch' }
    }
  }
  return { ok: true, startTime: info.startTime }
}

function killPid(pid) {
  const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
  })
  return result.status === 0
}

async function waitPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await sleep(200)
  }
  return !pidAlive(pid)
}

function logEvidence(port) {
  const file = logOfPort(port)
  const stamp = file.match(/web-\d+-(\d+)\.log$/)
  if (!stamp) return null
  return { file, launchedAt: Number(stamp[1]) }
}

function stateFor(pid, port, startTime) {
  return { pid, port, startedAt: startTime, processStartedAt: startTime, cli: CLI, profile: PROFILE }
}

async function findRunning() {
  const prior = readState()
  const ports = listeners()
  for (let port = PORT_BASE; port < PORT_BASE + PORT_SPAN; port++) {
    const pid = ports.get(port)
    if (!pid) continue
    const evidence = logEvidence(port)
    if (!evidence) continue
    const current = prior?.pid === pid
    if (current && prior.port !== port) throw new Error('已记录的实例端口无法核对，保留状态')
    const verify = verifyRescueProcess(pid, current ? {
      port, startedAt: prior.startedAt, processStartedAt: prior.processStartedAt,
    } : { port, launchedAt: evidence.launchedAt })
    if (!verify.ok) {
      if (current || verify.reason === 'identity-unavailable') throw new Error('已知实例无法核验：' + verify.reason)
      continue
    }
    const url = localEntry(lastUrlInLog(evidence.file), `http://127.0.0.1:${port}/`)
    if (!url || !await tokenLive(url)) throw new Error('已有实例的登录入口不可用，保留进程并停止重复启动')
    return { ...stateFor(pid, port, verify.startTime), url }
  }
  if (prior && pidAlive(prior.pid)) throw new Error('已记录的进程仍存在但未能确认身份，请检查 status 和日志')
  return null
}

// Serialize start, stop and reap. The OS releases the pipe on crashes. Keeping
// start.lock as a compatibility flag also handles an upgrade from 1.1.0.
const lockKey = createHash('sha256').update(ROOT.toLowerCase()).digest('hex').slice(0, 32)
const mutex = `\\\\.\\pipe\\dsh-rescue-${lockKey}`

async function acquireStartLock() {
  const deadline = Date.now() + START_TIMEOUT_MS + 5000
  while (Date.now() < deadline) {
    const server = process.platform === 'win32' ? net.createServer(socket => socket.destroy()) : null
    try {
      if (server) await new Promise((ok, reject) => {
        server.once('error', reject)
        server.listen(mutex, ok)
      })
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err
      await sleep(150)
      continue
    }
    try {
      if (existsSync(START_LOCK)) {
        const old = readJson(START_LOCK)
        const age = Date.now() - statSync(START_LOCK).mtimeMs
        const valid = Number.isSafeInteger(old?.pid) && old.pid > 0 && Number.isFinite(old.createdAt)
        const stale = valid
          ? !pidAlive(old.pid) || Date.now() - old.createdAt > START_TIMEOUT_MS + 30000
          : age > 1200
        if (!stale) {
          server?.close()
          await sleep(150)
          continue
        }
        rmSync(START_LOCK, { force: true })
      }
      const id = randomUUID()
      writeFileSync(START_LOCK, JSON.stringify({ id, pid: process.pid, createdAt: Date.now() }), { flag: 'wx' })
      return { server, id }
    } catch (err) {
      server?.close()
      if (err.code !== 'EEXIST' && err.code !== 'ENOENT') throw err
      await sleep(150)
    }
  }
  throw new Error('等待启动或停止操作超时')
}

function releaseStartLock(lock) {
  try {
    if (readJson(START_LOCK)?.id === lock.id) rmSync(START_LOCK, { force: true })
  } finally { lock.server?.close() }
}

async function serialized(work) {
  const lock = await acquireStartLock()
  try { return await work() } finally { releaseStartLock(lock) }
}

async function startServer({ browser = false } = {}) {
  return serialized(async () => {
    const state = await startLocked()
    const r = readReaper()
    if (r.manualStop) {
      delete r.manualStop
      writeReaper(r)
    }
    if (browser) await handoff(state.url, state.port)
    const { url, ...result } = state
    return result
  })
}

async function startLocked() {
  const found = await findRunning()
  if (found) {
    writeState(found)
    log(`复用已在运行的应急实例：端口 ${found.port}`)
    return found
  }
  clearState()
  mkdirSync(LOGS, { recursive: true, mode: 0o700 })
  if (!restrictFilePermissions(LOGS, { directory: true })) throw new Error('无法保护含登录凭据的日志，未启动新实例')
  const port = await pickPort()
  const launchedAt = Date.now()
  const logPath = join(LOGS, `web-${port}-${launchedAt}.log`)
  const fd = openSync(logPath, 'ax', 0o600)
  let child
  try {
    console.log(`[rescue] starting on port ${port} ...`)
    child = spawn(process.execPath, [CLI, '--profile', PROFILE, '--no-open', '--port', String(port)], {
      detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, DSH_HOME: HOME, DSH_RESCUE_REAP_FILE: logPath + '.reap' },
    })
    child.on('error', () => log('无法启动应急进程'))
    child.unref()
  } finally { closeSync(fd) }
  const url = localEntry(await waitForUrl(logPath, child.pid, 0), `http://127.0.0.1:${port}/`)
  if (!url) {
    // Use the child handle only, never an unverified PID from a timeout.
    if (child.exitCode === null) child.kill()
    throw new Error(`应急实例未提供有效的本机入口，详见 ${logPath}`)
  }
  const identity = verifyRescueProcess(child.pid, { port, launchedAt })
  if (!identity.ok) throw new Error('启动后无法核验进程，未打开浏览器：' + identity.reason)
  const state = stateFor(child.pid, port, identity.startTime)
  writeState(state)
  pruneOldWebLogs()
  log(`应急实例就绪：端口 ${port}（pid ${child.pid}）`)
  return { ...state, url }
}

async function stopServer(options = {}) {
  const { state = readState(), verify = verifyRescueProcess, kill = killPid, waitExit = waitPidExit, orphan = false } = options
  if (!state) return { stopped: false, alreadyStopped: true, reason: 'no-state' }
  if (!Number.isSafeInteger(state.pid) || state.pid <= 0 || !Number.isInteger(state.port)) {
    return { stopped: false, alreadyStopped: false, reason: 'invalid-state' }
  }
  if (!pidAlive(state.pid)) {
    if (!orphan) clearState()
    return { stopped: false, alreadyStopped: true, reason: 'process-not-running' }
  }
  const identity = verify(state.pid, {
    port: state.port, cliPath: CLI, startedAt: state.startedAt,
    processStartedAt: state.processStartedAt, launchedAt: orphan ? state.launchedAt : undefined,
  })
  if (!identity.ok) {
    log(`拒绝停止 pid ${state.pid}（${identity.reason}），保留状态`)
    return { stopped: false, alreadyStopped: false, reason: identity.reason }
  }
  if (!kill(state.pid) || !await waitExit(state.pid, 4000)) {
    log(`停止应急实例失败（pid ${state.pid}），保留状态`)
    return { stopped: false, alreadyStopped: false, reason: 'kill-failed' }
  }
  if (!orphan) clearState()
  log(`已停止应急实例（pid ${state.pid}）`)
  return { stopped: true, alreadyStopped: false, reason: 'stopped' }
}

async function stopAll(options = {}) {
  return serialized(async () => {
    // Keep this durable even if this stop fails. Only an explicit start/open resets it.
    writeReaper({ ...readReaper(), manualStop: true })
    const state = readState()
    const seen = new Set()
    if (state) seen.add(state.pid)
    const primary = await stopServer({ ...options, state })
    let stopped = Number(primary.stopped)
    let failed = Number(!primary.stopped && !primary.alreadyStopped)
    const ports = (options.listeners ?? listeners)()
    for (let port = PORT_BASE; port < PORT_BASE + PORT_SPAN; port++) {
      const pid = ports.get(port)
      if (!pid || seen.has(pid)) continue
      const evidence = logEvidence(port)
      if (!evidence) {
        // Lost log means we cannot safely kill a possible rescue orphan or purge its files.
        const info = processInfo(pid)
        if (!info?.commandLine || isRescueCommandLine(info.commandLine, { port })) {
          log(`端口 ${port} 进程归属或启动记录无法确认，保留文件`)
          failed++
        }
        continue
      }
      seen.add(pid)
      const result = await stopServer({ ...options, state: { pid, port, launchedAt: evidence.launchedAt }, orphan: true })
      if (result.stopped) stopped++
      else if (!result.alreadyStopped && result.reason !== 'command-line-mismatch') failed++
    }
    return { stopped, failed }
  })
}


/** ~/.dsh/sessions 里最近一次写入的时间。 */
function lastSessionWrite() {
  let newest = 0
  const root = join(HOME, 'sessions')
  try {
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const workspaceDir = join(root, workspace.name)
      for (const session of readdirSync(workspaceDir, { withFileTypes: true })) {
        try {
          const info = statSync(join(workspaceDir, session.name))
          if (info.mtimeMs > newest) newest = info.mtimeMs
        } catch { /* 正在删除 */ }
      }
    }
  } catch { /* 还没有会话目录 */ }
  return newest
}

/** 端口上的 ESTABLISHED 连接对（排除本进程自己的探测）。 */
function establishedPairs(port) {
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  if (result.status !== 0 || !result.stdout?.trim()) {
    if (process.env.RESCUE_DEBUG === '1') log(`netstat 读不到输出：${result.error?.code ?? 'unknown'}`)
    return null
  }
  const pairs = new Set()
  for (const line of result.stdout.split('\n')) {
    if (!line.includes('ESTABLISHED')) continue
    const columns = line.trim().split(/\s+/)
    if (columns.length < 5) continue
    const local = columns[1]
    const remote = columns[2]
    if (!local.endsWith(`:${port}`) && !remote.endsWith(`:${port}`)) continue
    const owner = Number(columns[columns.length - 1])
    if (owner === process.pid) continue
    pairs.add(`${local}|${remote}`)
  }
  return pairs
}

function desktopRunning() {
  const image = process.env.DSH_DESKTOP_IMAGE || 'DeepSeek Harness.exe'
  const result = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  if (typeof result.stdout === 'string' && result.stdout.toLowerCase().includes(image.toLowerCase())) {
    return true
  }
  // 程序改名/换位置时的后备：按默认安装路径匹配进程可执行文件路径。
  const exe = process.env.DSH_DESKTOP_EXE
    || join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
  if (!existsSync(exe)) return false
  const script = `$ErrorActionPreference='SilentlyContinue'; $p = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exe.replace(/'/g, "''")}' }; if ($p) { 'yes' }`
  const fallback = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 8000,
  })
  return typeof fallback.stdout === 'string' && fallback.stdout.trim() === 'yes'
}

function autoStartDisabled(r) {
  return process.env.DSH_RESCUE_AUTOSTART === '0' || r.autoStart === false || r.manualStop === true
}

/** Reaper may request cleanup but never terminates an instance. */
async function reapOnce(options = {}) {
  return serialized(async () => {
    const now = options.now ?? Date.now()
    const r = readReaper()
    const desktop = options.desktop ?? desktopRunning()
    const state = readState()
    let running = false
    r.lastRunAt = new Date(now).toISOString()
    if (state && pidAlive(state.pid)) {
      // On a transient failure retain ownership and do not start another copy.
      running = true
      const pairs = (options.connections ?? establishedPairs)(state.port)
      if (pairs === null || pairs.size > 0) r.lastBusyAt = now
      const lastActive = Math.max(r.lastBusyAt || 0, Date.parse(state.startedAt) || 0)
      const idle = desktop ? now - lastActive > QUIET_MS
        : now - Math.max(lastSessionWrite(), lastActive) > IDLE_MS
      if (idle && await (options.health ?? health)(state.port)) {
        const identity = (options.verify ?? verifyRescueProcess)(state.pid, {
          port: state.port, startedAt: state.startedAt, processStartedAt: state.processStartedAt,
        })
        const evidence = logEvidence(state.port)
        if (identity.ok && evidence) {
          writeJsonAtomic(evidence.file + '.reap', { pid: state.pid, at: Date.now() })
          log('已请求 Guard 确认标签页及任务状态，巡检不会强制退出')
        }
      }
    } else {
      if (state) {
        const previous = logEvidence(state.port)
        const notice = previous && readJson(previous.file + '.closed')
        clearState()
        if (notice && notice.pid === state.pid) rmSync(previous.file + '.closed', { force: true })
        if (!desktop && notice && notice.pid === state.pid) {
          r.cooldownUntil = now + COOLDOWN_MS
          r.absentSince = now
        }
      }
      const found = await findRunning()
      if (found) { writeState(found); running = true }
    }
    if (desktop) {
      r.absentSince = null
      r.cooldownUntil = 0
    } else {
      r.absentSince ??= now
      if (!running && !autoStartDisabled(r) && !(r.cooldownUntil > now)
          && now - r.absentSince >= AUTO_START_AFTER_MS) {
        try { await startLocked() } catch (err) { log('自动启动失败：' + err.message) }
        r.absentSince = now
      }
    }
    writeReaper(r)
  })
}


async function watch() {
  // 单实例：登录自启和手动启动同时发生时只留一个。
  const existing = Number((() => { try { return readFileSync(WATCH_LOCK, 'utf8').trim() } catch { return '' } })())
  if (Number.isFinite(existing) && pidAlive(existing)) {
    log(`守护已在运行（pid ${existing}），本次退出`)
    return
  }
  writeFileSync(WATCH_LOCK, String(process.pid), 'utf8')
  const releaseLock = () => {
    try {
      if (Number(readFileSync(WATCH_LOCK, 'utf8').trim()) === process.pid) rmSync(WATCH_LOCK, { force: true })
    } catch { /* 已经没了 */ }
  }
  process.on('exit', releaseLock)

  log('守护启动')
  let stopped = false
  const tick = async () => {
    if (stopped) return
    try { await reapOnce() } catch (error) { log(`守护循环出错：${error?.message ?? error}`) }
  }
  await tick()
  const timer = setInterval(tick, WATCH_INTERVAL_MS)
  process.on('SIGINT', () => { stopped = true; clearInterval(timer); process.exit(0) })
}

function versionOf(packageJsonPath) {
  const pkg = readJson(packageJsonPath)
  return pkg && typeof pkg.version === 'string' ? pkg.version : null
}

const profileFile = join(HOME, 'profiles', PROFILE, 'package.json')
const backupDir = join(ROOT, 'profile-backups')
const digest = data => createHash('sha256').update(data).digest('hex')

function validateProfile(text) {
  let profile
  try { profile = JSON.parse(text) } catch { throw new Error('应急配置不是有效的 JSON，拒绝使用') }
  const bundles = profile?.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || !bundles.includes('@local/dsh-rescue-guard')) {
    throw new Error('应急配置缺少 Guard，拒绝使用')
  }
}

function saveSnapshot(text, kind) {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  if (lstatSync(backupDir).isSymbolicLink() || !restrictFilePermissions(backupDir, { directory: true })) {
    throw new Error('无法保护备份目录')
  }
  const id = kind + '-' + randomUUID() + '.json'
  writeJsonAtomic(join(backupDir, id), {
    schema: 1, kind, createdAt: new Date().toISOString(), sha256: digest(text), text,
  })
  return id
}

function backupProfile() {
  if (!lstatSync(profileFile).isFile()) throw new Error('应急配置不是普通文件')
  const text = readFileSync(profileFile, 'utf8')
  validateProfile(text)
  return saveSnapshot(text, 'profile')
}

function readSnapshot(id) {
  // Both explicit backups and undo copies use saveSnapshot(). Never accept a path.
  const match = typeof id === 'string' && /^(profile|before-restore)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/.exec(id)
  if (!match) throw new Error('备份文件名无效')
  const file = join(backupDir, id)
  if (lstatSync(backupDir).isSymbolicLink() || !lstatSync(file).isFile()) throw new Error('备份路径无效')
  const data = readJson(file)
  if (data?.schema !== 1 || data.kind !== match[1] || typeof data.text !== 'string' || data.sha256 !== digest(data.text)) {
    throw new Error('备份完整性校验失败')
  }
  validateProfile(data.text)
  return data.text
}

async function restoreProfile(id, running = findRunning) {
  return serialized(async () => {
    const text = readSnapshot(id)
    if (await running()) throw new Error('请先结束任务并停止应急版')
    for (const dir of [join(HOME, 'profiles'), dirname(profileFile)]) {
      if (!lstatSync(dir).isDirectory()) throw new Error('配置目录不可用或为目录链接')
    }
    let rollback = null
    if (existsSync(profileFile)) {
      if (!lstatSync(profileFile).isFile()) throw new Error('拒绝覆盖非普通配置文件')
      rollback = saveSnapshot(readFileSync(profileFile, 'utf8'), 'before-restore')
    }
    const tmp = profileFile + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
      if (!restrictFilePermissions(tmp)) throw new Error('无法保护还原文件')
      renameSync(tmp, profileFile)
    } finally { rmSync(tmp, { force: true }) }
    return rollback
  })
}

function profileStatus() {
  const pkg = readJson(join(HOME, 'profiles', PROFILE, 'package.json'))
  const bundles = pkg?.dsh?.profile?.bundles
  return {
    present: pkg !== null,
    guardPlugin: Array.isArray(bundles) && bundles.includes('@local/dsh-rescue-guard'),
  }
}

async function status() {
  const state = readState()
  const desktop = desktopRunning()
  // 进程还在但端口不应答，等于没在跑。
  const alive = state !== null && pidAlive(state.pid) && Number.isInteger(state.port) && await health(state.port)
    && verifyRescueProcess(state.pid, { port: state.port, startedAt: state.startedAt, processStartedAt: state.processStartedAt }).ok
  const reaper = readReaper()
  return {
    desktopRunning: desktop,
    rescueRunning: alive,
    // 实例没在跑时，state.json 里的端口和地址就是过期信息，不再报出去。
    port: alive ? state.port : null,
    startedAt: alive ? state.startedAt : null,
    rescueVersion: versionOf(join(ROOT, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')),
    profile: profileStatus(),
    autoStartDisabled: autoStartDisabled(reaper),
    manualStop: reaper.manualStop === true,
    cooldownUntil: reaper.cooldownUntil && reaper.cooldownUntil > Date.now()
      ? new Date(reaper.cooldownUntil).toISOString()
      : null,
    lastReapAt: reaper.lastRunAt ?? null,
    lastSessionWrite: lastSessionWrite() ? new Date(lastSessionWrite()).toISOString() : null,
  }
}

async function main() {
  const mode = process.argv[2] ?? 'open'
  try {
    if (mode === 'backup') {
      console.log('已备份救援配置，文件名 ' + await serialized(backupProfile))
    } else if (mode === 'verify-backup') {
      readSnapshot(process.argv[3])
      console.log('备份校验通过')
    } else if (mode === 'restore') {
      const rollback = await restoreProfile(process.argv[3])
      console.log('已恢复救援配置。' + (rollback ? '恢复前原文保存在 ' + rollback : ''))
    } else if (mode === 'launch') {
      await startServer({ browser: true })
    } else if (mode === 'open') {
      // 桌面端还活着的时候同时开第二个 DSH，会让两边的会话互相锁死。
      if (desktopRunning()) {
        console.log('[rescue] WARNING: the desktop app is running right now.')
        console.log("[rescue] Two DSH instances lock each other's sessions.")
        console.log('[rescue] Opening the rescue copy anyway in 5 seconds (Ctrl+C to cancel) ...')
        await sleep(5000)
      }
      console.log(`[rescue] starting (up to ${Math.round(START_TIMEOUT_MS / 1000)}s) ...`)
      const started = await startServer({ browser: true })
      console.log(`[rescue] ready on port ${started.port}; request sent to default browser`)
    } else if (mode === 'start') {
      const started = await startServer({ browser: false })
      console.log(`应急实例已启动（端口 ${started.port}）`)
    } else if (mode === 'stop') {
      const result = await stopAll()
      console.log(`已停止 ${result.stopped} 个实例，失败 ${result.failed} 个；自动启动已暂停，手动 start/open 可恢复。`)
      if (result.failed > 0) process.exitCode = 1
    } else if (mode === 'status') {
      console.log(JSON.stringify(await status(), null, 2))
    } else if (mode === 'reap') {
      await reapOnce()
    } else if (mode === 'watch') {
      await watch()
    } else {
      console.error(`未知模式：${mode}`)
      process.exitCode = 2
    }
  } catch (error) {
    log(`失败：${error?.message ?? error}`)
    console.error(redactText(error?.message ?? error))
    process.exitCode = 1
  }
}

export {
  COOLDOWN_MS, QUIET_MS, IDLE_MS, AUTO_START_AFTER_MS, START_TIMEOUT_MS, PORT_BASE, PORT_SPAN,
  redactText, pruneOldWebLogs, readState, writeState, clearState, readReaper, writeReaper,
  establishedPairs, isRescueCommandLine, verifyRescueProcess, stopServer, stopAll,
  reapOnce, startServer, status, desktopRunning, health, lastUrlInLog, logOfPort,
  backupProfile, readSnapshot, restoreProfile, acquireStartLock, releaseStartLock, sleep, rotateIfNeeded, writeJsonAtomic, restrictFilePermissions,
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main()
}
