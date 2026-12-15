// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Unit tests of the connection resilience helpers. Run with `npm run test:unit`
// (node:test with the built-in TypeScript type stripping, Node >= 22.18)

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  backoffBounds,
  backoffDelay,
  createPriorityBatcher,
  evaluateSocketHealth,
  DEFAULT_SOCKET_HEALTH_CONFIG,
  SOCKET_CONNECT_TIMEOUT_MS,
  SOCKET_DEAD_AFTER_MS,
  SOCKET_DEGRADED_AFTER_MS,
  SOCKET_DISCONNECTED_ALERT_AFTER_MS,
  SOCKET_FORCED_RECONNECT_BACKOFF,
  SOCKET_HEALTH_CHECK_INTERVAL_MS,
  SOCKET_MANUAL_RECONNECT_DELAY,
  SOCKET_PING_INTERVAL_MS,
  SOCKET_RECONNECTION_DELAY_MAX_MS,
  SOCKET_RECONNECTION_DELAY_MS,
  SOCKET_RANDOMIZATION_FACTOR,
  JANUS_LONG_POLL_TIMEOUT_MS,
  type SocketHealthInput,
} from '../src/lib/connection/resilience.ts'
import { UserExtensionIndex } from '../src/lib/connection/extensionIndex.ts'

const NOW = 1_000_000_000

const connectedInput = (overrides: Partial<SocketHealthInput> = {}): SocketHealthInput => ({
  now: NOW,
  connected: true,
  reconnecting: true,
  lastInboundAt: NOW,
  disconnectedAt: null,
  loginPendingSince: null,
  consecutivePingTimeouts: 0,
  hasActiveCallWithIce: false,
  forcedReconnectNotBefore: 0,
  ...overrides,
})

