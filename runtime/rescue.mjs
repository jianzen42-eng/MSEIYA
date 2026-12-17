#!/usr/bin/env node
/**
 * DSH 应急版控制脚本。
 *
 * 用法：node rescue.mjs <open|start|stop|status|reap|watch>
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
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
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

/**
 * 在 Windows 上把文件/目录权限收紧到当前用户。失败时静默忽略。
 * 目录必须带 (OI)(CI)，否则之后新建的子文件会继承一个空 ACL。
 */
function restrictFilePermissions(target, options = {}) {
  try {
    if (process.platform !== 'win32') return
    const user = process.env.USERNAME
    if (!user) return
    if (options.directory) {
      // 不要加 /T：递归清理会把已有子文件的继承 ACE 去掉却不给它们补授权。
      spawnSync('icacls', [target, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`, '/Q'], {
        windowsHide: true, stdio: 'ignore', timeout: 15000,
      })
    } else {
      spawnSync('icacls', [target, '/inheritance:r', '/grant:r', `${user}:F`, '/Q'], {
        windowsHide: true, stdio: 'ignore', timeout: 5000,
      })
    }
  } catch { /* 权限收紧只是加固 */ }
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
      try { rmSync(file.full, { force: true }) } catch { /* 仍被占用就下次再删 */ }
    }
  } catch { /* 没有日志目录 */ }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

/** 原子写入 JSON，并收紧权限。 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
  restrictFilePermissions(file)
}

function readState() {
  return readJson(STATE_FILE)
}

function writeState(state) {
  writeJsonAtomic(STATE_FILE, state)
}

function clearState() {
  try { rmSync(STATE_FILE, { force: true }) } catch { /* 不存在就算了 */ }
}

function readReaper() {
  return readJson(REAPER_FILE) || {}
}

function writeReaper(state) {
  try { writeJsonAtomic(REAPER_FILE, state) } catch { /* 状态写不进去也不影响 */ }
}

function pidAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false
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

function openBrowser(url) {
  // cmd 的 start 需要一个空标题参数，否则带引号的 URL 会被当成窗口标题。
  const child = spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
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
      if (name === `${prefix}.log` || name.startsWith(`${prefix}-`)) {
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

/** 谁在监听这个端口（netstat 的最后一列是 pid）。 */
function pidListeningOn(port) {
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  if (typeof result.stdout !== 'string') return null
  for (const line of result.stdout.split('\n')) {
    if (!line.includes('LISTENING')) continue
    const columns = line.trim().split(/\s+/)
    if (columns.length < 5) continue
    if (!columns[1].endsWith(`:${port}`)) continue
    const pid = Number(columns[columns.length - 1])
    if (Number.isFinite(pid) && pid > 0) return pid
  }
  return null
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
  if (process.platform !== 'win32') return null
  const script = `$ErrorActionPreference='SilentlyContinue'; ` +
    `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; ` +
    `if ($null -ne $p) { $c = (Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine; ` +
    `[pscustomobject]@{ commandLine = [string]$c; startTime = $p.StartTime.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 8000,
  })
  if (result.status !== 0 || typeof result.stdout !== 'string' || result.stdout.trim() === '') return null
  try { return JSON.parse(result.stdout.trim()) } catch { return null }
}

/** 命令行是不是本应急副本的 dsh 进程。 */
function isRescueCommandLine(commandLine, { cliPath = CLI, port } = {}) {
  if (typeof commandLine !== 'string' || commandLine === '') return false
  const normalized = commandLine.replace(/\//g, '\\').toLowerCase()
  if (!normalized.includes(cliPath.replace(/\//g, '\\').toLowerCase())) return false
  if (!/--profile\s+rescue\b/.test(normalized)) return false
  if (port !== undefined && !new RegExp(`--port\\s+${Number(port)}\\b`).test(normalized)) return false
  return true
}

/**
 * 停止前的身份核验：pid 活着、该端口的监听者就是它、命令行是本应急副本的 dsh，
 * 且进程启动时间与记录的 startedAt 对得上（允许启动耗时误差）。
 */
function verifyRescueProcess(pid, { port, startedAt, cliPath = CLI } = {}) {
  if (!pidAlive(pid)) return { ok: false, reason: 'process-not-running' }
  if (port !== undefined) {
    const listener = pidListeningOn(port)
    if (listener === null) return { ok: false, reason: 'port-not-listening' }
    if (listener !== pid) return { ok: false, reason: 'port-owned-by-other-process' }
  }
  const info = processInfo(pid)
  if (info === null || !info.commandLine) return { ok: false, reason: 'identity-unavailable' }
  if (!isRescueCommandLine(info.commandLine, { cliPath, port })) {
    return { ok: false, reason: 'command-line-mismatch' }
  }
  if (startedAt && info.startTime) {
    const expected = Date.parse(startedAt)
    const actual = Date.parse(info.startTime)
    if (Number.isFinite(expected) && Number.isFinite(actual)) {
      const tolerance = START_TIMEOUT_MS + 60000
      if (actual > expected + 30000 || actual < expected - tolerance) {
        return { ok: false, reason: 'start-time-mismatch' }
      }
    }
  }
  return { ok: true }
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

/**
 * 找一个已经在跑的应急实例——包括上次启动器半路被关掉、状态文件没写下来的那种。
 * URL 必须从该端口最新一份日志里取，并且用 token 实测能打开，避免拿到过期 token。
 */
async function findRunning() {
  for (let i = 0; i < PORT_SPAN; i += 1) {
    const port = PORT_BASE + i
    if (!await health(port)) continue
    const logPath = logOfPort(port)
    const url = lastUrlInLog(logPath)
    if (url === null) continue
    if (!await tokenLive(url)) continue
    const pid = pidListeningOn(port)
    if (pid === null) continue
    const identity = verifyRescueProcess(pid, { port })
    if (!identity.ok) continue
    let startedAt = new Date().toISOString()
    try { startedAt = new Date(statSync(logPath).mtimeMs).toISOString() } catch { /* 用当前时间 */ }
    return { pid, port, url, startedAt, cli: CLI }
  }
  return null
}

function readStartLock() {
  try {
    const value = JSON.parse(readFileSync(START_LOCK, 'utf8'))
    return value && typeof value.pid === 'number' ? value : null
  } catch { return null }
}

function tryAcquireStartLock() {
  try {
    const fd = openSync(START_LOCK, 'wx')
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')
    } finally {
      closeSync(fd)
    }
    return true
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    return false
  }
}

function releaseStartLock() {
  try {
    const lock = readStartLock()
    if (lock === null || lock.pid === process.pid) rmSync(START_LOCK, { force: true })
  } catch { /* 忽略 */ }
}

async function waitForReady(deadline) {
  while (Date.now() < deadline) {
    const state = readState()
    if (state && pidAlive(state.pid) && await health(state.port)) return state
    const found = await findRunning()
    if (found) { writeState(found); return found }
    await sleep(400)
  }
  return null
}

async function startServer({ browser = false } = {}) {
  if (!tryAcquireStartLock()) {
    // 另一个启动流程正在进行：等它就绪，复用同一个实例。
    const ready = await waitForReady(Date.now() + START_TIMEOUT_MS)
    if (ready) {
      log(`等待并发启动完成，复用端口 ${ready.port}`)
      if (browser) openBrowser(ready.url)
      return ready
    }
    const lock = readStartLock()
    if (lock && (!pidAlive(lock.pid) || Date.now() - (lock.createdAt || 0) > START_TIMEOUT_MS + 30000)) {
      rmSync(START_LOCK, { force: true })
    }
    throw new Error('另一个启动流程正在进行，等待就绪超时')
  }
  try {
    const found = await findRunning()
    if (found) {
      writeState(found)
      log(`复用已在运行的应急实例：端口 ${found.port}`)
      if (browser) openBrowser(found.url)
      return found
    }
    clearState()
    mkdirSync(LOGS, { recursive: true })
    pruneOldWebLogs()
    // web-*.log 里有 dsh 自己打印的带 token 的启动 URL，目录权限收紧到当前用户。
    restrictFilePermissions(LOGS, { directory: true })

    const port = await pickPort()
    // 每次启动一个独立日志，避免读到上一次运行留下的 URL。
    const logPath = join(LOGS, `web-${port}-${Date.now()}.log`)
    const fd = openSync(logPath, 'a')
    log(`启动应急实例：端口 ${port}`)
    console.log(`[rescue] starting on port ${port} ...`)
    const child = spawn(
      process.execPath,
      [CLI, '--profile', PROFILE, '--no-open', '--port', String(port)],
      {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
        env: { ...process.env, DSH_HOME: HOME },
      },
    )
    child.unref()
    closeSync(fd)

    const url = await waitForUrl(logPath, child.pid, 0)
    if (!url) {
      log('应急实例启动失败或超时')
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }) } catch { /* 已经退出 */ }
      throw new Error(`应急实例没有在 ${Math.round(START_TIMEOUT_MS / 1000)} 秒内就绪，详见 ${logPath}`)
    }
    const next = { pid: child.pid, port, url, startedAt: new Date().toISOString(), cli: CLI, profile: PROFILE }
    writeState(next)
    log(`应急实例就绪：端口 ${port}（pid ${child.pid}）`)
    if (browser) openBrowser(url)
    return next
  } finally {
    releaseStartLock()
  }
}

/**
 * 停止状态文件对应的实例；只有在身份核验通过、taskkill 成功且进程确实退出后才清除状态。
 * 返回 { stopped, alreadyStopped, reason }。
 */
async function stopServer(options = {}) {
  const state = options.state !== undefined ? options.state : readState()
  if (!state) return { stopped: false, alreadyStopped: true, reason: 'no-state' }
  if (!pidAlive(state.pid)) {
    clearState()
    return { stopped: false, alreadyStopped: true, reason: 'process-not-running' }
  }
  const verify = options.verify || verifyRescueProcess
  const identity = verify(state.pid, { port: state.port, startedAt: state.startedAt, cliPath: state.cli || CLI })
  if (!identity.ok) {
    log(`拒绝停止 pid ${state.pid}：身份核验未通过（${identity.reason}），保留状态`)
    return { stopped: false, alreadyStopped: false, reason: identity.reason }
  }
  const kill = options.kill || killPid
  const waitExit = options.waitExit || waitPidExit
  const killed = kill(state.pid)
  const exited = await waitExit(state.pid, 4000)
  if (!killed || !exited) {
    log(`停止应急实例失败（pid ${state.pid}，taskkill=${killed}，exited=${exited}），保留状态`)
    return { stopped: false, alreadyStopped: false, reason: 'kill-failed' }
  }
  clearState()
  log(`已停止应急实例（pid ${state.pid}）`)
  return { stopped: true, alreadyStopped: false, reason: 'stopped' }
}

/**
 * 把所有应急实例都停掉：状态文件里那个，加上端口范围内还在应答的孤儿。
 * 孤儿同样要经过命令行身份核验才允许终止。
 */
async function stopAll(options = {}) {
  let stopped = 0
  let failed = 0
  const primary = await stopServer(options)
  if (primary.stopped) stopped += 1
  if (!primary.stopped && !primary.alreadyStopped) failed += 1
  for (let i = 0; i < PORT_SPAN; i += 1) {
    const port = PORT_BASE + i
    const pid = pidListeningOn(port)
    if (pid === null) continue
    const hasOurLog = lastUrlInLog(logOfPort(port)) !== null
    if (!hasOurLog) continue
    if (primary.stopped && primary.reason === 'stopped') { /* 已停止的主实例也在这个端口上，下面会看到监听已消失 */ }
    const identity = verifyRescueProcess(pid, { port, cliPath: CLI })
    if (!identity.ok) {
      log(`跳过端口 ${port} 上的 pid ${pid}：身份核验未通过（${identity.reason}）`)
      continue
    }
    const kill = options.kill || killPid
    const waitExit = options.waitExit || waitPidExit
    const killed = kill(pid)
    const exited = await waitExit(pid, 4000)
    if (killed && exited) {
      log(`已停止孤儿实例（端口 ${port}，pid ${pid}）`)
      stopped += 1
    } else {
      log(`停止孤儿实例失败（端口 ${port}，pid ${pid}，taskkill=${killed}，exited=${exited}）`)
      failed += 1
    }
  }
  return { stopped, failed }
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
  if (typeof result.stdout !== 'string') {
    if (process.env.RESCUE_DEBUG === '1') log(`netstat 读不到输出：${result.error?.code ?? 'unknown'}`)
    return new Set()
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
  return process.env.DSH_RESCUE_AUTOSTART === '0' || r.autoStart === false
}

/**
 * 一次性巡检，供 Windows 计划任务每分钟调用一次。
 *  - 桌面端活着：应急实例连续 2 分钟没有任何浏览器连接 → 停掉（释放会话锁）。
 *  - 桌面端不在：按闲置 30 分钟规则收掉；桌面端连续消失 5 分钟 → 自动拉起应急实例。
 *  - 自动停止后进入冷却期（默认 60 分钟），避免同一轮或紧接着又自动拉起。
 */
async function reapOnce(options = {}) {
  const now = options.now ?? Date.now()
  const r = readReaper()
  r.lastRunAt = new Date(now).toISOString()
  const desktop = options.desktop !== undefined ? options.desktop : desktopRunning()

  let state = readState()
  let running = false
  let autoStopped = false

  if (state !== null && pidAlive(state.pid)) {
    // 先拍连接快照，再做 health 探测，避免把本次探测的连接算成"有人在用"。
    const busy = establishedPairs(state.port).size > 0
    running = await health(state.port)
    if (!running) {
      clearState()
      state = null
    } else {
      if (busy) r.lastBusyAt = now
      const lastActive = Math.max(r.lastBusyAt || 0, Date.parse(state.startedAt) || 0)
      let shouldStop = false
      if (desktop && !busy && now - lastActive > QUIET_MS) {
        log('桌面端在运行且应急版无人连接，自动关闭')
        shouldStop = true
      } else if (!desktop && !busy && now - Math.max(lastSessionWrite(), lastActive) > IDLE_MS) {
        log('桌面端未运行且应急版闲置超时，自动关闭')
        shouldStop = true
      }
      if (shouldStop) {
        const result = await stopServer()
        if (result.stopped || result.alreadyStopped) {
          running = false
          state = null
          if (!desktop && result.stopped) {
            autoStopped = true
            r.cooldownUntil = now + COOLDOWN_MS
            r.absentSince = now
          }
        }
      }
    }
  } else if (state !== null) {
    clearState()
    state = null
  }

  // 状态文件缺失/过期但端口上确实有应急实例：认领它，下一轮就能正常管。
  if (!running && state === null && !autoStopped) {
    const found = await findRunning()
    if (found !== null) {
      writeState(found)
      running = true
      state = found
    }
  }

  if (r.lastBusyAt === undefined) r.lastBusyAt = 0
  if (desktop) {
    r.absentSince = null
    r.cooldownUntil = 0
  } else {
    if (!r.absentSince) r.absentSince = now
    const coolingDown = typeof r.cooldownUntil === 'number' && now < r.cooldownUntil
    if (!running && !autoStopped && !autoStartDisabled(r) && !coolingDown
        && now - r.absentSince >= AUTO_START_AFTER_MS) {
      try {
        log('桌面端已消失 5 分钟，自动拉起应急实例')
        await startServer({ browser: false })
        running = true
      } catch (error) {
        log(`自动拉起失败：${error?.message ?? error}`)
      }
      r.absentSince = now
    }
  }
  writeReaper(r)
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
  const alive = state !== null && pidAlive(state.pid) && await health(state.port)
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
    if (mode === 'open') {
      // 桌面端还活着的时候同时开第二个 DSH，会让两边的会话互相锁死。
      if (desktopRunning()) {
        console.log('[rescue] WARNING: the desktop app is running right now.')
        console.log("[rescue] Two DSH instances lock each other's sessions.")
        console.log('[rescue] Opening the rescue copy anyway in 5 seconds (Ctrl+C to cancel) ...')
        await sleep(5000)
      }
      console.log(`[rescue] starting (up to ${Math.round(START_TIMEOUT_MS / 1000)}s) ...`)
      const started = await startServer({ browser: true })
      console.log(`[rescue] ready on port ${started.port}; browser opened`)
    } else if (mode === 'start') {
      const started = await startServer({ browser: false })
      console.log(`应急实例已启动（端口 ${started.port}）`)
    } else if (mode === 'stop') {
      const result = await stopAll()
      console.log(result.stopped > 0 ? `已停止 ${result.stopped} 个实例` : (result.failed > 0 ? '停止失败' : '本来就没在跑'))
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
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}

export {
  COOLDOWN_MS, QUIET_MS, IDLE_MS, AUTO_START_AFTER_MS, START_TIMEOUT_MS, PORT_BASE, PORT_SPAN,
  redactText, pruneOldWebLogs, readState, writeState, clearState, readReaper, writeReaper,
  establishedPairs, isRescueCommandLine, verifyRescueProcess, stopServer, stopAll,
  reapOnce, startServer, status, desktopRunning, health, lastUrlInLog, logOfPort,
  sleep, rotateIfNeeded, writeJsonAtomic, restrictFilePermissions,
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main()
}
