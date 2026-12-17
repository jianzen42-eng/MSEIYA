/**
 * Host half of the rescue bundle.
 *
 * - a loopback-only route `GET /rescue/open` that redirects the browser to either
 *   this app's own Web UI (with a login token) or the standalone rescue instance;
 * - a `rescue_web` tool so an agent can inspect, start, stop, and open the rescue instance.
 *
 * Compatibility: DSH 0.2.x exposes `connection.authenticatedUrl()`; DSH 0.3.x removed it
 * and publishes the signed entry URL through the `webserver/entry-url` event. Both paths
 * are supported; on 0.3.x routes must opt into `auth: 'anonymous'` (ignored by 0.2.x).
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-rescue-local'
export const inject = ['webServer', 'tools', 'connection', 'webApp']

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Root of the standalone rescue installation: env → pointer file → default. */
function rescueRoot() {
  if (process.env.DSH_RESCUE_HOME) return process.env.DSH_RESCUE_HOME
  try {
    const pointed = readFileSync(join(dshHome(), 'rescue-home'), 'utf8').trim()
    if (pointed) return pointed
  } catch { /* 没有 pointer 文件 */ }
  return join(process.env.LOCALAPPDATA ?? '', 'DshRescue')
}

function scriptPath() {
  return join(rescueRoot(), 'bin', 'rescue.mjs')
}

function statePath() {
  return join(rescueRoot(), 'state.json')
}

