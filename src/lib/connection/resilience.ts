// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Connection resilience: timings and pure decision helpers used by the
 * websocket (Socket.tsx), the automatic reload monitor (App.tsx) and the
 * Janus HTTP session (WebRTC.tsx).
 *
 * Why this exists: under load the CTI server (one Node process) can stall for
 * several seconds. The widget used to treat 3 slow app-level ping acks (~20 s)
 * as a dead connection, tore the socket down, and the automatic reload then
 * reconnected it a second time: thousands of reconnects per day, in pairs,
 * which added more login load to the already slow server. A slow server is not
 * a dead transport: here a reconnect is forced only when nothing at all has
 * been received for a long time, or when socket.io itself reports the
 * disconnection (and then socket.io reconnects with backoff and jitter).
 *
 * This module has no imports on purpose: it is unit tested with node:test
 * (see tests/), without a bundler.
 */

// ---------------------------------------------------------------------------
// Socket timings
// ---------------------------------------------------------------------------

/** App-level ping sent after login: only measures latency, never tears down a connection */
export const SOCKET_PING_INTERVAL_MS = 10 * 1000
/** A ping ack slower than this is logged as slow, nothing else */
export const SOCKET_PING_ACK_TIMEOUT_MS = 10 * 1000
/** How often the health watchdog evaluates the connection */
export const SOCKET_HEALTH_CHECK_INTERVAL_MS = 5 * 1000
/**
 * Connected but nothing received (no event, no ack, no engine.io ping) for this
 * long: show the socket_down alert, without reconnecting. A healthy server
 * answers the ping every 10 s and sends an engine.io ping every 25 s.
 */
export const SOCKET_DEGRADED_AFTER_MS = 30 * 1000
/**
 * Connected but nothing received for this long: the transport is considered
 * dead and a reconnect is forced. Beyond 2 engine.io ping intervals (25 s).
 * This is the only detector of a dead transport, not a fallback: nethcti-server
 * announces pingTimeout = 10000000 ms in the engine.io handshake, so the
 * engine.io client heartbeat (pingInterval + pingTimeout) never closes a
 * transport that has gone silent.
 */
export const SOCKET_DEAD_AFTER_MS = 75 * 1000
/**
 * Disconnected (socket.io reconnecting) for this long: show the socket_down alert.
 *
 * Long enough to cover one failed connection attempt plus the next retry, so a
 * normal nethcti-server restart or update does not show the alert; a real
 * outage still shows it. During a restart socket.io waits the first
 * reconnection delay (up to 3 s with jitter), the first attempt is closed
 * before the handshake and fails only after SOCKET_CONNECT_TIMEOUT_MS (15 s),
 * then it waits the second delay (up to 6 s) and the server, listening again
 * after about 14 s, accepts the second attempt in a fraction of a second: up
 * to about 24 s in total.
 */
export const SOCKET_DISCONNECTED_ALERT_AFTER_MS = 25 * 1000
/** A connected socket waiting for the login answer is not considered degraded within this window */
export const SOCKET_LOGIN_PENDING_GRACE_MS = 30 * 1000

/**
 * socket.io built-in reconnection: delay = min(max, 2 s * 2^attempt) with
 * +/-50% jitter, so hundreds of clients disconnected by the same server hiccup
 * do not come back in the same second.
 */
export const SOCKET_RECONNECTION_DELAY_MS = 2 * 1000
export const SOCKET_RECONNECTION_DELAY_MAX_MS = 20 * 1000
export const SOCKET_RANDOMIZATION_FACTOR = 0.5
/**
 * Time allowed to open a connection (websocket + engine.io handshake).
 *
 * Shorter than the socket.io 20 s default: when the server accepts the
 * websocket and closes it before the handshake, as during a nethcti-server
 * restart, socket.io waits this long before the next attempt, so the clients
 * come back sooner.
 *
 * Longer than the stalls measured on a loaded server (usually 2-5 s, single
 * episodes up to 11 s): a handshake that is only slow still completes, instead
 * of failing on timeout and starting a loop of retries, each one costing the
 * busy server a new websocket and handshake.
 */
export const SOCKET_CONNECT_TIMEOUT_MS = 15 * 1000

/** Backoff of the reconnects forced by the widget itself (dead transport, reload requests) */
export const SOCKET_FORCED_RECONNECT_BACKOFF: BackoffOptions = {
  min: 30 * 1000,
  max: 5 * 60 * 1000,
  factor: 2,
  jitter: 0.5,
}

