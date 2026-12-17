import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../plugin/index.js'

process.env.DSH_RESCUE_HOME = mkdtempSync(join(tmpdir(), 'dsh-rescue-plugin-test-'))

function makeCtx({ authenticatedUrl = true } = {}) {
  const routes = []
  const listeners = new Map()
  const ctx = {
    effect(fn) { fn(); return () => {} },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
    tools: { register() {} },
    connection: authenticatedUrl ? { authenticatedUrl: (url) => `${url}?token=abc` } : {},
    webApp: { getAdvertisedUrl: () => 'http://127.0.0.1:55555/' },
  }
  return { ctx, routes, listeners }
}

function invoke(route, url) {
  const res = {
    statusCode: 0, headers: {}, body: undefined,
    setHeader(name, value) { this.headers[name] = value },
    end(body) { this.body = body },
  }
  return route.handler({ url, socket: { remoteAddress: '127.0.0.1' }, headers: {} }, res).then(() => res)
}

test('routes opt into anonymous auth for DSH 0.3 compatibility', async () => {
  const { ctx, routes } = makeCtx()
  await apply(ctx)
  const route = routes.find((r) => r.path === '/rescue/open')
  assert.ok(route)
  assert.equal(route.auth, 'anonymous')
  assert.equal(route.kind, 'exact')
})

test('0.2 path: authenticatedUrl is used for mode=self', async () => {
  const { ctx, routes } = makeCtx()
  await apply(ctx)
  const res = await invoke(routes.find((r) => r.path === '/rescue/open'), '/rescue/open?mode=self')
  assert.equal(res.statusCode, 302)
  assert.equal(res.headers.location, 'http://127.0.0.1:55555/?token=abc')
})

test('0.3 path: entry-url capture supplies the signed url when authenticatedUrl is gone', async () => {
  const { ctx, routes, listeners } = makeCtx({ authenticatedUrl: false })
  await apply(ctx)
  const capture = listeners.get('webserver/entry-url')?.[0]
  assert.equal(typeof capture, 'function')
  capture('http://127.0.0.1:55555/', [{ label: 'dsh web', url: 'http://127.0.0.1:55555/?token=new-style', open: true }])
  const res = await invoke(routes.find((r) => r.path === '/rescue/open'), '/rescue/open?mode=self')
  assert.equal(res.statusCode, 302)
  assert.equal(res.headers.location, 'http://127.0.0.1:55555/?token=new-style')
})

test('without either auth mechanism the route answers 503 instead of crashing', async () => {
  const { ctx, routes } = makeCtx({ authenticatedUrl: false })
  await apply(ctx)
  const res = await invoke(routes.find((r) => r.path === '/rescue/open'), '/rescue/open?mode=self')
  assert.equal(res.statusCode, 503)
  assert.match(res.body, /应急版/)
})

test.after(() => { try { rmSync(process.env.DSH_RESCUE_HOME, { recursive: true, force: true }) } catch { /* 忽略 */ } })
