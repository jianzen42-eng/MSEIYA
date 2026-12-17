/**
 * Host half of the rescue guard: exits the rescue web instance shortly after
 * the last browser tab closes (or after its heartbeat goes stale).
 *
 * - Reloading a tab sends bye then a fresh ping within the grace window, so a
 *   refresh does not kill the instance; closing the last tab does.
 * - If an agent turn is still running when the last tab closes, the guard waits
 *   for it to finish (up to maxTaskWaitMs) before starting the exit countdown.
 * - Routes declare `auth: 'anonymous'` for DSH 0.3+ compatibility; older DSH
 *   ignores the extra property.
 */
export const name = 'dsh-rescue-guard'
export const inject = ['webServer']

const DEFAULT_GRACE_MS = 15000
const STALE_MS = 10 * 60 * 1000
const MAX_TASK_WAIT_MS = 30 * 60 * 1000

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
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

/**
 * Pure guard state machine (exported for tests).
 * @param {object} options
 * @param {() => boolean} [options.hasActiveAgents]
 * @param {() => void} [options.exit]
 * @param {number} [options.graceMs]
 * @param {number} [options.maxTaskWaitMs]
 * @param {number} [options.staleMs]
 * @param {() => number} [options.now]
 * @param {(message: string) => void} [options.logger]
 */
export function createGuard(options = {}) {
  const hasActiveAgents = options.hasActiveAgents || (() => false)
  const exit = options.exit || (() => process.exit(0))
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS
  const maxTaskWaitMs = options.maxTaskWaitMs ?? MAX_TASK_WAIT_MS
  const staleMs = options.staleMs ?? STALE_MS
  const now = options.now || (() => Date.now())
  const logger = options.logger || (() => {})

  const clients = new Map()
  let sawClient = false
  let vanishedAt = 0
  let exiting = false
  let taskWaitStartedAt = 0

  const check = () => {
    if (exiting || !sawClient) return
    const t = now()
    for (const [id, seen] of clients) {
      if (t - seen > staleMs) clients.delete(id)
    }
    if (clients.size > 0) {
      vanishedAt = 0
      return
    }
    if (hasActiveAgents()) {
      if (taskWaitStartedAt === 0) {
        taskWaitStartedAt = t
        logger('有任务在运行，等它结束后再退出')
      }
      if (t - taskWaitStartedAt < maxTaskWaitMs) {
        vanishedAt = 0
        return
      }
      logger('等待任务超时，强制退出')
    } else if (taskWaitStartedAt !== 0) {
      taskWaitStartedAt = 0
      vanishedAt = 0
    }
    if (vanishedAt === 0) vanishedAt = t
    if (t - vanishedAt >= graceMs) {
      exiting = true
      exit()
    }
  }
  const ping = (id) => {
    if (typeof id !== 'string' || id === '' || id.length > 128) return
    clients.set(id, now())
    sawClient = true
    vanishedAt = 0
  }
  const bye = (id) => {
    if (typeof id === 'string' && id !== '') clients.delete(id)
    check()
  }
  const snapshot = () => ({
    clients: clients.size, sawClient, exited: exiting, waitingForTask: taskWaitStartedAt !== 0,
  })
  return { ping, bye, check, snapshot }
}

function logger(message) {
  try { console.error(`[rescue-guard] ${message}`) } catch { /* 忽略 */ }
}

export function apply(ctx) {
  const envGrace = Number(process.env.DSH_RESCUE_GUARD_GRACE_MS)
  const envMaxWait = Number(process.env.DSH_RESCUE_GUARD_MAX_TASK_WAIT_MS)
  const agentsOf = () => {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
      if (!agents || typeof agents.list !== 'function') return []
      return agents.list()
    } catch { return [] }
  }
  const guard = createGuard({
    graceMs: Number.isFinite(envGrace) && envGrace > 0 ? envGrace : DEFAULT_GRACE_MS,
    maxTaskWaitMs: Number.isFinite(envMaxWait) && envMaxWait > 0 ? envMaxWait : MAX_TASK_WAIT_MS,
    hasActiveAgents: () => agentsOf().some((agent) => agent && agent.status === 'running'),
    exit: () => process.exit(0),
    logger,
  })
  const timer = setInterval(guard.check, 1000)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => clearInterval(timer))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/rescue-guard/ping',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (!isLoopback(req.socket?.remoteAddress ?? '')) {
        res.statusCode = 403
        res.end()
        return
      }
      try {
        const url = new URL(String(req.url), 'http://localhost')
        guard.ping(url.searchParams.get('id') ?? '')
      } catch { /* 忽略格式不对的请求 */ }
      res.statusCode = 204
      res.end()
    },
  }), 'rescue-guard: ping')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/rescue-guard/bye',
    auth: 'anonymous',
    handler: async (req, res) => {
      if (!isLoopback(req.socket?.remoteAddress ?? '')) {
        res.statusCode = 403
        res.end()
        return
      }
      const id = await readBody(req).catch(() => '')
      res.statusCode = 204
      res.end()
      setImmediate(() => guard.bye(id))
    },
  }), 'rescue-guard: bye')
}
