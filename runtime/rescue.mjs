#!/usr/bin/env node
/**
 * DSH 应急版控制脚本。
 *
 * 用法：node rescue.mjs <open|start|stop|status|reap|watch>
 *   open   确保应急实例在跑，然后用默认浏览器打开它
 *   start  只启动，不开浏览器
 *   stop   停止应急实例
 *   status 打印当前状态（JSON）
 *   reap   一次性巡检（计划任务每分钟跑一次）：回收无人使用的应急实例、桌面端消失够久时自动拉起
 *   watch  旧的长驻守护，逻辑同 reap 的循环版
 *
 * 应急实例 = 这份自带的 dsh（cli\）用 web 模板的 rescue 配置档启动，
 * 监听 127.0.0.1 的 55800 起的空闲端口，和 ~/.dsh 共用会话、工作区、凭据。
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const STATE = join(ROOT, 'state.json')
const REAPER = join(ROOT, 'reaper.json')
const LOGS = join(ROOT, 'logs')
const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const PROFILE = 'rescue'
const PORT_BASE = 55800
const PORT_SPAN = 20
const IDLE_MS = 30 * 60 * 1000
const QUIET_MS = 2 * 60 * 1000
const AUTO_START_AFTER_MS = 5 * 60 * 1000
const START_TIMEOUT_MS = 120000
const WATCH_INTERVAL_MS = 60000

mkdirSync(LOGS, { recursive: true })

/** 写一行带时间的日志，永远不因为日志失败影响主流程。 */
function log(message) {
  try {
    appendFileSync(join(LOGS, 'rescue.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8')
  } catch { /* 日志只是辅助 */ }
}

function readState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return null }
}

function writeState(state) {
  writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

function clearState() {
  try { rmSync(STATE, { force: true }) } catch { /* 不存在就算了 */ }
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
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: 4000 }, (response) => {
      response.resume()
      resolve(response.statusCode === 200 || response.statusCode === 401)
    })
    request.on('timeout', () => { request.destroy(); resolve(false) })
    request.on('error', () => resolve(false))
  })
}

function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.setTimeout(1200)
    socket.once('connect', () => { socket.destroy(); resolve(false) })
    socket.once('timeout', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => { socket.destroy(); resolve(true) })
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
    await new Promise((resolve) => setTimeout(resolve, 400))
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
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true })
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
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: 4000 }, (response) => {
      response.resume()
      resolve(response.statusCode >= 200 && response.statusCode < 400)
    })
    request.on('timeout', () => { request.destroy(); resolve(false) })
    request.on('error', () => resolve(false))
  })
}

/**
 * 找一个已经在跑的应急实例——包括上次启动器半路被关掉、状态文件没写下来的那种。
 * 不这样做的话，每点一次就会多留一个实例、白占一个端口。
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
    let startedAt = new Date().toISOString()
    try { startedAt = new Date(statSync(logPath).mtimeMs).toISOString() } catch { /* 用当前时间 */ }
    return { pid, port, url, startedAt }
  }
  return null
}

async function startServer({ browser = false } = {}) {
  // 先认领已经在跑的实例，避免重复启动。
  const found = await findRunning()
  if (found) {
    writeState(found)
    log(`复用已在运行的应急实例：端口 ${found.port}`)
    if (browser) openBrowser(found.url)
    return found
  }
  clearState()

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
    throw new Error(`应急实例没有在 ${START_TIMEOUT_MS / 1000} 秒内就绪，详见 ${logPath}`)
  }
  const next = { pid: child.pid, port, url, startedAt: new Date().toISOString() }
  writeState(next)
  log(`应急实例就绪：${url}`)
  if (browser) openBrowser(url)
  return next
}

function stopServer() {
  const state = readState()
  if (!state) return false
  if (pidAlive(state.pid)) {
    spawnSync('taskkill', ['/PID', String(state.pid), '/T', '/F'], { windowsHide: true })
    log(`已停止应急实例（pid ${state.pid}）`)
  }
  clearState()
  return true
}

/**
 * 把所有应急实例都停掉：状态文件里那个，加上端口范围内还在应答的孤儿
 * （上次启动器被关掉、没写状态的那些）。只认能对上本目录日志的端口。
 */
