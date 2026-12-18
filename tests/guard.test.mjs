import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, createGuard } from '../guard-plugin/index.js'

function fakeClock(start = 10000) {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

test('guard does nothing before any browser client connected', () => {
  const clock = fakeClock()
  let exited = false
  const guard = createGuard({ graceMs: 1000, exit: () => { exited = true }, now: clock.now })
  clock.advance(60000)
  guard.check()
  assert.equal(exited, false)
})

test('last tab bye exits after grace; refresh (bye then fresh ping) does not', () => {
  const clock = fakeClock()
  let exited = false
  const guard = createGuard({ graceMs: 1000, exit: () => { exited = true }, now: clock.now })
  guard.ping('tab-a')
  guard.bye('tab-a')
  clock.advance(500)
  guard.check()
  assert.equal(exited, false)
  guard.ping('new-page')
  clock.advance(5000)
  guard.check()
  assert.equal(exited, false)
  guard.bye('new-page')
  clock.advance(999)
  guard.check()
  assert.equal(exited, false)
  clock.advance(1)
  guard.check()
  assert.equal(exited, true)
})

test('multiple tabs: closing one keeps guard alive until the last closes', () => {
  const clock = fakeClock()
  let exited = false
  const guard = createGuard({ graceMs: 1000, exit: () => { exited = true }, now: clock.now })
  guard.ping('a')
  guard.ping('b')
  guard.bye('a')
  clock.advance(5000)
  guard.check()
  assert.equal(exited, false)
  guard.bye('b')
  clock.advance(1000)
  guard.check()
  assert.equal(exited, true)
})

test('running agent task delays exit until it finishes', () => {
  const clock = fakeClock()
  let exited = false
  let active = true
  const guard = createGuard({
    graceMs: 1000, maxTaskWaitMs: 60000, now: clock.now,
    hasActiveAgents: () => active, exit: () => { exited = true },
  })
  guard.ping('a')
  guard.bye('a')
  clock.advance(30000)
  guard.check()
  assert.equal(exited, false)
  assert.equal(guard.snapshot().waitingForTask, true)
  active = false
  guard.check()
  clock.advance(1000)
  guard.check()
  assert.equal(exited, true)
})

test('long-running task is capped by maxTaskWaitMs', () => {
  const clock = fakeClock()
  let exited = false
  const guard = createGuard({
    graceMs: 1000, maxTaskWaitMs: 5000, now: clock.now,
    hasActiveAgents: () => true, exit: () => { exited = true },
  })
  guard.ping('a')
  guard.bye('a')
  clock.advance(4000)
  guard.check()
  assert.equal(exited, false)
  clock.advance(6000)
  guard.check()
  clock.advance(1000)
  guard.check()
  assert.equal(exited, true)
})

test('stale heartbeat is removed and triggers exit', () => {
  const clock = fakeClock()
  let exited = false
  const guard = createGuard({ graceMs: 1000, staleMs: 5000, now: clock.now, exit: () => { exited = true } })
  guard.ping('crashed-tab')
  clock.advance(6001)
  guard.check()
  assert.equal(exited, false)
  clock.advance(1000)
  guard.check()
  assert.equal(exited, true)
})

test('reconnecting resets the task deadline, even when a clock starts at zero', () => {
  const clock = fakeClock(0)
  const g = createGuard({ graceMs: 50, maxTaskWaitMs: 500, now: clock.now, hasActiveAgents: () => true, exit: () => {} })
  g.ping('a'); g.bye('a')
  clock.advance(490)
  g.ping('b')
  assert.equal(g.snapshot().waitingForTask, false)
  g.bye('b')
  clock.advance(100); g.check()
  clock.advance(100); g.check()
  assert.equal(g.snapshot().exited, false)
  clock.advance(300); g.check()
  clock.advance(50); g.check()
  assert.equal(g.snapshot().exited, true)
})

test('a Reaper request cannot bypass active agents, connected clients or unknown registry state', () => {
  const clock = fakeClock()
  let active = null
  const g = createGuard({ now: clock.now, hasActiveAgents: () => active, exit: () => {} })
  g.requestReap()
  clock.advance(3600000); g.check()
  assert.equal(g.snapshot().exited, false)
  active = true
  g.requestReap()
  clock.advance(180000); g.requestReap()
  assert.equal(g.snapshot().waitingForTask, true)
  assert.equal(g.snapshot().exited, false)
  active = false
  g.check(); clock.advance(14999); g.check()
  g.ping('b'); clock.advance(20000); g.requestReap()
  assert.equal(g.snapshot().exited, false)
  g.bye('b'); clock.advance(15000); g.check()
  assert.equal(g.snapshot().exited, true)
})

test('reconnect invalidates an outstanding whenIdle confirmation', async () => {
  const clock = fakeClock()
  const gate = Promise.withResolvers()
  let exits = 0
  const g = createGuard({ now: clock.now, graceMs: 5, exit: () => exits++, confirmIdle: () => gate.promise })
  g.ping('a'); g.bye('a'); clock.advance(10); g.check()
  g.ping('b'); g.bye('b')
  gate.resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(exits, 0)
  clock.advance(5); g.check()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(exits, 1)
})

test('heartbeat and goodbye both require an authenticated local owner POST', async () => {
  const routes = []
  const dispose = []
  apply({
    connection: { admit: () => ({ rejection: 401 }) },
    webServer: { register(route) { routes.push(route); return () => {} } },
    effect(fn) { dispose.push(fn()) },
  })
  try {
    assert.equal(routes.length, 2)
    for (const route of routes) {
      assert.equal(route.auth, 'required')
      const req = { method: 'POST', url: route.path + '?id=page', socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from('page') } }
      const res = { end() {} }
      await route.handler(req, res)
      assert.equal(res.statusCode, 403)
      await route.handler(req, res, { principal: { kind: 'owner' } })
      assert.equal(res.statusCode, 204)
      await route.handler({ ...req, method: 'GET' }, res, { principal: { kind: 'owner' } })
      assert.equal(res.statusCode, 403)
    }
  } finally { for (const fn of dispose) fn() }
})
