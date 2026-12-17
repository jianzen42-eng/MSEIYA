/**
 * Host half of the rescue guard: exits the rescue web instance shortly after
 * the last browser tab closes (or after its heartbeat goes stale).
 *
 * The browser half pings every few seconds and sends a beacon on pagehide.
 * Reloading a tab sends bye then a fresh ping within the 5 second grace window,
 * so a refresh does not kill the instance; closing the last tab does.
 */
export const name = 'dsh-rescue-guard'
export const inject = ['webServer']

const GRACE_MS = 5000
const STALE_MS = 10 * 60 * 1000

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

export function apply(ctx) {
  const clients = new Map()
  let sawClient = false
  let vanishedAt = 0
  let exiting = false

  const check = () => {
    if (exiting || !sawClient) return
    const now = Date.now()
    for (const [id, seen] of clients) {
      if (now - seen > STALE_MS) clients.delete(id)
    }
    if (clients.size > 0) {
      vanishedAt = 0
      return
    }
    if (vanishedAt === 0) vanishedAt = now
    if (now - vanishedAt >= GRACE_MS) {
      exiting = true
      setTimeout(() => process.exit(0), 50)
    }
  }
  const timer = setInterval(check, 1000)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => clearInterval(timer))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/rescue-guard/ping',
    handler: async (req, res) => {
      if (!isLoopback(req.socket?.remoteAddress ?? '')) {
        res.statusCode = 403
        res.end()
        return
      }
      try {
        const url = new URL(String(req.url), 'http://localhost')
        const id = url.searchParams.get('id') ?? ''
        if (id !== '' && id.length <= 128) {
          clients.set(id, Date.now())
          sawClient = true
          vanishedAt = 0
        }
      } catch { /* 忽略格式不对的请求 */ }
      res.statusCode = 204
      res.end()
    },
  }), 'rescue-guard: ping')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/rescue-guard/bye',
    handler: async (req, res) => {
      if (!isLoopback(req.socket?.remoteAddress ?? '')) {
        res.statusCode = 403
        res.end()
        return
      }
      const id = await readBody(req).catch(() => '')
      if (id !== '') clients.delete(id)
      res.statusCode = 204
      res.end()
      setImmediate(check)
    },
  }), 'rescue-guard: bye')
}