/** Jittered delay before a forced reconnect opens the new connection */
export const SOCKET_MANUAL_RECONNECT_DELAY: BackoffOptions = {
  min: SOCKET_RECONNECTION_DELAY_MS,
  max: SOCKET_RECONNECTION_DELAY_MAX_MS,
  factor: 2,
  jitter: SOCKET_RANDOMIZATION_FACTOR,
}

// ---------------------------------------------------------------------------
// Event batching
// ---------------------------------------------------------------------------

/**
 * Socket events about OTHER users (extension, presence, queue member updates)
 * are coalesced and applied at most this late: with ~1100 extensions every
 * event used to update the store (re-rendering its subscribers) and rebuild a
 * map of all extensions. Events of the current user are never delayed.
 */
export const SOCKET_EVENT_BATCH_DELAY_MS = 150

// ---------------------------------------------------------------------------
// Janus HTTP long-poll
// ---------------------------------------------------------------------------

/**
 * Client timeout of a single Janus HTTP long-poll.
 *
 * The Janus server holds a long-poll up to 30 s and then answers with a
 * keepalive; every long-poll request it receives refreshes the session, which
 * it destroys after 60 s (session_timeout) without requests. The janus.js
 * default timeout is 60 s, equal to the session timeout: when one long-poll
 * answer is lost or handled late, the next poll leaves at T0 + 60 s, when the
 * session is already gone ("Couldn't find any session"), and a full
 * re-registration follows.
 *
 * With 40 s: a normal poll returns at T0 + 30 s (keepalive), 10 s of margin
 * for a slow answer; a lost one times out at T0 + 40 s and janus.js re-polls at
 * once (up to 3 consecutive failures), so the server sees a request again
 * 20 s before the 60 s session timeout. Each re-poll refreshes the session
 * again, so a second lost poll still keeps it alive.
 */
export const JANUS_LONG_POLL_TIMEOUT_MS = 40 * 1000

// ---------------------------------------------------------------------------
// Backoff with jitter
// ---------------------------------------------------------------------------

export interface BackoffOptions {
  min: number
  max: number
  factor: number
  /** Randomization factor, 0..1 */
  jitter: number
}

/**
 * Delay of the attempt number `attempt` (0 based), same formula as the
 * socket.io-client backoff: base = min * factor^attempt, randomly moved by up
 * to +/- jitter * base, capped to max.
 */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions,
  random: () => number = Math.random,
): number {
  const base = options.min * Math.pow(options.factor, Math.max(0, attempt))
  let delay = base
  if (options.jitter > 0) {
    const rand = random()
    const deviation = Math.floor(rand * options.jitter * base)
    delay = Math.floor(rand * 10) % 2 === 0 ? base - deviation : base + deviation
  }
  return Math.max(0, Math.min(delay, options.max))
}

/** Inclusive bounds of backoffDelay for an attempt */
export function backoffBounds(
  attempt: number,
  options: BackoffOptions,
): { min: number; max: number } {
  const base = options.min * Math.pow(options.factor, Math.max(0, attempt))
  return {
    min: Math.min(Math.floor(base * (1 - options.jitter)), options.max),
    max: Math.min(Math.ceil(base * (1 + options.jitter)), options.max),
  }
}

// ---------------------------------------------------------------------------
// Socket health
// ---------------------------------------------------------------------------

export interface SocketHealthConfig {
  degradedAfterMs: number
  deadAfterMs: number
  disconnectedAlertAfterMs: number
  loginPendingGraceMs: number
  slowPingThreshold: number
}

export const DEFAULT_SOCKET_HEALTH_CONFIG: SocketHealthConfig = {
  degradedAfterMs: SOCKET_DEGRADED_AFTER_MS,
  deadAfterMs: SOCKET_DEAD_AFTER_MS,
  disconnectedAlertAfterMs: SOCKET_DISCONNECTED_ALERT_AFTER_MS,
  loginPendingGraceMs: SOCKET_LOGIN_PENDING_GRACE_MS,
  slowPingThreshold: 3,
}

export interface SocketHealthInput {
  now: number
  /** socket.connected */
  connected: boolean
  /** socket.io is reconnecting by itself (socket.active), or a widget reconnect is scheduled */
  reconnecting: boolean
  /** Last frame of any kind received on the current connection (event, ack, engine.io ping) */
  lastInboundAt: number
  /** When the last established connection was lost, null if never lost or connected */
  disconnectedAt: number | null
  /** Login emitted and not answered yet */
  loginPendingSince: number | null
  /** Consecutive app-level ping acks slower than the timeout: informative only */
  consecutivePingTimeouts: number
  /** Established call whose media (ICE) is still up: never alert or reconnect */
  hasActiveCallWithIce: boolean
  /** A forced reconnect is not allowed before this time (backoff of the previous one) */
  forcedReconnectNotBefore: number
}