function stopAll() {
  let stopped = 0
  if (stopServer()) stopped += 1
  for (let i = 0; i < PORT_SPAN; i += 1) {
    const port = PORT_BASE + i
    const pid = pidListeningOn(port)
    if (pid === null) continue
    const hasOurLog = lastUrlInLog(logOfPort(port)) !== null
    if (!hasOurLog) continue
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    log(`已停止孤儿实例（端口 ${port}，pid ${pid}）`)
    stopped += 1
  }
  clearState()
  return stopped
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

/**
 * 端口上的 ESTABLISHED 连接对。health() 每轮的探测也会留下一行，
 * 所以还要靠"连续两轮都出现"来区分真正的浏览器连接（见 watch）。
 */
function establishedPairs(port) {
  const result = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true })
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
  const result = spawnSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], { encoding: 'utf8', windowsHide: true })
  return typeof result.stdout === 'string' && result.stdout.includes('DeepSeek Harness.exe')
}

async function watch() {
  // 单实例：登录自启和手动启动同时发生时只留一个。
  const lockPath = join(ROOT, 'watch.pid')
  try {
    const existing = Number(readFileSync(lockPath, 'utf8').trim())
    if (pidAlive(existing)) {
      log(`守护已在运行（pid ${existing}），本次退出`)
      return
    }
  } catch { /* 没有锁文件 */ }
  writeFileSync(lockPath, String(process.pid), 'utf8')
  const releaseLock = () => {
    try {
      if (Number(readFileSync(lockPath, 'utf8').trim()) === process.pid) rmSync(lockPath, { force: true })
    } catch { /* 已经没了 */ }
  }
  process.on('exit', releaseLock)

  log('守护启动')
  let desktopMisses = 0
  let quietTicks = 0
  let lastPairs = new Set()
  let stopping = false
  const tick = async () => {
    if (stopping) return
    try {
      const state = readState()
      const running = state !== null && pidAlive(state.pid) && await health(state.port)
      const desktop = desktopRunning()
      desktopMisses = desktop ? 0 : desktopMisses + 1

      if (!running && desktopMisses >= 5) {
        // 5 分钟：更新、重启这类正常退出只有几十秒，不能当成"挂了"。
        log('桌面端已消失 5 分钟，自动拉起应急实例')
        desktopMisses = 0
        await startServer({ browser: false })
        return
      }
      if (running) {
        // 只有"连续两轮都在"的连接才算真的有人在用；health() 的一次性探测不算。
        const current = establishedPairs(state.port)
        const persistent = [...current].filter((pair) => lastPairs.has(pair))
        lastPairs = current
        const busy = persistent.length > 0
        if (process.env.RESCUE_DEBUG === '1') {
          log(`tick running=${running} desktop=${desktop} busy=${busy} quiet=${quietTicks} 连接=${current.size}/${persistent.length}`)
        }
        if (desktop) {
          // 桌面端活着时应急实例只是备胎：连续两个周期没人连它就该收工，
          // 否则两个 DSH 同时开着会互相占用会话。
          quietTicks = busy ? 0 : quietTicks + 1
          if (quietTicks >= 2) {
            log('桌面端已回来，没人用应急实例，收工')
            quietTicks = 0
            stopServer()
          }
          return
        }
        quietTicks = 0
        const lastActive = Math.max(lastSessionWrite(), Date.parse(state.startedAt) || 0)
        const idle = Date.now() - lastActive
        if (idle > IDLE_MS && !busy) {
          log(`闲置 ${Math.round(idle / 60000)} 分钟，关闭应急实例`)
          stopServer()
        }
      }
    } catch (error) {
      log(`守护循环出错：${error?.message ?? error}`)
    }
  }
  await tick()
  setInterval(tick, WATCH_INTERVAL_MS)
  // 守护进程自己只占几 MB，靠窗口关闭或注销结束。
  process.on('SIGINT', () => { stopping = true; process.exit(0) })
}

function readReaper() {
  try { return JSON.parse(readFileSync(REAPER, 'utf8')) } catch { return {} }
}

