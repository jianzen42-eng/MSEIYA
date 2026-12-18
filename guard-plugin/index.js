/** Only the in-process guard can decide an automatic exit. */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'

export const name = 'dsh-rescue-guard'
export const inject = ['webServer', 'connection']

const DEFAULT_GRACE_MS = 15000
const STALE_MS = 10 * 60 * 1000
const MAX_TASK_WAIT_MS = 30 * 60 * 1000

function isOwner(ctx, req, peer) {
  if (req.method !== 'POST' || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return false
  try {
    // 0.3 passes an admitted Peer, 0.2 ignores route.auth.
    const admitted = peer ?? ctx.connection.admit(req)?.peer
    return admitted?.principal?.kind === 'owner' && !admitted.signal?.aborted
  } catch { return false }
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 4096) return ''
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

export function createGuard(options = {}) {
  const hasActiveAgents = options.hasActiveAgents || (() => false)
  const exit = options.exit || (() => process.exit(0))
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const maxTaskWaitMs = options.maxTaskWaitMs ?? MAX_TASK_WAIT_MS
  const staleMs = options.staleMs ?? STALE_MS
  const now = options.now || Date.now
  const logger = options.logger || (() => {})
  const clients = new Map()
  let sawClient = false
  let reapRequested = false
  let vanishedAt = null
  let exiting = false
  let taskWaitStartedAt = null
  let checkingIdle = false
  let generation = 0
  const reset = () => {
    vanishedAt = taskWaitStartedAt = null
    generation++
  }
  function finish() {
    if (exiting) return
    exiting = true
    exit()
  }
  function check() {
    if (exiting || !(sawClient || reapRequested)) return
    const t = now()
    for (const [id, seen] of clients) if (t - seen > staleMs) clients.delete(id)
    if (clients.size) return
    let active
    try { active = hasActiveAgents() } catch { active = null }
    if (typeof active !== 'boolean') {
      // A missing, reloading or incompatible registry cannot prove quiescence.
      reset()
      return
    }
    if (active) {
      if (taskWaitStartedAt === null) {
        taskWaitStartedAt = t
        logger('有任务在运行，等它结束后再退出')
      }
      if (t - taskWaitStartedAt < maxTaskWaitMs) {
        vanishedAt = null
        return
      }
    } else if (taskWaitStartedAt !== null) {
      reset()
    }
    vanishedAt ??= t
    if (t - vanishedAt < graceMs) return
    if (active) {
      logger('达到已配置的任务等待上限和宽限期，退出')
      return finish()
    }
    if (!options.confirmIdle) return finish()
    if (checkingIdle) return
    checkingIdle = true
    const ticket = generation
    // DSH maintenance work can be idle to .status while .whenIdle() is pending.
    Promise.resolve().then(options.confirmIdle).then((idle) => {
      if (idle && ticket === generation && !clients.size && hasActiveAgents() === false) finish()
    }).catch(() => logger('无法确认任务空闲，保留进程')).finally(() => { checkingIdle = false })
  }
  function ping(id) {
    if (typeof id !== 'string' || !id || id.length > 128) return
    clients.set(id, now())
    sawClient = true
    reapRequested = false
    reset()
  }
  function bye(id) {
    if (clients.delete(id)) check()
  }
  function requestReap() {
    // After any real tab visits, the heartbeat state machine owns the deadline.
    if (!sawClient) reapRequested = true
    check()
  }
  const snapshot = () => ({
    clients: clients.size, sawClient, exited: exiting, waitingForTask: taskWaitStartedAt !== null,
  })
  return { ping, bye, check, requestReap, snapshot }
}

/** A per-launch file is the only input from Reaper. It cannot authorize an exit. */
export function consumeReapRequest(file, pid = process.pid, now = Date.now()) {
  if (!file) return false
  let value
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
    rmSync(file, { force: true })
  } catch { return false }
  return value?.pid === pid && Number.isFinite(value.at) && value.at <= now && now - value.at < 30000
}

function logger(message) {
  try { console.error(`[rescue-guard] ${message}`) } catch { /* 忽略 */ }
}

export function apply(ctx) {
  const envGrace = Number(process.env.DSH_RESCUE_GUARD_GRACE_MS)
  const envMaxWait = Number(process.env.DSH_RESCUE_GUARD_MAX_TASK_WAIT_MS)
  const agentsOf = () => {
    const registry = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    const list = registry?.list()
    if (!Array.isArray(list) || list.some(a => !['idle', 'running'].includes(a?.status))) {
      throw new Error('agent registry unavailable')
    }
    return list
  }
  const requestFile = process.env.DSH_RESCUE_REAP_FILE
  let disposed = false
  const guard = createGuard({
    graceMs: Number.isFinite(envGrace) && envGrace > 0 ? envGrace : DEFAULT_GRACE_MS,
    maxTaskWaitMs: Number.isFinite(envMaxWait) && envMaxWait > 0 ? envMaxWait : MAX_TASK_WAIT_MS,
    hasActiveAgents: () => agentsOf().some(a => a.status === 'running'),
    confirmIdle: async () => {
      const before = new Set(agentsOf())
      await Promise.all([...before].map(a => a.whenIdle()))
      return !disposed && agentsOf().every(a => before.has(a) && a.status === 'idle')
    },
    exit: () => {
      if (disposed) return
      if (requestFile?.endsWith('.log.reap')) {
        try {
          const file = requestFile.slice(0, -5) + '.closed'
          writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 })
        } catch { logger('无法写入自动退出标记') }
      }
      process.exit(0)
    },
    logger,
  })
  const timer = setInterval(() => {
    if (consumeReapRequest(requestFile)) guard.requestReap()
    else guard.check()
  }, 1000)
  timer.unref?.()
  ctx.effect(() => () => { disposed = true; clearInterval(timer) })

  for (const action of ['ping', 'bye']) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: '/rescue-guard/' + action, auth: 'required',
      handler: async (req, res, peer) => {
        if (!isOwner(ctx, req, peer)) { res.statusCode = 403; res.end(); return }
        const id = action === 'ping'
          ? new URL(req.url, 'http://localhost').searchParams.get('id')
          : await readBody(req).catch(() => '')
        if (!id || id.length > 128) { res.statusCode = 400; res.end(); return }
        guard[action](id)
        res.statusCode = 204
        res.end()
      },
    }), 'rescue-guard: ' + action)
  }
}