export type SocketHealthState = 'healthy' | 'slow' | 'degraded' | 'dead' | 'down'

export interface SocketHealthDecision {
  state: SocketHealthState
  /** The socket_down alert must be shown */
  showAlert: boolean
  /** The widget must force a reconnect now */
  forceReconnect: boolean
}

/**
 * Socket health state machine.
 *
 * Connected (silence = time since the last inbound frame):
 * - silence < degradedAfterMs: healthy, or slow when ping acks time out
 *   (informative only: slow acks alone never alert nor reconnect)
 * - degradedAfterMs <= silence < deadAfterMs: degraded, alert (not while the
 *   login is pending within its grace), no reconnect
 * - silence >= deadAfterMs: dead, alert and forced reconnect (once the backoff
 *   of the previous forced reconnect has elapsed)
 * Disconnected: socket.io reconnects by itself with backoff; alert after
 * disconnectedAlertAfterMs while it is reconnecting. A socket that socket.io
 * does not reconnect (server-side disconnect) is left to the existing handlers.
 * An established call with ICE up suppresses both alert and forced reconnect.
 */
export function evaluateSocketHealth(
  input: SocketHealthInput,
  config: SocketHealthConfig = DEFAULT_SOCKET_HEALTH_CONFIG,
): SocketHealthDecision {
  const { now } = input

  if (!input.connected) {
    const downFor = input.disconnectedAt === null ? 0 : now - input.disconnectedAt
    const showAlert =
      input.disconnectedAt !== null &&
      input.reconnecting &&
      !input.hasActiveCallWithIce &&
      downFor >= config.disconnectedAlertAfterMs
    return { state: 'down', showAlert, forceReconnect: false }
  }

  const silence = now - input.lastInboundAt

  if (silence >= config.deadAfterMs) {
    if (input.hasActiveCallWithIce) {
      return { state: 'dead', showAlert: false, forceReconnect: false }
    }
    return {
      state: 'dead',
      showAlert: true,
      forceReconnect: now >= input.forcedReconnectNotBefore,
    }
  }

  if (silence >= config.degradedAfterMs) {
    const loginPending =
      input.loginPendingSince !== null && now - input.loginPendingSince < config.loginPendingGraceMs
    return {
      state: 'degraded',
      showAlert: !input.hasActiveCallWithIce && !loginPending,
      forceReconnect: false,
    }
  }

  return {
    state: input.consecutivePingTimeouts >= config.slowPingThreshold ? 'slow' : 'healthy',
    showAlert: false,
    forceReconnect: false,
  }
}

// ---------------------------------------------------------------------------
// Event batching
// ---------------------------------------------------------------------------

export interface PriorityBatcherOptions<T> {
  /** Events processed at once and in order (e.g. the ones of the current user) */
  isImmediate: (item: T) => boolean
  /** Coalescing key of a deferred event: the last value per key wins */
  keyOf: (item: T) => string
  /** Processes a list of events: one immediate event, or a coalesced batch */
  process: (items: T[]) => void
  delayMs: number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (timer: any) => void
}

export interface PriorityBatcher<T> {
  push: (item: T) => void
  /** Processes the pending deferred events now */
  flush: () => void
  /** Drops the pending deferred events */
  cancel: () => void
  pendingSize: () => number
}

/**
 * Routes events to immediate processing or to a coalescing buffer.
 *
 * Deferred events are kept per key (last value wins, first-insertion order) and
 * processed in one batch at most delayMs after the first one of the batch.
 * Before an immediate event is processed the pending batch is flushed, so an
 * immediate event is never processed before older deferred events.
 */
export function createPriorityBatcher<T>(options: PriorityBatcherOptions<T>): PriorityBatcher<T> {
  const setTimer = options.setTimer || ((cb: () => void, ms: number) => setTimeout(cb, ms))
  const clearTimer = options.clearTimer || ((timer: any) => clearTimeout(timer))
  let pending = new Map<string, T>()
  let timer: unknown = null

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
  }

  const flush = () => {
    stopTimer()
    if (pending.size === 0) return
    const items: T[] = []
    pending.forEach((item) => items.push(item))
    pending = new Map<string, T>()
    options.process(items)
  }

  return {
    push: (item: T) => {
      if (options.isImmediate(item)) {
        flush()
        options.process([item])
        return
      }
      pending.set(options.keyOf(item), item)
      if (timer === null) {
        timer = setTimer(flush, options.delayMs)
      }
    },
    flush,
    cancel: () => {
      stopTimer()
      pending = new Map<string, T>()
    },
    pendingSize: () => pending.size,
  }
}
