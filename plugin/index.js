/** Desktop Host. Signed links never leave the Host in an HTTP response. */
import { localEntry, openBrowser } from './browser.mjs'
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
        env: { ...process.env, DSH_RESCUE_HOME: rescueRoot(), ELECTRON_RUN_AS_NODE: '1' },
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

export function signedEntry(ctx) {
  const base = ctx.webApp.getAdvertisedUrl()
  if (typeof ctx.connection?.authenticatedUrl === 'function') {
    return localEntry(ctx.connection.authenticatedUrl(base), base)
  }
  // DSH 0.3 collects into a new array on each request, even after a plugin reload.
  const entries = []
  ctx.emit?.(ctx.webServer, 'webserver/entry-url', base, entries)
  for (const entry of entries) {
    const target = localEntry(entry?.url, base)
    if (target) return target
  }
  return null
}

export function openRoute(ctx, launch = openBrowser, run = runScript) {
  return {
    kind: 'exact', path: '/rescue/open', auth: 'required',
    handler: async (req, res, peer) => {
      const end = (code, text) => { res.statusCode = code; res.end(text) }
      res.setHeader('cache-control', 'no-store')
      res.setHeader('referrer-policy', 'no-referrer')
      if (!isLoopbackAddress(req.socket?.remoteAddress)) return end(403)
      if (req.method !== 'POST') { res.setHeader('allow', 'POST'); return end(405) }
      // 0.2 ignores route.auth and requires explicit admission. Never trust a raw cookie.
      let admission
      try { admission = peer ? { peer } : ctx.connection.admit(req) }
      catch { return end(503) }
      if (admission?.rejection === 401) return end(401)
      if (admission?.peer?.principal?.kind !== 'owner' || admission.peer.signal?.aborted) return end(403)
      const url = new URL(req.url, 'http://localhost')
      const mode = url.searchParams.get('mode') ?? 'self'
      if (url.searchParams.get('launch') !== '1' || !['self', 'rescue'].includes(mode)) return end(400)
      try {
        if (mode === 'rescue') {
          const result = await run('launch')
          if (!result.ok) throw new Error('launch failed')
        } else {
          const target = signedEntry(ctx)
          if (!target) return end(503, '未获取本机认证入口，请使用桌面应急版。')
          await launch(target)
        }
        return end(204)
      } catch {
        pluginLog('系统打开失败，请检查默认浏览器或桌面应急版')
        return end(503, '打开失败，请检查默认浏览器或使用桌面应急版。')
      }
    },
  }
}

export async function apply(ctx) {
  ctx.effect(() => ctx.webServer.register(openRoute(ctx)), 'rescue: POST /rescue/open')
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
            `自带网页认证: ${typeof ctx.connection?.authenticatedUrl === 'function' ? 'authenticatedUrl' : (typeof ctx.emit === 'function' ? '按需请求 entry-url' : '不可用')}`,
          ].join('\n'),
        }
      }
      if (args.action === 'stop') {
        const run = await runScript('stop')
        if (!run.ok) return { text: `停止失败：${run.stderr || run.stdout || '没有输出'}` }
        return { text: run.stdout || '已停止应急版' }
      }
      if (!['open', 'start'].includes(args.action)) return { text: '未知操作' }
      const run = await runScript(args.action === 'open' ? 'launch' : 'start')
      if (!run.ok) return { text: '启动或打开失败，请查看本机 rescue.log 或使用桌面应急版。' }
      const state = readState()
      return { text: `${args.action === 'open' ? '已交给默认浏览器' : '已启动应急版'}（端口 ${state?.port ?? '未知'}）` }
    },
  }))
}