function redactText(message) {
  return String(message)
    .replace(/([?&]token=)[^&\s"'<>]+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>')
}

/** 插件自己的日志，排查"点了没反应"时看这里。 */
function pluginLog(message) {
  try {
    const logs = join(rescueRoot(), 'logs')
    mkdirSync(logs, { recursive: true })
    appendFileSync(join(logs, 'plugin.log'), `[${new Date().toISOString()}] ${redactText(message)}\n`, 'utf8')
  } catch { /* 日志失败不影响主流程 */ }
}

/** The standalone rescue copy only works while a real Node runtime exists. */
function nodeExecutable() {
  if (process.env.DSH_RESCUE_NODE && existsSync(process.env.DSH_RESCUE_NODE)) return process.env.DSH_RESCUE_NODE
  const candidates = [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return process.execPath
}

function readState() {
  try { return JSON.parse(readFileSync(statePath(), 'utf8')) } catch { return null }
}

function readVersion(packageJsonPath) {
  try { return JSON.parse(readFileSync(packageJsonPath, 'utf8')).version ?? null } catch { return null }
}

function appVersion() {
  const install = process.env.DSH_INSTALL_DIR
  return install ? readVersion(join(install, 'package.json')) : null
}

function rescueVersion() {
  return readVersion(join(rescueRoot(), 'cli', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
}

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

/**
 * Run `rescue.mjs <mode>` asynchronously (never blocks the Host event loop).
 * Timeout kills the child and returns a failure result.
 */
function runScript(mode) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    let child = null
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(result)
    }
    try {
      child = spawn(nodeExecutable(), [scriptPath(), mode], {
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
    } catch (error) {
      finish({ ok: false, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退出 */ }
      finish({ ok: false, stdout: stdout.trim(), stderr: `${stderr.trim()}\n(timeout)`.trim() })
    }, 180000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => finish({ ok: false, stdout: stdout.trim(), stderr: String(error?.message ?? error) }))
    child.on('close', (code) => finish({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() }))
  })
}

function openWithSystemBrowser(url) {
  const child = spawn('cmd', ['/c', 'start', '""', url], {
    detached: true, stdio: 'ignore', windowsHide: true,
  })
  child.unref()
}

async function ensureRescue() {
  const current = readState()
  if (current?.port && await health(current.port)) return current
  const run = await runScript('start')
  if (!run.ok) return null
  const next = readState()
  if (next?.port && await health(next.port)) return next
  return null
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Keep the route up even when the tools package cannot be imported. */
async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    return typeof mod.defineTool === 'function' ? mod.defineTool : null
  } catch {
    return null
  }
}

export async function apply(ctx) {
  // DSH 0.3.x: capture the signed entry URL published by WebApp (via the token provider).
  let selfEntryUrl = null
  const captureEntry = (baseUrl, entries) => {
    try {
      if (!Array.isArray(entries)) return
      for (const entry of entries) {
        if (entry && typeof entry.url === 'string' && (entry.open === true || /dsh web/i.test(String(entry.label ?? '')))) {
          selfEntryUrl = entry.url
          return
        }
      }
    } catch { /* 忽略格式异常 */ }
  }
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return () => {}
    try {
      const dispose = ctx.on('webserver/entry-url', captureEntry)
      return typeof dispose === 'function' ? dispose : () => {}
    } catch {
      return () => {}
    }
  }, 'rescue: capture signed entry url')

  async function openTarget(mode) {
    if (mode === 'rescue') {
      const state = await ensureRescue()
      return state?.url ?? null
    }
    // 0.2.x
    if (typeof ctx.connection?.authenticatedUrl === 'function' && typeof ctx.webApp?.getAdvertisedUrl === 'function') {
      try { return ctx.connection.authenticatedUrl(ctx.webApp.getAdvertisedUrl()) } catch (error) {
        pluginLog(`authenticatedUrl failed: ${error?.message ?? error}`)
      }
    }
    // 0.3.x
    if (selfEntryUrl) return selfEntryUrl
    pluginLog('self web url unavailable: neither connection.authenticatedUrl() nor webserver/entry-url entry is available')
    return null
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/rescue/open',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (!isLoopbackAddress(req.socket?.remoteAddress ?? '')) {
        res.statusCode = 403
        res.end()
        return
      }
      let mode = 'self'
      let launch = false
      try {
        const url = new URL(String(req.url), 'http://localhost')
        if (url.searchParams.get('mode') === 'rescue') mode = 'rescue'
        launch = url.searchParams.get('launch') === '1'
      } catch { /* 默认 self */ }
      pluginLog(`GET ${req.url} mode=${mode} launch=${launch}`)
      let target = null
      try {
        target = await openTarget(mode)
      } catch { /* 落到下面的 503 */ }
      if (!target) {
        pluginLog('没有拿到目标地址')
        res.statusCode = 503
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end('没能拿到可打开的地址。当前 DSH 版本的网页认证接口可能已变化；请使用桌面「DSH 应急版」，或查看 %LOCALAPPDATA%\\DshRescue\\logs\\rescue.log')
        return
      }
      if (launch) {
        try {
          openWithSystemBrowser(target)
          pluginLog(`已交给系统浏览器：${redactText(target)}`)
          res.statusCode = 204
          res.end()
        } catch (error) {
          pluginLog(`打开浏览器失败：${error?.message ?? error}`)
          res.statusCode = 500
          res.end()
        }
        return
      }
      pluginLog(`302 -> ${redactText(target)}`)
      res.statusCode = 302
      res.setHeader('location', target)
      res.setHeader('cache-control', 'no-store')
      res.end()
    },
  }), 'rescue: GET /rescue/open')

  const defineTool = await loadDefineTool()
  if (defineTool === null) return

  ctx.tools.register(defineTool({
    name: 'rescue_web',
    description:
      'Inspect or control the standalone rescue copy of DeepSeek Harness (its own install and `rescue` web profile '
      + 'under %LOCALAPPDATA%\\DshRescue). Use it when the desktop app itself is misbehaving: the rescue copy keeps '
      + 'the same sessions, workspaces and credentials and is reachable in a browser.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'open', 'start', 'stop'],
        description: 'status reports versions and ports without changing anything; open starts the instance if needed '
          + 'and opens it in the default browser; start only launches it; stop shuts it down.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      if (args.action === 'status') {
        const state = readState()
        const running = state?.port ? await health(state.port) : false
        return {
          text: [
            `应用版本: ${appVersion() ?? '未知'}`,
            `应急副本版本: ${rescueVersion() ?? '未安装'}`,
            `应急实例: ${running ? `运行中，端口 ${state.port}` : '未运行'}`,
            `应急目录: ${rescueRoot()}`,
            `自带网页认证: ${typeof ctx.connection?.authenticatedUrl === 'function' ? 'authenticatedUrl' : (selfEntryUrl ? 'entry-url' : '不可用')}`,
          ].join('\n'),
        }
      }
      if (args.action === 'stop') {
        const run = await runScript('stop')
        if (!run.ok) return { text: `停止失败：${run.stderr || run.stdout || '没有输出'}` }
        return { text: run.stdout || '已停止应急版' }
      }
      // start / open 都只启动一次；open 再由插件统一打开一次浏览器（避免"双开"）。
      const run = await runScript('start')
      if (!run.ok) return { text: `执行 ${args.action} 失败：${run.stderr || run.stdout || '没有输出'}` }
      const state = readState()
      if (args.action === 'open') {
        if (!state?.url) return { text: '应急版已启动，但没有拿到打开地址。' }
        openWithSystemBrowser(state.url)
        return { text: `已打开应急版（端口 ${state.port}）` }
      }
      return { text: `已启动应急版（端口 ${state?.port ?? '未知'}）` }
    },
  }))
}
