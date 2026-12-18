import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, openRoute, signedEntry } from '../plugin/index.js'
import { localEntry, openBrowser } from '../plugin/browser.mjs'

const root = process.env.DSH_RESCUE_HOME = mkdtempSync(join(tmpdir(), 'dsh-rescue-plugin-test-'))
test.after(() => rmSync(root, { recursive: true, force: true }))
const owner = { principal: { kind: 'owner' } }
const base = 'http://127.0.0.1:55555/'
function makeCtx() {
  const routes = []
  const ctx = {
    effect(fn) { fn() },
    webServer: { register(route) { routes.push(route); return () => {} } },
    tools: { register() {} },
    connection: { admit: () => ({ peer: owner }), authenticatedUrl: url => url + '?token=abc' },
    webApp: { getAdvertisedUrl: () => base },
  }
  return { ctx, routes }
}

async function invoke(route, { url = '/rescue/open?mode=self&launch=1', method = 'POST', address = '127.0.0.1', peer } = {}) {
  const res = {
    headers: {}, setHeader(name, value) { this.headers[name] = value },
    end(body) { this.body = body },
  }
  await route.handler({ url, method, headers: {}, socket: { remoteAddress: address } }, res, peer)
  assert.equal(res.headers.location, undefined)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.doesNotMatch(JSON.stringify(res), /token=|login-secret/)
  return res
}

test('Host registers a protected exact endpoint and never sends a GET redirect', async () => {
  const { ctx, routes } = makeCtx()
  await apply(ctx)
  const route = routes.find(r => r.path === '/rescue/open')
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'exact')
  assert.equal((await invoke(route, { method: 'GET' })).statusCode, 405)
})

test('0.2 requires a live owner, 0.3 rejects non-owners, neither launches before admission', async () => {
  const { ctx } = makeCtx()
  let count = 0
  const route = openRoute(ctx, () => count++, () => count++)
  ctx.connection.admit = () => ({ rejection: 401 })
  assert.equal((await invoke(route)).statusCode, 401)
  assert.equal((await invoke(route, { url: '/rescue/open?mode=rescue&launch=1' })).statusCode, 401)
  assert.equal((await invoke(route, { peer: { principal: { kind: 'guest' } } })).statusCode, 403)
  assert.equal((await invoke(route, { peer: owner, address: '10.0.0.1' })).statusCode, 403)
  assert.equal((await invoke(route, { peer: { ...owner, signal: { aborted: true } } })).statusCode, 403)
  delete ctx.connection.admit
  assert.equal((await invoke(route)).statusCode, 503)
  assert.equal(count, 0)
})

test('0.2 signs once and launches locally without disclosing the URL', async () => {
  const { ctx } = makeCtx()
  const targets = []
  const route = openRoute(ctx, url => targets.push(url))
  assert.equal((await invoke(route, { url: '/rescue/open' })).statusCode, 400)
  assert.equal((await invoke(route)).statusCode, 204)
  assert.deepEqual(targets, [base + '?token=abc'])
})

test('0.3 requests fresh signed entries after late registration and rotation', async () => {
  const { ctx } = makeCtx()
  ctx.connection = {}
  const targets = []
  const route = openRoute(ctx, url => targets.push(url))
  assert.equal((await invoke(route, { peer: owner })).statusCode, 503)
  let token = 'first'
  ctx.emit = (scope, event, origin, entries) => {
    assert.equal(scope, ctx.webServer)
    assert.equal(event, 'webserver/entry-url')
    assert.equal(origin, base)
    entries.push({ url: 'http://127.0.0.1:6789/?token=invalid' }, { url: origin + '?token=' + token })
  }
  assert.equal((await invoke(route, { peer: owner })).statusCode, 204)
  token = 'second'
  assert.equal((await invoke(route, { peer: owner })).statusCode, 204)
  assert.deepEqual(targets, [base + '?token=first', base + '?token=second'])
})

test('entry URLs must have a single token on the advertised local origin and path', () => {
  for (const input of ['file:///foo', 'http://example.org/?token=x', base + '?token=x&token=y',
    base + '?token=x&extra=1', base + '?token=', base + 'other?token=x', base + '?token=x#y']) {
    assert.equal(localEntry(input, base), null)
  }
  const { ctx } = makeCtx()
  ctx.connection.authenticatedUrl = () => 'https://example.org/?token=x'
  assert.equal(signedEntry(ctx), null)
})

test('system launch failures never claim success or log untrusted secrets', async () => {
  const { ctx } = makeCtx()
  const route = openRoute(ctx, async () => { throw new Error('login-secret') })
  const res = await invoke(route, { url: '/rescue/open?launch=1&secret=login-secret' })
  assert.equal(res.statusCode, 503)
  assert.doesNotMatch(readFileSync(join(root, 'logs', 'plugin.log'), 'utf8'), /login-secret|token=/)
  const fake = (_cmd, args) => {
    assert.doesNotMatch(args.join(' '), /login-secret/)
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', 1))
    return child
  }
  await assert.rejects(openBrowser(base + '?token=login-secret', fake))
})
