import test from 'node:test'
import assert from 'node:assert/strict'
import { createGuard } from '../guard-plugin/index.js'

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

test('last tab bye exits after grace; refresh (bye then same-id ping) does not', () => {
  const clock = fakeClock()
  let exited = false
  const guard = createGuard({ graceMs: 1000, exit: () => { exited = true }, now: clock.now })
  guard.ping('tab-a')
  guard.bye('tab-a')
  clock.advance(500)
  guard.check()
  assert.equal(exited, false)
  // reload of the same tab reuses the id from sessionStorage
  guard.ping('tab-a')
  clock.advance(5000)
  guard.check()
  assert.equal(exited, false)
  guard.bye('tab-a')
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