function writeReaper(state) {
  try { writeFileSync(REAPER, `${JSON.stringify(state, null, 2)}\n`, 'utf8') } catch { /* 状态写不进去也不影响 */ }
}

/**
 * 一次性巡检，供 Windows 计划任务每分钟调用一次。
 * 不再依赖任何常驻进程：即使守护被关、被重启干掉，计划任务仍会把应急实例收掉。
 *  - 桌面端活着：应急实例连续 2 分钟没有任何浏览器连接 → 停掉（释放会话锁）。
 *  - 桌面端不在：按闲置 30 分钟规则收掉；桌面端连续消失 5 分钟 → 自动拉起应急实例。
 */
async function reapOnce() {
  const now = Date.now()
  const r = readReaper()
  r.lastRunAt = new Date(now).toISOString()
  const desktop = desktopRunning()

  let state = readState()
  let running = false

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
      if (desktop && !busy && now - lastActive > QUIET_MS) {
        log('桌面端在运行且应急版无人连接，自动关闭')
        stopServer()
        running = false
        state = null
      } else if (!desktop && !busy && now - Math.max(lastSessionWrite(), lastActive) > IDLE_MS) {
        log('桌面端未运行且应急版闲置超时，自动关闭')
        stopServer()
        running = false
        state = null
      }
    }
  } else if (state !== null) {
    clearState()
    state = null
  }

  // 状态文件缺失/过期但端口上确实有应急实例：认领它，下一轮就能正常管。
  if (!running && state === null) {
    const found = await findRunning()
    if (found !== null) {
      writeState(found)
      running = true
      state = found
    }
  }

  if (r.lastBusyAt === undefined) r.lastBusyAt = 0
  if (!desktop) {
    if (!r.absentSince) r.absentSince = now
    if (!running && now - r.absentSince >= AUTO_START_AFTER_MS) {
      try {
        log('桌面端已消失 5 分钟，自动拉起应急实例')
        await startServer({ browser: false })
        running = true
      } catch (error) {
        log(`自动拉起失败：${error?.message ?? error}`)
      }
      r.absentSince = now
    }
  } else {
    r.absentSince = null
  }
  writeReaper(r)
}

async function status() {
  const state = readState()
  const desktop = desktopRunning()
  // 进程还在但端口不应答，等于没在跑。
  const alive = state !== null && pidAlive(state.pid) && await health(state.port)
  const payload = {
    desktopRunning: desktop,
    rescueRunning: alive,
    // 实例没在跑时，state.json 里的端口和地址就是过期信息，不再报出去。
    port: alive ? state.port : null,
    url: alive ? state.url : null,
    startedAt: alive ? state.startedAt : null,
    lastSessionWrite: lastSessionWrite() ? new Date(lastSessionWrite()).toISOString() : null,
  }
  return payload
}

const mode = process.argv[2] ?? 'open'

try {
  if (mode === 'open') {
    // 桌面端还活着的时候同时开第二个 DSH，会让两边的会话互相锁死。
    if (desktopRunning()) {
      console.log('[rescue] WARNING: the desktop app is running right now.')
      console.log('[rescue] Two DSH instances lock each other\'s sessions.')
      console.log('[rescue] Opening the rescue copy anyway in 5 seconds (Ctrl+C to cancel) ...')
      await new Promise((resolve) => setTimeout(resolve, 5000))
    }
    console.log('[rescue] starting (up to 90s) ...')
    const started = await startServer({ browser: true })
    console.log(`[rescue] ready on port ${started.port}; browser opened`)
  } else if (mode === 'start') {
    const started = await startServer({ browser: false })
    console.log(`应急实例已启动（端口 ${started.port}）`)
  } else if (mode === 'stop') {
    const stopped = stopAll()
    console.log(stopped > 0 ? `已停止 ${stopped} 个实例` : '本来就没在跑')
  } else if (mode === 'status') {
    console.log(JSON.stringify(await status(), null, 2))
  } else if (mode === 'reap') {
    await reapOnce()
  } else if (mode === 'watch') {
    await watch()
  } else {
    console.error(`未知模式：${mode}`)
    process.exit(2)
  }
} catch (error) {
  log(`失败：${error?.message ?? error}`)
  console.error(error?.message ?? error)
  process.exitCode = 1
}