describe('socket health', () => {
  test('slow ping acks alone never alert nor disconnect', () => {
    // The old policy reconnected after 3 ping timeouts (~20 s). Here the
    // engine.io pings / events still arrive, only the acks are slow
    for (const timeouts of [1, 3, 10, 100]) {
      const decision = evaluateSocketHealth(
        connectedInput({ consecutivePingTimeouts: timeouts, lastInboundAt: NOW - 20_000 }),
      )
      assert.equal(decision.forceReconnect, false)
      assert.equal(decision.showAlert, false)
    }
    assert.equal(evaluateSocketHealth(connectedInput({ consecutivePingTimeouts: 3 })).state, 'slow')
  })

  test('a server stall shorter than the degraded threshold is invisible', () => {
    const decision = evaluateSocketHealth(
      connectedInput({
        lastInboundAt: NOW - (SOCKET_DEGRADED_AFTER_MS - 1),
        consecutivePingTimeouts: 3,
      }),
    )
    assert.equal(decision.showAlert, false)
    assert.equal(decision.forceReconnect, false)
  })

  test('sustained silence shows the alert without reconnecting', () => {
    const decision = evaluateSocketHealth(
      connectedInput({ lastInboundAt: NOW - SOCKET_DEGRADED_AFTER_MS }),
    )
    assert.deepEqual(decision, { state: 'degraded', showAlert: true, forceReconnect: false })
  })

  test('a pending login within its grace is not degraded', () => {
    const decision = evaluateSocketHealth(
      connectedInput({ lastInboundAt: NOW - 40_000, loginPendingSince: NOW - 10_000 }),
    )
    assert.equal(decision.showAlert, false)
    assert.equal(decision.forceReconnect, false)
  })

  test('a dead transport is reconnected', () => {
    const decision = evaluateSocketHealth(
      connectedInput({ lastInboundAt: NOW - SOCKET_DEAD_AFTER_MS }),
    )
    assert.deepEqual(decision, { state: 'dead', showAlert: true, forceReconnect: true })
  })

  test('a dead transport is not reconnected again within the backoff', () => {
    const decision = evaluateSocketHealth(
      connectedInput({
        lastInboundAt: NOW - 2 * SOCKET_DEAD_AFTER_MS,
        forcedReconnectNotBefore: NOW + 1,
      }),
    )
    assert.equal(decision.forceReconnect, false)
    assert.equal(decision.showAlert, true)
  })

  test('an established call with ICE up is never disturbed', () => {
    for (const silence of [SOCKET_DEGRADED_AFTER_MS, SOCKET_DEAD_AFTER_MS * 3]) {
      const decision = evaluateSocketHealth(
        connectedInput({ lastInboundAt: NOW - silence, hasActiveCallWithIce: true }),
      )
      assert.equal(decision.showAlert, false)
      assert.equal(decision.forceReconnect, false)
    }
    const down = evaluateSocketHealth(
      connectedInput({
        connected: false,
        disconnectedAt: NOW - 60_000,
        hasActiveCallWithIce: true,
      }),
    )
    assert.equal(down.showAlert, false)
  })

  test('disconnected: socket.io reconnects, alert only after a while', () => {
    const early = evaluateSocketHealth(
      connectedInput({
        connected: false,
        disconnectedAt: NOW - (SOCKET_DISCONNECTED_ALERT_AFTER_MS - 1),
      }),
    )
    assert.deepEqual(early, { state: 'down', showAlert: false, forceReconnect: false })
    const late = evaluateSocketHealth(
      connectedInput({
        connected: false,
        disconnectedAt: NOW - SOCKET_DISCONNECTED_ALERT_AFTER_MS,
      }),
    )
    assert.deepEqual(late, { state: 'down', showAlert: true, forceReconnect: false })
  })

  test('disconnected and not reconnecting (server-side disconnect) is left to its handlers', () => {
    const decision = evaluateSocketHealth(
      connectedInput({ connected: false, reconnecting: false, disconnectedAt: NOW - 600_000 }),
    )
    assert.deepEqual(decision, { state: 'down', showAlert: false, forceReconnect: false })
  })

  test('timeline: repeated 20 s stalls (old policy: reconnect) never alert nor reconnect, a 90 s blackout reconnects once', () => {
    // Watchdog ticks every SOCKET_HEALTH_CHECK_INTERVAL_MS. The server answers
    // every SOCKET_PING_INTERVAL_MS except during the stalls
    const stalls: Array<[number, number]> = [
      [60_000, 80_000],
      [200_000, 220_000],
      [300_000, 320_000],
      [400_000, 490_000], // blackout
    ]
    const silent = (t: number) => stalls.some(([from, to]) => t >= from && t < to)
    let lastInboundAt = 0
    let forcedReconnectNotBefore = 0
    let attempts = 0
    const reconnectsAt: number[] = []
    const alertsAt: number[] = []
    for (let t = 0; t <= 600_000; t += SOCKET_HEALTH_CHECK_INTERVAL_MS) {
      if (!silent(t) && t % SOCKET_PING_INTERVAL_MS === 0) lastInboundAt = t
      const decision = evaluateSocketHealth({
        now: t,
        connected: true,
        reconnecting: true,
        lastInboundAt,
        disconnectedAt: null,
        loginPendingSince: null,
        consecutivePingTimeouts: 0,
        hasActiveCallWithIce: false,
        forcedReconnectNotBefore,
      })
      if (decision.showAlert) alertsAt.push(t)
      if (decision.forceReconnect) {
        reconnectsAt.push(t)
        forcedReconnectNotBefore = t + backoffDelay(attempts++, SOCKET_FORCED_RECONNECT_BACKOFF)
      }
    }
    assert.equal(reconnectsAt.length, 1)
    assert.ok(reconnectsAt[0] >= 400_000 + SOCKET_DEAD_AFTER_MS - SOCKET_PING_INTERVAL_MS)
    assert.ok(
      alertsAt.every((t) => t >= 400_000),
      `unexpected alerts at ${alertsAt}`,
    )
  })

  test('default config uses the exported constants', () => {
    assert.equal(DEFAULT_SOCKET_HEALTH_CONFIG.degradedAfterMs, SOCKET_DEGRADED_AFTER_MS)
    assert.equal(DEFAULT_SOCKET_HEALTH_CONFIG.deadAfterMs, SOCKET_DEAD_AFTER_MS)
    // The dead threshold must exceed 2 engine.io ping intervals (25 s): the
    // server pings every 25 s, and a single late ping is not a dead transport
    assert.ok(SOCKET_DEAD_AFTER_MS > 2 * 25_000)
    assert.ok(SOCKET_DEGRADED_AFTER_MS < SOCKET_DEAD_AFTER_MS)
  })
})

