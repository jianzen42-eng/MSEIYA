/**
 * Host half of the rescue bundle.
 *
 * Two things live here:
 * - a loopback-only route `GET /rescue/open` that redirects the browser to either
 *   this app's own Web UI (carrying the process token) or the standalone rescue
 *   instance, so the sidebar button needs no IPC;
 * - a `rescue_web` tool so an agent can inspect, start, stop, and open the
 *   rescue instance by itself. The tool is registered only when the tools package
 *   resolves from the installation; the route never depends on it.
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'

export const name = 'dsh-rescue-local'
export const inject = ['webServer', 'tools', 'connection', 'webApp']

/** Root of the standalone rescue installation (DSH_RESCUE_HOME overrides the default). */
function rescueRoot() {
  return process.env.DSH_RESCUE_HOME ?? join(process.env.LOCALAPPDATA ?? '', 'DshRescue')
}

function scriptPath() {
  return join(rescueRoot(), 'bin', 'rescue.mjs')
}

function statePath() {
  return join(rescueRoot(), 'state.json')
}

/** 插件自己的日志，排查"点了没反应"时看这里。 */
function pluginLog(message) {
  try {
    const logs = join(rescueRoot(), 'logs')
    mkdirSync(logs, { recursive: true })
    appendFileSync(join(logs, 'plugin.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8')
  } catch { /* 日志失败不影响主流程 */ }
}

/** The standalone rescue copy only works while a real Node runtime exists. */
function nodeExecutable() {
  const candidates = [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  // Fall back to the running Electron binary in Node mode.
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

/** Run `rescue.mjs <mode>` and return its captured output. */
function runScript(mode) {
  const result = spawnSync(nodeExecutable(), [scriptPath(), mode], {
    encoding: 'utf8',
    timeout: 150000,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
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
  const run = runScript('start')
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
  async function openTarget(mode) {
    if (mode === 'rescue') {
      const state = await ensureRescue()
      return state?.url ?? null
    }
    const advertised = ctx.webApp.getAdvertisedUrl()
    return ctx.connection.authenticatedUrl(advertised)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/rescue/open',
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
        res.end('应急版没能启动。请双击桌面上的「DSH 应急版」，或查看 %LOCALAPPDATA%\\DshRescue\\logs\\rescue.log')
        return
      }
      if (launch) {
        // 由主机进程去开系统浏览器：不经过渲染进程的弹窗策略。
        try {
          openWithSystemBrowser(target)
          pluginLog(`已交给系统浏览器：${target.slice(0, 80)}`)
          res.statusCode = 204
          res.end()
        } catch (error) {
          pluginLog(`打开浏览器失败：${error?.message ?? error}`)
          res.statusCode = 500
          res.end()
        }
        return
      }
      pluginLog(`302 -> ${target.slice(0, 80)}`)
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
          ].join('\n'),
        }
      }
      const mode = args.action === 'open' ? 'open' : args.action === 'stop' ? 'stop' : 'start'
      const run = runScript(mode)
      if (!run.ok) {
        return { text: `执行 ${mode} 失败：${run.stderr || run.stdout || '没有输出'}` }
      }
      const state = readState()
      if (args.action === 'open' && state?.url) openWithSystemBrowser(state.url)
      return { text: `已执行 ${mode}。${state?.port ? `应急实例端口 ${state.port}` : ''}`.trim() }
    },
  }))
}