describe('backoff with jitter', () => {
  const sequence = (values: number[]) => {
    let i = 0
    return () => values[i++ % values.length]
  }

  test('delays stay within the jitter bounds and the cap', () => {
    const randoms = Array.from({ length: 200 }, (_, i) => (i + 0.5) / 200)
    for (const options of [SOCKET_MANUAL_RECONNECT_DELAY, SOCKET_FORCED_RECONNECT_BACKOFF]) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const bounds = backoffBounds(attempt, options)
        const random = sequence(randoms)
        for (let i = 0; i < randoms.length; i++) {
          const delay = backoffDelay(attempt, options, random)
          assert.ok(delay >= bounds.min && delay <= bounds.max, `attempt ${attempt}: ${delay}`)
          assert.ok(delay <= options.max)
        }
      }
    }
  })

  test('first socket.io reconnect is spread over 1-3 s', () => {
    assert.deepEqual(backoffBounds(0, SOCKET_MANUAL_RECONNECT_DELAY), { min: 1000, max: 3000 })
    assert.equal(SOCKET_MANUAL_RECONNECT_DELAY.min, SOCKET_RECONNECTION_DELAY_MS)
    assert.equal(SOCKET_MANUAL_RECONNECT_DELAY.max, SOCKET_RECONNECTION_DELAY_MAX_MS)
    assert.equal(SOCKET_MANUAL_RECONNECT_DELAY.jitter, SOCKET_RANDOMIZATION_FACTOR)
  })

  test('the connect timeout is shorter than the default and longer than a server stall', () => {
    // socket.io waits the connect timeout (default 20 s) before retrying a
    // connection closed before the handshake, e.g. by a restarting server
    const socketIoDefaultTimeout = 20_000
    // Longest nethcti-server event loop stall measured under load
    const longestMeasuredStall = 11_000
    assert.ok(SOCKET_CONNECT_TIMEOUT_MS < socketIoDefaultTimeout)
    // A handshake delayed by a stall still completes, it is not retried
    assert.ok(SOCKET_CONNECT_TIMEOUT_MS > longestMeasuredStall)
  })

  test('a server restart reconnects before the disconnected alert', () => {
    // During a nethcti-server restart socket.io waits the first reconnection
    // delay, the first attempt is closed before the handshake and fails after
    // the connect timeout, then the second attempt, after the second delay,
    // finds the server listening again (it takes about 14 s)
    const firstDelay = backoffBounds(0, SOCKET_MANUAL_RECONNECT_DELAY).max
    const secondDelay = backoffBounds(1, SOCKET_MANUAL_RECONNECT_DELAY).max
    // Handshake of the second attempt: measured 0.1-0.2 s with real browsers.
    // The alert is cleared on connect, before the login answer
    const handshakeMargin = 500
    assert.ok(
      SOCKET_CONNECT_TIMEOUT_MS + SOCKET_RECONNECTION_DELAY_MS < SOCKET_DISCONNECTED_ALERT_AFTER_MS,
    )
    assert.ok(
      firstDelay + SOCKET_CONNECT_TIMEOUT_MS + secondDelay + handshakeMargin <
        SOCKET_DISCONNECTED_ALERT_AFTER_MS,
    )
    // A known disconnection is not signalled later than a silent connection
    assert.ok(SOCKET_DISCONNECTED_ALERT_AFTER_MS < SOCKET_DEGRADED_AFTER_MS)
  })

  test('500 clients do not reconnect in the same second', () => {
    const delays = Array.from({ length: 500 }, () => backoffDelay(0, SOCKET_MANUAL_RECONNECT_DELAY))
    const perSecond = new Map<number, number>()
    delays.forEach((d) =>
      perSecond.set(Math.floor(d / 1000), (perSecond.get(Math.floor(d / 1000)) || 0) + 1),
    )
    // Spread over at least 2 different seconds, none with all the clients
    assert.ok(perSecond.size >= 2)
    perSecond.forEach((count) => assert.ok(count < 500))
    assert.ok(new Set(delays).size > 100, 'delays must be randomized')
  })

  test('exponential growth up to the cap', () => {
    const noJitter = { ...SOCKET_FORCED_RECONNECT_BACKOFF, jitter: 0 }
    assert.equal(backoffDelay(0, noJitter), 30_000)
    assert.equal(backoffDelay(1, noJitter), 60_000)
    assert.equal(backoffDelay(2, noJitter), 120_000)
    assert.equal(backoffDelay(10, noJitter), SOCKET_FORCED_RECONNECT_BACKOFF.max)
  })
})

describe('janus long-poll timing', () => {
  test('a lost long-poll is retried before the 60 s session timeout', () => {
    const serverKeepalive = 30_000
    const sessionTimeout = 60_000
    assert.ok(JANUS_LONG_POLL_TIMEOUT_MS > serverKeepalive)
    // Last request at T0, the retry leaves at T0 + timeout
    assert.ok(JANUS_LONG_POLL_TIMEOUT_MS < sessionTimeout - 15_000)
  })
})

interface FakeExten {
  exten: string
  username: string
  status: string
  conversations?: Record<string, unknown>
}

const fakeTimers = () => {
  const timers = new Map<number, () => void>()
  let next = 1
  return {
    setTimer: (cb: () => void) => {
      const id = next++
      timers.set(id, cb)
      return id
    },
    clearTimer: (id: number) => {
      timers.delete(id)
    },
    runAll: () => {
      const pending = Array.from(timers.entries())
      timers.clear()
      pending.forEach(([, cb]) => cb())
    },
    count: () => timers.size,
  }
}

const makeBatcher = (currentUser: string) => {
  const timers = fakeTimers()
  const processed: FakeExten[][] = []
  const batcher = createPriorityBatcher<FakeExten>({
    isImmediate: (e) => e.username === currentUser,
    keyOf: (e) => e.exten,
    process: (items) => processed.push(items),
    delayMs: 150,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  return { batcher, processed, timers }
}

describe('event batching', () => {
  test('current user events are processed at once and in order', () => {
    const { batcher, processed, timers } = makeBatcher('me')
    const events = ['ringing', 'busy', 'online'].map((status) => ({
      exten: '201',
      username: 'me',
      status,
    }))
    events.forEach((e) => batcher.push(e))
    assert.deepEqual(
      processed,
      events.map((e) => [e]),
    )
    assert.equal(timers.count(), 0)
  })

  test('bursts of other users collapse to the last value per extension', () => {
    const { batcher, processed, timers } = makeBatcher('me')
    for (let i = 0; i < 1000; i++) {
      batcher.push({ exten: `${300 + (i % 10)}`, username: `u${i % 10}`, status: `s${i}` })
    }
    assert.equal(processed.length, 0)
    assert.equal(timers.count(), 1, 'one timer per batch, not reset by every event')
    timers.runAll()
    assert.equal(processed.length, 1)
    assert.equal(processed[0].length, 10)
    processed[0].forEach((e, i) => {
      assert.equal(e.exten, `${300 + i}`)
      assert.equal(e.status, `s${990 + i}`)
    })
    assert.equal(batcher.pendingSize(), 0)
  })

  test('a current user event flushes the older pending events first', () => {
    const { batcher, processed, timers } = makeBatcher('me')
    const other = { exten: '301', username: 'other', status: 'busy' }
    const mine = { exten: '201', username: 'me', status: 'ringing' }
    batcher.push(other)
    batcher.push(mine)
    assert.deepEqual(processed, [[other], [mine]])
    assert.equal(timers.count(), 0)
  })

  test('events are passed through untouched, so the payloads keep their shape', () => {
    const { batcher, processed, timers } = makeBatcher('me')
    const event: FakeExten = {
      exten: '301',
      username: 'other',
      status: 'busy',
      conversations: { 'SIP/301-1>SIP/302-2': { id: 'x' } },
    }
    const snapshot = JSON.parse(JSON.stringify(event))
    batcher.push(event)
    timers.runAll()
    assert.equal(processed[0][0], event)
    assert.deepEqual(processed[0][0], snapshot)
  })

  test('cancel drops the pending events', () => {
    const { batcher, processed, timers } = makeBatcher('me')
    batcher.push({ exten: '301', username: 'other', status: 'busy' })
    batcher.cancel()
    timers.runAll()
    assert.equal(processed.length, 0)
  })
})

describe('user extension index', () => {
  const naiveDeviceMap = (extensions: Record<string, FakeExten>) => {
    // The map the extenUpdate handler used to rebuild for every event
    const deviceMap: Record<string, string[]> = {}
    for (const key in extensions) {
      const user = extensions[key].username
      if (!deviceMap[user]) deviceMap[user] = []
      deviceMap[user].push(extensions[key].exten)
    }
    return deviceMap
  }

  test('incremental updates match a full rebuild', () => {
    const index = new UserExtensionIndex()
    let extensions: Record<string, FakeExten> = {}
    for (let i = 0; i < 1100; i++) {
      extensions[`${1000 + i}`] = {
        exten: `${1000 + i}`,
        username: `user${i % 400}`,
        status: 'online',
      }
    }
    index.rebuild(extensions)
    let seed = 7
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    for (let round = 0; round < 200; round++) {
      const updates: FakeExten[] = []
      for (let j = 0; j < 5; j++) {
        const n = Math.floor(rand() * 1200) // some new extensions too
        updates.push({
          exten: `${1000 + n}`,
          username: `user${Math.floor(rand() * 420)}`,
          status: 'busy',
        })
      }
      const before = extensions
      extensions = { ...extensions }
      updates.forEach((u) => (extensions[u.exten] = u))
      index.applyUpdates(before, extensions, updates)
    }
    const expected = naiveDeviceMap(extensions)
    for (const user of Object.keys(expected)) {
      assert.deepEqual([...index.get(user)].sort(), [...expected[user]].sort(), user)
    }
    assert.deepEqual(index.get('nobody'), [])
  })

  test('rebuilds when the extensions map was replaced elsewhere', () => {
    const index = new UserExtensionIndex()
    const first = { '201': { exten: '201', username: 'a', status: 'online' } }
    index.rebuild(first)
    // Full reload (e.g. at login) not seen by the index
    const reloaded = { '202': { exten: '202', username: 'a', status: 'online' } }
    const update = { exten: '203', username: 'b', status: 'online' }
    const after = { ...reloaded, '203': update }
    index.applyUpdates(reloaded, after, [update])
    assert.deepEqual(index.get('a'), ['202'])
    assert.deepEqual(index.get('b'), ['203'])
  })

  test('starts from a null extensions map', () => {
    const index = new UserExtensionIndex()
    const update = { exten: '201', username: 'a', status: 'online' }
    index.applyUpdates(null, { '201': update }, [update])
    assert.deepEqual(index.get('a'), ['201'])
  })
})
