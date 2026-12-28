// Copyright (C) 2024 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { type ReactNode, FC, useEffect, useRef } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { Dispatch, RootState } from '../store'
import { io } from 'socket.io-client'
import { getDisplayName, isNumberOnlyName } from '../lib/phone/conversation'
import { getCounterpartDeviceExten, getCounterpartDeviceType } from '../lib/phone/counterpartDevice'
import { searchPhonebook } from '../services/phonebook'
import { getCurrentUserInfo } from '../services/user'
import { loadVideoSources } from '../utils/streaming/loadVideoSources'
import busyRingtone from '../static/busy_ringtone'
import {
  dispatchMainPresence,
  dispatchConversations,
  dispatchQueueUpdate,
  dispatchQueueMemberUpdate,
  dispatchCurrentUserQueueCallWaiting,
  dispatchCurrentUserQueueCallConnected,
  dispatchAlreadyLogin,
  dispatchServerReload,
  dispatchParkingUpdate,
  dispatchExtensions,
  dispatchUrlCall,
  dispatchDefaultDeviceUpdate,
  dispatchVideoCallStarted,
  dispatchNotification,
} from '../events'
import { store } from '../store'
import { dispatchSummaryReady, eventDispatch, useEventListener } from '../utils'
import type {
  ConversationTypes,
  ExtensionTypes,
  QueuesUpdateTypes,
  QueueUpdateMemberTypes,
  MainPresenceTypes,
  CurrentUserQueueCallEventTypes,
} from '../types'
import { getTimestampInSeconds } from '../utils/genericFunctions/timestamp'
import { userTotallyFree } from '../lib/user/extensions'
import { isEmpty } from '../utils/genericFunctions/isEmpty'
import { isPhysical } from '../lib/user/default_device'
import { ScreenSharingMessage, VideoCallMessage } from './VideoView'
import { checkMediaPermissions } from '../lib/devices/devices'
import { isFromStreaming } from '../utils/streaming/isFromStreaming'
import { findVideoSourceForConversation, isRtspVideoSource } from '../utils/streaming/videoSource'
import { subscribe } from '../services/user'
import { isFromTrunk } from '../lib/user/extensions'
import { getCurrentCallQueueContext } from '../lib/phone/queue'
import { releaseStreamingSource } from '../lib/phone/call'
import {
  SOCKET_PING_INTERVAL_MS,
  SOCKET_PING_ACK_TIMEOUT_MS,
  SOCKET_HEALTH_CHECK_INTERVAL_MS,
  SOCKET_DEGRADED_AFTER_MS,
  SOCKET_LOGIN_PENDING_GRACE_MS,
  SOCKET_RECONNECTION_DELAY_MS,
  SOCKET_RECONNECTION_DELAY_MAX_MS,
  SOCKET_RANDOMIZATION_FACTOR,
  SOCKET_CONNECT_TIMEOUT_MS,
  SOCKET_FORCED_RECONNECT_BACKOFF,
  SOCKET_MANUAL_RECONNECT_DELAY,
  SOCKET_EVENT_BATCH_DELAY_MS,
  backoffDelay,
  createPriorityBatcher,
  evaluateSocketHealth,
  type PriorityBatcher,
} from '../lib/connection/resilience'
import { UserExtensionIndex } from '../lib/connection/extensionIndex'

interface SocketProps {
  children: ReactNode
  hostName: string
  username: string
  authToken: string
  reload: boolean
  reloadedCallback: () => void
  uaType: string
}

interface SummaryConversationCacheEntry {
  conversation: ConversationTypes
  cachedAt: number
}

const SUMMARY_CONVERSATION_CACHE_TTL_MS = 10 * 60 * 1000
const MIN_SUFFIX_MATCH_DIGITS = 6

export const Socket: FC<SocketProps> = ({
  hostName,
  username,
  authToken,
  reload,
  reloadedCallback,
  children,
  uaType,
}) => {
  const dispatch = useDispatch<Dispatch>()
  // API mode decided by the RestAPI probe of the current session
  const { apiMode } = useSelector((state: RootState) => state.fetchDefaults)
  // App-level ping interval, started after the login
  const connectionCheckInterval = useRef<any>()
  // Health watchdog interval, runs for the whole life of the socket
  const healthCheckInterval = useRef<any>()
  const socket = useRef<any>()
  const isUpdatingUserInfo = useRef(false)
  // Ping acks slower than SOCKET_PING_ACK_TIMEOUT_MS in a row: informative only
  const consecutivePingTimeouts = useRef(0)
  // Last frame of any kind received from the server (event, ack, engine.io ping)
  const lastInboundAt = useRef<number>(Date.now())
  // When the last established connection was lost, null while connected
  const disconnectedAt = useRef<number | null>(null)
  // Whether the current connection completed the login
  const isAuthenticated = useRef(false)
  // Reconnects forced by the widget: backoff so they never run in a loop
  const forcedReconnectAttempts = useRef(0)
  const forcedReconnectNotBefore = useRef(0)
  // Pending (jittered) connect of a reconnect forced by the widget
  const manualReconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Whether this component opened the socket_down alert/popup
  const socketDownAlertShown = useRef(false)
  // username -> extensions, maintained incrementally on extenUpdate
  const extensionIndex = useRef(new UserExtensionIndex())
  // Coalescing buffers of the events about other users
  const extenUpdateBatcher = useRef<PriorityBatcher<ExtensionTypes> | null>(null)
  const presenceBatcher = useRef<PriorityBatcher<MainPresenceTypes> | null>(null)
  const queueMemberBatcher = useRef<PriorityBatcher<QueueUpdateMemberTypes> | null>(null)
  const currentUserQueueCallPhase = useRef<{
    conversationId: string
    phase: 'waiting' | 'connected'
  } | null>(null)
  const summaryConversationCache = useRef<Map<string, SummaryConversationCacheEntry>>(new Map())
  // Caller names resolved via a fallback phonebook lookup (by digits-only
  // number), used when the server could not resolve the name itself (e.g.
  // group-shared phonebook contacts). Persisted across socket events so the
  // resolved name survives the ringing -> connected transitions.
  const resolvedContactNamesRef = useRef<Map<string, string>>(new Map())
  // Conversation ids for which a fallback lookup has already been issued, to
  // avoid firing the same request on every socket event.
  const contactLookupConversationsRef = useRef<Set<string>>(new Set())
  // Timestamp of the last login emitted and not yet answered by authe_ok.
  // The server can take several seconds to answer the login: a connected
  // socket that is still authenticating within SOCKET_LOGIN_PENDING_GRACE_MS
  // is not torn down
  const loginPendingSince = useRef<number | null>(null)
  // Whether the socket got disconnected after its last successful login
  const disconnectedSinceAuth = useRef(false)
  // Identifiers of the transcription the user currently has open. Incoming
  // realtime chunks are matched against these to avoid mixing transcripts from
  // a different concurrent call into the open view.
  const activeTranscriptionIdsRef = useRef<{ linkedid: string | null; uniqueid: string | null }>({
    linkedid: null,
    uniqueid: null,
  })

  // Event listener for starting transcription
  useEventListener('phone-island-start-transcription', (data: any) => {
    if (socket.current) {
      // Fall back to the other identifier so both fields are always populated
      // (the backend keys the stream on linkedid || uniqueid).
      const linkedid = data?.linkedid || data?.linkedId || data?.uniqueid || data?.uniqueId || null
      const uniqueid = data?.uniqueid || data?.uniqueId || linkedid
      if (!linkedid && !uniqueid) {
        return
      }
      activeTranscriptionIdsRef.current = { linkedid, uniqueid }
      socket.current.emit('start_transcription', {
        linkedid,
        uniqueid,
      })
    }
  })

  // Event listener for stopping transcription
  useEventListener('phone-island-stop-transcription', (data: any) => {
    if (socket.current) {
      // Fall back to the other identifier so both fields are always populated
      // (matches the start_transcription payload above).
      const linkedid = data?.linkedid || data?.linkedId || data?.uniqueid || data?.uniqueId || null
      const uniqueid = data?.uniqueid || data?.uniqueId || linkedid
      if (!linkedid && !uniqueid) {
        return
      }
      activeTranscriptionIdsRef.current = { linkedid: null, uniqueid: null }
      socket.current.emit('stop_transcription', {
        linkedid,
        uniqueid,
      })
    }
  })

  useEventListener(
    'phone-island-current-user-queue-call-waiting',
    (data: CurrentUserQueueCallEventTypes) => {
      dispatch.currentCall.updateCurrentCall({
        throughQueue: true,
        queueId: data?.queueId || '',
        queueName: data?.queueName || '',
        queueNumber: data?.queueNumber || '',
        queuePosition: data?.queuePosition || '',
        queueWaitingTime: data?.queueWaitingTime || 0,
      })
    },
  )

  useEventListener(
    'phone-island-current-user-queue-call-connected',
    (data: CurrentUserQueueCallEventTypes) => {
      dispatch.currentCall.updateCurrentCall({
        throughQueue: true,
        queueId: data?.queueId || '',
        queueName: data?.queueName || '',
        queueNumber: data?.queueNumber || '',
        queuePosition: data?.queuePosition || '',
        queueWaitingTime: data?.queueWaitingTime || 0,
      })
    },
  )

  const checkDefaultDeviceConversationActive = (conv: any) => {
    dispatch.currentCall.updateCurrentCall({
      conversationId: conv.id,
      accepted: true,
      incoming: conv.direction === 'in' ? false : undefined,
    })
    eventDispatch('phone-island-call-answered', {})

    // Stop the local audio element ringing
    store.dispatch.player.stopAudioPlayer()
    store.dispatch.player.setAudioPlayerLoop(false)
  }

  // Established call whose media is still flowing: the socket health must never
  // disturb it (no alert, no forced reconnect), ICE recovers on its own
  const hasActiveCallWithIce = () => {
    const { sipcall }: { sipcall: any } = store.getState().webrtc
    const { accepted, outgoing } = store.getState().currentCall
    const iceState = sipcall?.webrtcStuff?.pc?.iceConnectionState
    return !!((accepted || outgoing) && (iceState === 'connected' || iceState === 'completed'))
  }

  // Show the socket_down alert (async to avoid React error #300 with framer-motion).
  // Only the alert: the socket recovery is driven by the health watchdog and
  // socket.io, not by the automatic reload of App
  const showSocketDownAlert = () => {
    setTimeout(() => {
      if (socketDownAlertShown.current && store.getState().alerts.data.socket_down?.active) return
      socketDownAlertShown.current = true
      dispatch.alerts.setAlert('socket_down')
      eventDispatch('phone-island-socket-disconnected-popup-open', {})
      console.error('Socket is unreachable!')
    }, 0)
  }

  // Remove the socket_down alert (async to avoid React error #300 with framer-motion).
  // `always` also notifies when the alert is not active: done after every
  // login, as before, so a host app that opened its popup on a disconnection
  // event always gets the close event
  const removeSocketDownAlert = (always = false) => {
    setTimeout(() => {
      if (
        !always &&
        !socketDownAlertShown.current &&
        !store.getState().alerts.data.socket_down?.active
      )
        return
      socketDownAlertShown.current = false
      dispatch.alerts.removeAlert('socket_down')
      eventDispatch('phone-island-alert-removed', {
        type: 'socket_down',
      })
      eventDispatch('phone-island-socket-disconnected-popup-close', {})
    }, 0)
  }

  const clearManualReconnect = () => {
    if (manualReconnectTimer.current) {
      clearTimeout(manualReconnectTimer.current)
      manualReconnectTimer.current = null
    }
  }

  /**
   * Reconnect forced by the widget: dead transport or a reload request. It
   * closes the connection and opens a new one after a jittered delay (at once
   * when `immediate`, for a reload the user asked for). At most one is pending
   * and consecutive ones are spaced by SOCKET_FORCED_RECONNECT_BACKOFF (unless
   * `immediate`), so one outage never produces more than one reconnect and
   * many clients never reconnect in the same instant.
   */
  const reconnectSocket = (reason: string, immediate = false): boolean => {
    const current = socket.current
    if (!current) return false
    const now = Date.now()
    if (!immediate) {
      if (manualReconnectTimer.current) {
        console.info(`Socket reconnect (${reason}) skipped: a reconnect is already pending`)
        return false
      }
      if (now < forcedReconnectNotBefore.current) {
        console.info(
          `Socket reconnect (${reason}) skipped: backoff for ${Math.round(
            (forcedReconnectNotBefore.current - now) / 1000,
          )}s more`,
        )
        return false
      }
    }
    clearManualReconnect()
    const attempt = forcedReconnectAttempts.current++
    forcedReconnectNotBefore.current = now + backoffDelay(attempt, SOCKET_FORCED_RECONNECT_BACKOFF)
    if (connectionCheckInterval.current) {
      clearInterval(connectionCheckInterval.current)
      connectionCheckInterval.current = null
    }
    const delay = immediate ? 0 : backoffDelay(0, SOCKET_MANUAL_RECONNECT_DELAY)
    console.warn(`Socket reconnect forced (${reason}), connecting again in ${delay} ms`)
    // A manual disconnect() disables socket.io auto-reconnection until the
    // explicit connect() below, which enables it again
    current.disconnect()
    manualReconnectTimer.current = setTimeout(() => {
      manualReconnectTimer.current = null
      if (socket.current === current && !current.connected) {
        current.connect()
      }
    }, delay)
    return true
  }

  // Health watchdog: see evaluateSocketHealth for the state machine
  const checkSocketHealth = () => {
    const current = socket.current
    if (!current) return
    const now = Date.now()
    const decision = evaluateSocketHealth({
      now,
      connected: !!current.connected,
      reconnecting: !!current.active || manualReconnectTimer.current !== null,
      lastInboundAt: lastInboundAt.current,
      disconnectedAt: disconnectedAt.current,
      loginPendingSince: loginPendingSince.current,
      consecutivePingTimeouts: consecutivePingTimeouts.current,
      hasActiveCallWithIce: hasActiveCallWithIce(),
      forcedReconnectNotBefore: forcedReconnectNotBefore.current,
    })
    if (decision.state !== 'healthy' && decision.state !== 'slow') {
      console.debug(`Socket health: ${decision.state}`, {
        silenceMs: now - lastInboundAt.current,
        disconnectedMs: disconnectedAt.current === null ? null : now - disconnectedAt.current,
        consecutivePingTimeouts: consecutivePingTimeouts.current,
      })
    }
    if (decision.forceReconnect) {
      reconnectSocket(`nothing received for ${Math.round((now - lastInboundAt.current) / 1000)}s`)
    }
    if (decision.showAlert) {
      showSocketDownAlert()
    } else if (
      (decision.state === 'healthy' || decision.state === 'slow') &&
      isAuthenticated.current
    ) {
      removeSocketDownAlert()
    }
  }

  useEffect(() => {
    /**
     * Helper function to handle streaming source detection and subscription
     */
    const handleStreamingSource = (conv: ConversationTypes) => {
      // Check if the call is from a streaming source: the device of the counterpart (a door
      // phone can be a device of a user with other devices), or its number
      const { videoSources } = store.getState().streaming
      const users = store.getState().users
      const device = getCounterpartDeviceExten(conv, users)
      const source = findVideoSourceForConversation(videoSources, conv, users)
      const { streamingSourceNumber } = store.getState().currentCall
      const { isFromStreaming } = store.getState().island

      // The device is known now (e.g. an outgoing call answered by one of the devices of the
      // user) and it is not the device of the source chosen by the number: release that source
      if (
        isFromStreaming &&
        streamingSourceNumber &&
        device &&
        source?.extension !== streamingSourceNumber
      ) {
        releaseStreamingSource()
        dispatch.currentCall.updateCurrentCall({ streamingSourceNumber: '' })
      }

      if (
        source?.extension &&
        store.getState().currentCall.streamingSourceNumber !== source.extension
      ) {
        // Set isFromStreaming flag to true
        dispatch.island.setIsFromStreaming(true)

        // Store the extension of the source device in the currentCall state for future
        // reference: it identifies the source also when its user has other door phones
        dispatch.currentCall.updateCurrentCall({
          streamingSourceNumber: source.extension,
        })

        // Subscribe to the image updates (pushed through the websocket) of image sources only:
        // rtsp sources are watched as live video by the views showing them
        if (source.id && !isRtspVideoSource(source)) {
          // Subscribe to streaming updates
          subscribe({ id: source.id }).catch((error) =>
            console.error('Error subscribing to streaming source:', error),
          )
        }
      }
    }

    const onlyDigits = (value?: string) => (value || '').replace(/\D/g, '')

    /**
     * Display name for a conversation, preferring a name resolved by the
     * fallback phonebook lookup when the server itself could not resolve one
     * (i.e. when getDisplayName falls back to the bare number). Group-shared
     * phonebook contacts are only resolved by the middleware search endpoint,
     * never by the realtime server side.
     */
    const getResolvedDisplayName = (conv: ConversationTypes) => {
      const serverName = getDisplayName(conv)
      const number = (conv?.counterpartNum || '').trim()
      // The server already resolved a real name (not the bare number).
      if (serverName && serverName !== number && !isNumberOnlyName(serverName)) {
        return serverName
      }
      const cached = number ? resolvedContactNamesRef.current.get(onlyDigits(number)) : undefined
      return cached || serverName
    }

    /**
     * Best-effort fallback: for an external call whose name the server
     * did not resolve, query the middleware phonebook by number and update the
     * displayed caller name. Reuses the same search path as the phonebook UI,
     * so it honors the group-shared visibility rules.
     */
    const resolveContactName = (conv: ConversationTypes) => {
      if (!conv) return
      const number = (conv.counterpartNum || '').trim()
      if (number.length < 3) return

      // Skip when the server already provided a real name.
      const serverName = (conv.counterpartName || '').trim()
      if (
        serverName &&
        serverName !== '<unknown>' &&
        serverName !== number &&
        !isNumberOnlyName(serverName)
      )
        return

      // Skip internal extensions (operators resolve via the users store) and
      // streaming sources (handled separately).
      const { extensions } = store.getState().users
      if (extensions && extensions[number]) return
      if (isFromStreaming(number)) return

      // Already resolved or already looked up for this conversation.
      const target = onlyDigits(number)
      if (resolvedContactNamesRef.current.has(target)) return
      if (conv.id && contactLookupConversationsRef.current.has(conv.id)) return
      if (conv.id) {
        // Best-effort de-dup cache: bound it so a long-lived session cannot grow
        // it without limit. Clearing only risks one redundant lookup.
        if (contactLookupConversationsRef.current.size > 500) {
          contactLookupConversationsRef.current.clear()
        }
        contactLookupConversationsRef.current.add(conv.id)
      }

      searchPhonebook(1, number, '')
        .then((result: any) => {
          const rows = result?.rows || []
          const match = rows.find((row: any) =>
            [row.extension, row.workphone, row.homephone, row.cellphone, row.fax].some(
              (field: string) => {
                const digits = onlyDigits(field)
                if (digits.length === 0) return false
                if (digits === target) return true
                if (Math.min(digits.length, target.length) < MIN_SUFFIX_MATCH_DIGITS) return false
                return digits.endsWith(target) || target.endsWith(digits)
              },
            ),
          )
          const resolvedName = (match?.name || match?.company || '').trim()
          if (!resolvedName) return

          resolvedContactNamesRef.current.set(target, resolvedName)

          // Only apply if the same call is still the current one.
          const current = store.getState().currentCall
          if (onlyDigits(current.number) === target) {
            dispatch.currentCall.updateCurrentCall({ displayName: resolvedName })
          }
        })
        .catch(() => {
          // Fallback resolution is best-effort; ignore failures.
        })
    }

    const getCurrentCallQueuePayload = (conv: ConversationTypes) => {
      return getCurrentCallQueueContext(conv, store.getState().queue)
    }

    const getQueuePayloadWithFallback = (
      conv: ConversationTypes,
      queueContext: ReturnType<typeof getCurrentCallQueuePayload>,
    ) => {
      const currentCall = store.getState().currentCall
      const queueId = queueContext?.queueId || currentCall.queueId || ''
      const queueName = queueContext?.queueName || currentCall.queueName || ''
      const queueNumber = queueContext?.queueNumber || currentCall.queueNumber || ''

      return {
        conversationId: conv.id,
        linkedId: conv.linkedId,
        uniqueId: conv.uniqueId,
        ownerExtension: conv.owner,
        number: `${conv.counterpartNum || ''}`,
        queueId,
        queueName,
        queueNumber,
        queuePosition: queueContext?.queuePosition || '',
        queueWaitingTime: queueContext?.queueWaitingTime || 0,
      }
    }

    const syncCurrentUserQueueCall = (conv: ConversationTypes | null) => {
      if (!conv) {
        currentUserQueueCallPhase.current = null
        return
      }

      const queueContext = getCurrentCallQueuePayload(conv)
      const payload = getQueuePayloadWithFallback(conv, queueContext)
      const hasQueueContext = Boolean(payload.queueId || payload.queueName || payload.queueNumber)

      if (!hasQueueContext) {
        currentUserQueueCallPhase.current = null
        return
      }

      if (!conv.connected) {
        const shouldDispatchWaiting =
          currentUserQueueCallPhase.current?.conversationId !== conv.id ||
          currentUserQueueCallPhase.current?.phase !== 'waiting'

        if (shouldDispatchWaiting) {
          dispatchCurrentUserQueueCallWaiting(payload)
          currentUserQueueCallPhase.current = {
            conversationId: conv.id,
            phase: 'waiting',
          }
        }

        return
      }

      const shouldDispatchConnected =
        currentUserQueueCallPhase.current?.conversationId !== conv.id ||
        currentUserQueueCallPhase.current?.phase !== 'connected'

      if (shouldDispatchConnected) {
        dispatchCurrentUserQueueCallConnected(payload)
        currentUserQueueCallPhase.current = {
          conversationId: conv.id,
          phase: 'connected',
        }
      }
    }

    const getActiveConversationForCurrentCall = (): ConversationTypes | null => {
      const { conversations } = store.getState().currentUser
      const { conversationId } = store.getState().currentCall
      let selectedConversation: ConversationTypes | null = null

      Object.values(conversations || {}).forEach((extensionConversations) => {
        Object.values(extensionConversations || {}).forEach((conversation) => {
          if (selectedConversation?.id && selectedConversation.id === conversationId) {
            return
          }

          if (conversationId && conversation.id === conversationId) {
            selectedConversation = conversation
            return
          }

          if (!selectedConversation) {
            selectedConversation = conversation
            return
          }

          if (conversation.connected && !selectedConversation.connected) {
            selectedConversation = conversation
            return
          }

          if (
            conversation.connected === selectedConversation.connected &&
            conversation.startTime > selectedConversation.startTime
          ) {
            selectedConversation = conversation
          }
        })
      })

      return selectedConversation
    }

    const getConversationLinkedId = (conversation?: any) =>
      conversation?.linkedId || conversation?.linkedid || ''

    const getConversationUniqueId = (conversation?: any) =>
      conversation?.uniqueId || conversation?.uniqueid || ''

    const isSummaryConversationCandidate = (conversation?: any) =>
      !!conversation?.connected &&
      !!getConversationLinkedId(conversation) &&
      !!getConversationUniqueId(conversation)

    const selectLiveSummaryConversation = (extensionConversations?: Record<string, any>) => {
      let selectedConversation: any = null
      let selectedConversationKey: string | undefined
      const entries = Object.entries(extensionConversations || {}).filter(
        ([, conversation]) => conversation && Object.keys(conversation).length > 0,
      )

      entries.forEach(([key, currentConversation]) => {
        if (!selectedConversation) {
          selectedConversation = currentConversation
          selectedConversationKey = key
          return
        }

        const selectedIsSummaryCandidate = isSummaryConversationCandidate(selectedConversation)
        const currentIsSummaryCandidate = isSummaryConversationCandidate(currentConversation)

        if (currentIsSummaryCandidate && !selectedIsSummaryCandidate) {
          selectedConversation = currentConversation
          selectedConversationKey = key
          return
        }

        if (currentIsSummaryCandidate === selectedIsSummaryCandidate) {
          const selectedConnected = !!selectedConversation.connected
          const currentConnected = !!currentConversation.connected

          if (currentConnected && !selectedConnected) {
            selectedConversation = currentConversation
            selectedConversationKey = key
            return
          }

          const selectedStartTime = selectedConversation.startTime ?? 0
          const currentStartTime = currentConversation.startTime ?? 0

          if (currentConnected === selectedConnected && currentStartTime > selectedStartTime) {
            selectedConversation = currentConversation
            selectedConversationKey = key
          }
        }
      })

      return {
        conversation: selectedConversation,
        key: selectedConversationKey,
        count: entries.length,
      }
    }

    const getCachedSummaryConversation = (extension?: string) => {
      if (!extension) {
        return null
      }

      const cached = summaryConversationCache.current.get(extension)
      if (!cached) {
        return null
      }

      const cacheAgeMs = Date.now() - cached.cachedAt
      if (cacheAgeMs > SUMMARY_CONVERSATION_CACHE_TTL_MS) {
        summaryConversationCache.current.delete(extension)
        return null
      }

      return {
        ...cached,
        cacheAgeMs,
      }
    }

    const selectSummaryConversationForHangup = (extension?: string) => {
      const { conversations } = store.getState().currentUser
      const extensionConversations = extension ? conversations?.[extension] : undefined
      const liveSelection = selectLiveSummaryConversation(extensionConversations)

      if (isSummaryConversationCandidate(liveSelection.conversation)) {
        return {
          ...liveSelection,
          source: 'live',
          cacheAgeMs: undefined,
          hasConversationForCaller: !!extensionConversations,
          liveConversationKeys: Object.keys(extensionConversations || {}),
        }
      }

      const cached = getCachedSummaryConversation(extension)
      if (cached && isSummaryConversationCandidate(cached.conversation)) {
        return {
          conversation: cached.conversation,
          key: cached.conversation.id,
          count: liveSelection.count,
          source: 'cache',
          cacheAgeMs: cached.cacheAgeMs,
          hasConversationForCaller: !!extensionConversations,
          liveConversationKeys: Object.keys(extensionConversations || {}),
        }
      }

      return {
        ...liveSelection,
        source: liveSelection.conversation ? 'live_invalid' : 'none',
        cacheAgeMs: cached?.cacheAgeMs,
        hasConversationForCaller: !!extensionConversations,
        liveConversationKeys: Object.keys(extensionConversations || {}),
      }
    }

    const cacheSummaryConversations = (extension?: string, conversations?: Record<string, any>) => {
      if (!extension) {
        return
      }

      Object.values(conversations || {}).forEach((conversation) => {
        if (!isSummaryConversationCandidate(conversation)) {
          return
        }

        summaryConversationCache.current.set(extension, {
          conversation,
          cachedAt: Date.now(),
        })
      })
    }

    const shouldKeepCurrentAcceptedCall = (ownerExtension?: string) => {
      const { accepted, ownerExtension: currentOwnerExtension } = store.getState().currentCall

      return (
        accepted &&
        !!currentOwnerExtension &&
        !!ownerExtension &&
        currentOwnerExtension !== ownerExtension
      )
    }

    /**
     * Manages event and data for the currentUser
     *
     * @param res The data from the socket
     * @param conv The conversation data
     */
    const handleCurrentUserEvents = (res: ExtensionTypes, conv: ConversationTypes) => {
      // Handle transferring data
      const { transferring, transferSwitching, transferCalls } = store.getState().currentCall

      const view = store.getState().island.view
      // Check conversation isn't empty
      if (Object.keys(conv).length > 0) {
        // With conversation
        if (res.status) {
          const { extensions } = store.getState().users
          const { default_device } = store.getState().currentUser
          const { endpoints, username } = store.getState().currentUser

          const hasOnlineNethlink = () => {
            if (!extensions || !username) return false

            // Get all extensions for current user
            const userExtensions: any = Object.values(extensions).filter(
              (ext) => ext?.username === username,
            )

            // Check if any extension is nethlink type and online
            return userExtensions?.some((ext) => {
              const endpointExtension = endpoints?.extension.find(
                (endpoint) => endpoint.id === ext?.exten,
              )
              return endpointExtension?.type === 'nethlink' && ext?.status !== 'offline'
            })
          }
          switch (res.status) {
            case 'ringing':
              if (shouldKeepCurrentAcceptedCall(conv.owner)) {
                break
              }

              const ringingQueueContext = getCurrentCallQueuePayload(conv)
              const ringingQueuePayload = getQueuePayloadWithFallback(conv, ringingQueueContext)

              syncCurrentUserQueueCall(conv)

              // Handle streaming source for incoming calls
              handleStreamingSource(conv)

              // Fallback: resolve the caller name from the phonebook when the
              // server could not (e.g. group-shared contacts).
              resolveContactName(conv)

              // An already connected conversation is not ringing anymore: the server emits
              // the conversations of an extension with its last known status, and the status
              // changes asynchronously, so right after the answer an update can still say
              // "ringing". Likewise, once this client answered (or is answering) the call, the
              // legs of the same call still ringing on the other devices of the user can be
              // notified for a moment. They must not bring the answered call back to the
              // incoming state (that would replace the view of the call, e.g. the streaming
              // answered view)
              const {
                accepted: acceptedHere,
                answering: answeringHere,
                number: currentNumber,
              } = store.getState().currentCall
              const isCallAnsweredHere =
                (acceptedHere || answeringHere) && currentNumber === `${conv.counterpartNum}`
              if (
                !conv.connected &&
                !isCallAnsweredHere &&
                ((uaType === 'mobile' && hasOnlineNethlink()) ||
                  (uaType === 'desktop' &&
                    (default_device?.type === 'webrtc' ||
                      (default_device?.type === undefined && !hasOnlineNethlink()) ||
                      (!hasOnlineNethlink() && default_device?.type === 'physical'))))
              ) {
                dispatch.currentCall.checkIncomingUpdatePlay({
                  conversationId: conv.id,
                  displayName: getResolvedDisplayName(conv),
                  number: `${conv.counterpartNum}`,
                  incomingSocket: true,
                  incoming: true,
                  throughQueue: Boolean(
                    ringingQueuePayload.queueId ||
                      ringingQueuePayload.queueName ||
                      ringingQueuePayload.queueNumber,
                  ),
                  queueId: ringingQueuePayload.queueId,
                  queueName: ringingQueuePayload.queueName,
                  queueNumber: ringingQueuePayload.queueNumber,
                  queuePosition: ringingQueuePayload.queuePosition,
                  queueWaitingTime: ringingQueuePayload.queueWaitingTime,
                  username:
                    `${
                      extensions &&
                      extensions[conv.counterpartNum] &&
                      extensions[conv.counterpartNum].username
                    }` || '',
                  ownerExtension: conv.owner,
                  counterpartDeviceType: getCounterpartDeviceType(conv, store.getState().users),
                })
                store.dispatch.island.setIslandView('call')
              }
              // Get updated user info to refresh open url param type
              if (!isUpdatingUserInfo.current) {
                isUpdatingUserInfo.current = true
                getCurrentUserInfo()
                  .then((userInfo) => {
                    if (userInfo) {
                      dispatch.currentUser.updateCurrentUser(userInfo)
                      eventDispatch('phone-island-user-informations-update', { ...userInfo })
                      if (userInfo.settings && userInfo.settings.open_param_url) {
                        dispatch.paramUrl.setOpenParamUrlType(userInfo.settings.open_param_url)
                      } else {
                        dispatch.paramUrl.setOpenParamUrlType('never')
                      }
                    }
                  })
                  .catch((error) => {
                    console.error('Error getting current user info:', error)
                  })
                  .finally(() => {
                    setTimeout(() => {
                      isUpdatingUserInfo.current = false
                    }, 100)
                  })
              }
              const { openParamUrlType } = store.getState().paramUrl
              const { urlOpened } = store.getState().island
              if (openParamUrlType === 'ringing' && !urlOpened) {
                // Calculate throughTrunk based on counterpartNum
                const calculatedThroughTrunk = isFromTrunk(conv.counterpartNum)

                // Update throughTrunk in paramUrl store
                store.dispatch.paramUrl.setThroughTrunk(calculatedThroughTrunk)

                store.dispatch.island.setUrlOpened(false)
                eventDispatch('phone-island-url-parameter-opened', {
                  counterpartNum: conv.counterpartNum,
                  counterpartName: getResolvedDisplayName(conv),
                  owner: conv.owner,
                  uniqueId: conv.uniqueId,
                  linkedId: conv.linkedId,
                  throughQueue: conv.throughQueue,
                  throughTrunk: calculatedThroughTrunk,
                  direction: conv.direction,
                  connected: conv.connected,
                })
              }
              break
            // @ts-ignore
            case 'busy':
              syncCurrentUserQueueCall(conv)

              // Handle streaming source for outgoing calls
              handleStreamingSource(conv)

              if (
                (uaType === 'mobile' && hasOnlineNethlink()) ||
                (uaType === 'desktop' &&
                  (default_device?.type === 'webrtc' ||
                    (default_device?.type === undefined && !hasOnlineNethlink()) ||
                    (!hasOnlineNethlink() && default_device?.type === 'physical')))
              ) {
                if (conv && conv.connected) {
                  // Current call accepted and update connected call
                  dispatch.currentCall.updateCurrentCall({
                    conversationId: conv.id,
                    displayName: getResolvedDisplayName(conv),
                    number: `${conv.counterpartNum}`,
                    ownerExtension: conv.owner,
                    username:
                      `${
                        extensions &&
                        extensions[conv.counterpartNum] &&
                        extensions[conv.counterpartNum].username
                      }` || '',
                    chDest: conv?.chDest || {},
                    chSource: conv?.chSource || {},
                    counterpartDeviceType: getCounterpartDeviceType(conv, store.getState().users),
                  })
                  // Update the current call informations for physical devices
                  dispatch.currentCall.checkAcceptedUpdate({
                    acceptedSocket: true,
                  })
                  // Add call to transfer calls
                  dispatch.currentCall.addTransferCalls({
                    type: 'transferred',
                    displayName: getResolvedDisplayName(conv),
                    number: `${conv.counterpartNum}`,
                    startTime: `${getTimestampInSeconds()}`,
                  })

                  // Check if this is a streaming call that was accepted. The direction sent by
                  // the server can be wrong once the call is connected (it orders the two
                  // channels comparing the sequence part of their uniqueids as strings, so the
                  // caller "x.9" comes after the called "x.10"): also trust the outgoing state
                  // of the call placed by this client
                  const { isFromStreaming } = store.getState().island
                  const { outgoing: isOutgoingCall } = store.getState().currentCall
                  if (isFromStreaming && (conv.direction === 'out' || isOutgoingCall)) {
                    // Set view to streamingAnswer for outgoing streaming calls when accepted
                    setTimeout(() => {
                      dispatch.island.setIslandView('streamingAnswer')
                    }, 200)
                  }

                  if (isPhysical()) {
                    checkDefaultDeviceConversationActive(conv)
                  }
                  if (view === 'call' && transferring) {
                    dispatch.currentCall.updateCurrentCall({
                      transferring: false,
                    })
                  }
                }
                // Delete transfer calls if there are more than one ( in case of call switch after transfer)
                if (transferCalls.length > 1) {
                  dispatch.currentCall.deleteTransferCalls()
                }
                // Handle not connected calls
                else if (conv && !conv.connected) {
                  if (transferring && !transferSwitching) {
                    // Handle hangup during transfer
                    const inTransferCalls = transferCalls.find(
                      (item) => item.number === conv.counterpartNum,
                    )
                    if (!conv.connected && inTransferCalls) {
                      // Update transferring data for the current call
                      dispatch.currentCall.updateCurrentCall({
                        transferring: false,
                      })
                      eventDispatch('phone-island-call-transfer-failed', {})
                      // Reset transfer switching
                      // TODO - It needs to enhance how conversation connections (conv.connected) are updated server side
                      // TODO - The transfer end is not handled when the an user hangups or after call switch
                      dispatch.currentCall.updateTransferSwitching(false)
                    }
                  }
                  if (conv?.counterpartName === 'REC') {
                    dispatch.physicalRecorder.setRecordingTempVariable(true)
                  }
                }
                // Handle outgoing call
                if (conv && !conv.connected && conv.direction === 'out') {
                  if (conv?.counterpartName !== 'REC') {
                    resolveContactName(conv)
                  }
                  // Update the current outgoing conversation
                  dispatch.currentCall.checkOutgoingUpdate({
                    outgoingSocket: true,
                    outgoing: conv?.counterpartName === 'REC' ? false : true,
                    displayName: getResolvedDisplayName(conv),
                    counterpartDeviceType: '',
                    number: `${conv?.counterpartNum}`,
                    username:
                      `${
                        extensions &&
                        extensions[conv?.counterpartNum] &&
                        extensions[conv?.counterpartNum].username
                      }` || '',
                  })
                }
              }
              break

            case 'onhold':
              syncCurrentUserQueueCall(conv)

              // The new conversation during transferring
              const { counterpartName, counterpartNum, startTime } = conv
              if (
                transferring &&
                counterpartNum &&
                counterpartName &&
                counterpartName !== '<unknown>'
              ) {
                // Add call to transfer calls
                dispatch.currentCall.addTransferCalls({
                  type: 'destination',
                  displayName: getDisplayName(conv),
                  number: counterpartNum,
                  startTime: `${getTimestampInSeconds()}`,
                })
                // Set the current call informations
                dispatch.currentCall.updateCurrentCall({
                  displayName: getDisplayName(conv),
                  number: counterpartNum,
                  startTime: `${startTime / 1000}`,
                  conversationId: conv.id,
                  counterpartDeviceType: '',
                })
                // Set the view of the island to call
                dispatch.island.setIslandView('call')
              }
              break
            case 'busy_ringing':
              eventDispatch('phone-island-call-ringing', {})
              break
            default:
              break
          }
        }
      } else {
        // Without conversation for physical phone management
        if (res.status == 'online' && userTotallyFree()) {
          syncCurrentUserQueueCall(null)

          // Stop ringing sounds
          dispatch.player.stopAudioPlayer()
          // Release the video source of a streaming call (and reset the isFromStreaming flag)
          releaseStreamingSource()
          // Reset current call info
          dispatch.currentCall.reset()
          dispatch.listen.reset()
          dispatch.physicalRecorder.setRecordingTempVariable(false)
        }
      }
    }

    /**
     * Initialize socket connection and listeners
     */
    const initSocketConnection = () => {
      disconnectedSinceAuth.current = false
      disconnectedAt.current = null
      isAuthenticated.current = false
      lastInboundAt.current = Date.now()

      // Built-in reconnection with exponential backoff and jitter: after a
      // server hiccup the clients come back spread over time
      const socketOptions: any = {
        upgrade: false,
        transports: ['websocket'],
        reconnection: true,
        reconnectionDelay: SOCKET_RECONNECTION_DELAY_MS,
        reconnectionDelayMax: SOCKET_RECONNECTION_DELAY_MAX_MS,
        randomizationFactor: SOCKET_RANDOMIZATION_FACTOR,
        timeout: SOCKET_CONNECT_TIMEOUT_MS,
      }

      // Only set path for new API mode
      if (apiMode === 'new') {
        socketOptions.path = '/api/ws'
      }

      socket.current = io('https://' + hostName, socketOptions)

      // save websocket to store
      dispatch.websocket.update({ socket: socket.current })

      // Any frame received proves the transport is alive: events, acks and
      // engine.io pings. A new engine is created for every (re)connection
      const markInbound = () => {
        lastInboundAt.current = Date.now()
      }
      socket.current.io.on('open', () => {
        markInbound()
        socket.current?.io?.engine?.on('packet', markInbound)
      })
      socket.current.io.on('ping', markInbound)

      // Handle socket errors
      socket.current.on('connect', () => {
        console.debug(`Socket connected sid: ${socket.current.id}`)
        eventDispatch('phone-island-socket-connected', {})
      })
      socket.current.on('disconnect', (reason) => {
        console.debug(`Socket disconnect - reason: ${reason}`)
        loginPendingSince.current = null
        disconnectedSinceAuth.current = true
        isAuthenticated.current = false
        disconnectedAt.current = Date.now()
        // Apply the events already received before the state is refreshed
        extenUpdateBatcher.current?.flush()
        presenceBatcher.current?.flush()
        queueMemberBatcher.current?.flush()
        // Clear the connection check interval on disconnect to avoid stale pings
        if (connectionCheckInterval.current) {
          clearInterval(connectionCheckInterval.current)
          connectionCheckInterval.current = null
        }
        if (reason.includes('server disconnect')) {
          eventDispatch('phone-island-server-disconnected', {})
        } else {
          eventDispatch('phone-island-socket-disconnected', {})
        }
      })
      socket.current.io.on('error', (err) => {
        console.debug(`Socket error: `, err)
      })
      socket.current.on('connect_error', (err) => {
        console.debug(`Socket connect_error: `, err)
      })
      socket.current.io.on('reconnect', (attempt) => {
        // Reset consecutive ping timeout counter on successful reconnection
        consecutivePingTimeouts.current = 0
        console.debug(`Socket reconnect attemp ${attempt} (sid: ${socket.current.id})`)
      })
      socket.current.io.on('reconnect_attempt', (attempt) => {
        console.debug(`Socket reconnect_attempt ${attempt}`)
      })
      socket.current.io.on('reconnect_error', (err) => {
        console.debug(`Socket reconnect_error: `, err)
      })
      socket.current.io.on('reconnect_failed', () => {
        console.debug(`Socket reconnect_failed`)
      })

      // Connection check interval is now started in the authe_ok handler
      // to ensure it only runs after successful authentication

      // Handle connection message
      socket.current.on('connect', () => {
        console.debug('Socket on: ' + hostName + ' is connected!')
        // Ping timeouts of a previous connection must not count against this one
        consecutivePingTimeouts.current = 0
        disconnectedAt.current = null
        markInbound()
        clearManualReconnect()
        loginPendingSince.current = Date.now()
        socket.current.emit('login', {
          accessKeyId: `${username}`,
          token: authToken,
          uaType: uaType,
        })
      })

      // Handle authentication success message
      socket.current.on('authe_ok', () => {
        console.debug('Socket authentication success!')
        loginPendingSince.current = null
        consecutivePingTimeouts.current = 0
        isAuthenticated.current = true
        eventDispatch('phone-island-socket-authorized', {})
        // Notify every reconnection, also the ones forced on a stale socket that
        // socket.io does not report as 'reconnect', so state lost while the
        // socket was down gets refreshed. Dispatched after the login because the
        // server sends events to this socket only once authenticated. Tied to an
        // actual disconnection, so a duplicated authe_ok does not trigger it
        if (disconnectedSinceAuth.current) {
          disconnectedSinceAuth.current = false
          eventDispatch('phone-island-socket-reconnected', {})
        }
        // The socket is connected and authenticated: it is healthy, clear the
        // alert now instead of waiting for the next health check
        removeSocketDownAlert(true)

        // App-level ping, started after successful authentication. It only
        // measures the latency: a slow or missing ack never tears down the
        // connection (the server can stall for seconds under load), the health
        // watchdog decides on the time since the last frame received
        // Clear any existing interval first to avoid duplicates
        if (connectionCheckInterval.current) {
          clearInterval(connectionCheckInterval.current)
        }
        connectionCheckInterval.current = setInterval(() => {
          const pingSocket = socket.current
          if (!pingSocket?.connected) return
          // Remember the connection this ping belongs to
          const pingSocketId = pingSocket.id
          const sentAt = Date.now()
          let acked = false
          const ackTimer = setTimeout(() => {
            // Ignore pings sent on a previous connection
            if (acked || socket.current?.id !== pingSocketId) return
            consecutivePingTimeouts.current++
            console.debug(
              `Socket ping slow (no ack in ${SOCKET_PING_ACK_TIMEOUT_MS / 1000}s, ${
                consecutivePingTimeouts.current
              } in a row), connected: ${socket.current?.connected}`,
            )
          }, SOCKET_PING_ACK_TIMEOUT_MS)
          pingSocket.volatile.emit('ping', () => {
            acked = true
            clearTimeout(ackTimer)
            markInbound()
            if (socket.current?.id !== pingSocketId) return
            const latency = Date.now() - sentAt
            if (consecutivePingTimeouts.current > 0 || latency > SOCKET_PING_ACK_TIMEOUT_MS) {
              console.debug(`Socket ping ack after ${latency} ms`)
            }
            consecutivePingTimeouts.current = 0
            // The server answers again: forced reconnects start over from the
            // shortest backoff
            forcedReconnectAttempts.current = 0
          })
        }, SOCKET_PING_INTERVAL_MS)
      })

      // Health watchdog for the whole life of the socket
      if (healthCheckInterval.current) {
        clearInterval(healthCheckInterval.current)
      }
      healthCheckInterval.current = setInterval(checkSocketHealth, SOCKET_HEALTH_CHECK_INTERVAL_MS)

      // Events about other users are coalesced (see SOCKET_EVENT_BATCH_DELAY_MS),
      // the ones of the current user are processed at once and in order
      presenceBatcher.current?.cancel()
      presenceBatcher.current = createPriorityBatcher<MainPresenceTypes>({
        isImmediate: (res) => res?.mainPresence?.username === username,
        keyOf: (res) => `${res?.mainPresence?.username}`,
        delayMs: SOCKET_EVENT_BATCH_DELAY_MS,
        process: (updates) => {
          // Update endpoints store
          if (updates.length === 1) {
            store.dispatch.users.updateEndpointMainPresence({ ...updates[0].mainPresence })
          } else {
            store.dispatch.users.updateEndpointsMainPresence(
              updates.map((res) => ({ ...res.mainPresence })),
            )
          }
          // Dispatch dispatchMainPresence Event, one per user as before
          updates.forEach((res) => dispatchMainPresence(res))
        },
      })

      socket.current.on('userMainPresenceUpdate', (res: MainPresenceTypes) => {
        presenceBatcher.current?.push(res)
      })

      socket.current.on('extenHangup', (res: any) => {
        const { endpoints, username, call_summary_enabled } = store.getState().currentUser
        const { isActive, conferenceStartedFrom } = store.getState().conference
        const { view, previewCallFromMobileOrNethlink } = store.getState().island

        // Get user extensions
        const userExtensions = endpoints?.extension || []
        const userExtensionIds = userExtensions.map((ext) => ext.id)
        let summaryExtension = res?.callerNum
        if (
          !userExtensionIds.includes(summaryExtension) &&
          userExtensionIds.includes(res?.channelExten)
        ) {
          summaryExtension = res?.channelExten
        }

        // Find the extension type based on callerNum
        const connectedExtension = userExtensions.find((ext) => ext.id === res.callerNum)

        const extensionType: any = connectedExtension?.type

        const summaryConversationSelection = selectSummaryConversationForHangup(summaryExtension)
        const selectedConversation: any = summaryConversationSelection.conversation

        // Check summary/transcription only for answered calls with a valid uniqueid,
        // and only when call summary is enabled for the user.
        const linkedId = getConversationLinkedId(selectedConversation)
        const uniqueId = getConversationUniqueId(selectedConversation)
        const conversationWasConnected = selectedConversation?.connected || false

        if (uniqueId && linkedId && conversationWasConnected) {
          if (call_summary_enabled) {
            eventDispatch('phone-island-summary-call-check', {
              linkedid: linkedId,
              uniqueid: uniqueId,
            })
          }
          if (summaryExtension) {
            summaryConversationCache.current.delete(summaryExtension)
          }
        }

        // If cause is normal_clearing and extension is physical or mobile
        // Clean phone-island visibility also after user_busy ( useful for physical devices )
        if (
          (res.cause === 'normal_clearing' &&
            (extensionType === 'physical' || extensionType === 'mobile')) ||
          (res.cause === 'normal_clearing' &&
            (extensionType === 'webrtc' || extensionType === 'nethlink') &&
            previewCallFromMobileOrNethlink) ||
          res?.cause === 'user_busy' ||
          res?.cause === 'not_defined' ||
          res?.cause === 'call_rejected' ||
          res?.cause === 'interworking'
        ) {
          // Reset phone island visibility after 2 seconds to avoid glitches
          setTimeout(() => {
            store.dispatch.island.toggleAvoidToShow(false)
            store.dispatch.island.setPreviewCallFromMobileOrNethlink(false)
          }, 500)
          // Only reset conference if there are no more participants or if user is not in a conference
          if (isActive && conferenceStartedFrom !== username) {
            store.dispatch.conference.resetConference()
          }
        } else if (
          res?.cause === 'normal_circuit_congestion' &&
          isActive &&
          conferenceStartedFrom === username
        ) {
          setTimeout(() => {
            eventDispatch('phone-island-view-changed', { viewType: 'waitingConference' })
          }, 800)
        } else if (
          (res.cause === 'normal_clearing' ||
            res?.cause === 'user_busy' ||
            res?.cause === 'not_defined' ||
            res?.cause === 'call_rejected') &&
          (extensionType === 'webrtc' || extensionType === 'nethlink') &&
          isActive &&
          conferenceStartedFrom !== username
        ) {
          store.dispatch.conference.resetConference()
        }
        // if conference owner and added participant refuses or hangs up with normal_clearing
        if (
          ((res.cause === 'normal_clearing' &&
            (extensionType === 'webrtc' || extensionType === 'nethlink')) ||
            res?.cause === 'call_rejected') &&
          isActive &&
          conferenceStartedFrom === username
        ) {
          const { usersList, pendingUsers } = store.getState().conference
          // Check if there are still participants in the conference (both confirmed and pending)
          const hasConfirmedParticipants = usersList && Object.keys(usersList).length > 0
          const hasPendingParticipants = pendingUsers && Object.keys(pendingUsers).length > 0
          const hasParticipants = hasConfirmedParticipants || hasPendingParticipants

          if (!hasParticipants) {
            store.dispatch.conference.resetConference()
          } else {
            // If there are still participants, keep the waitingConference view
            setTimeout(() => {
              eventDispatch('phone-island-view-changed', { viewType: 'waitingConference' })
            }, 800)
          }
        }
        // if conference owner call the call with the added user inside conference
        if (
          res?.cause === 'interworking' &&
          isActive &&
          conferenceStartedFrom === username &&
          view !== 'waitingConference'
        ) {
          setTimeout(() => {
            eventDispatch('phone-island-view-changed', { viewType: 'waitingConference' })
          }, 800)
        }
        if (res?.cause === 'user_busy') {
          // Get current user's extensions
          const { endpoints, username } = store.getState().currentUser
          const userExtensions = endpoints?.extension || []
          const userExtensionIds = userExtensions.map((ext) => ext.id)

          // Get the current call state to understand if we're the caller or receiver
          const { incoming, accepted, transferring } = store.getState().currentCall

          // Check if there's an active conference
          const { isActive, conferenceStartedFrom } = store.getState().conference

          // When we RECEIVE a call on our extension, callerNum is the busy extension (our own)
          // When we CALL someone, channelExten is one of our extensions (the one we're calling from)
          const isReceivingCall =
            incoming && !!res.callerNum && userExtensionIds.includes(res.callerNum)

          // If we are already on an active call, suppress the busy popup unless it belongs
          // to a conference-owner flow or an attended transfer started by this user.
          const shouldShowOperatorBusy = !isReceivingCall && (!accepted || isActive || transferring)

          // Only show operator busy view if:
          // 1. We are NOT receiving an incoming call to our own extension
          if (shouldShowOperatorBusy) {
            // Set operator busy active with caller information
            store.dispatch.island.setOperatorBusyActive({
              callerNumber: res.callerNum || 'Unknown',
            })

            // Stop busy tone after 4 seconds
            setTimeout(() => {
              store.dispatch.player.stopAudioPlayer()
            }, 4000)

            setTimeout(() => {
              // Play busy tone
              store.dispatch.player.updateStartAudioPlayer({
                src: busyRingtone,
                loop: true,
              })
              store.dispatch.island.setIslandView('operatorBusy')
            }, 600)

            // If conference is active and we're the owner, return to conference after timeout
            if (isActive && conferenceStartedFrom === username) {
              setTimeout(() => {
                eventDispatch('phone-island-view-changed', { viewType: 'waitingConference' })
              }, 4000)
            }
          }
        }

        // Handle subscriber_absent - when added participant rejects the call
        if (res?.cause === 'subscriber_absent') {
          const { isActive, conferenceStartedFrom } = store.getState().conference
          const { username } = store.getState().currentUser

          // Only handle if conference is active and current user is the owner
          if (isActive && conferenceStartedFrom === username) {
            // Check if there are still participants in the conference (both confirmed and pending)
            const { usersList, pendingUsers } = store.getState().conference
            const hasConfirmedParticipants = usersList && Object.keys(usersList).length > 0
            const hasPendingParticipants = pendingUsers && Object.keys(pendingUsers).length > 0
            const hasParticipants = hasConfirmedParticipants || hasPendingParticipants

            if (hasParticipants) {
              // Return to waiting conference view to manage other participants
              setTimeout(() => {
                eventDispatch('phone-island-view-changed', { viewType: 'waitingConference' })
              }, 800)
              // Remove from pending users if exists
              if (pendingUsers && pendingUsers[res.callerNum]) {
                store.dispatch.conference.removePendingUser(res.callerNum)
              }
            } else {
              // No participants left, reset conference
              store.dispatch.conference.resetConference()
            }
          }
        }
      })

      // Avoid to show phone island if call is connected with other extension
      socket.current.on('extenConnected', (res: { extenConnected: string }) => {
        // Get the current user's extensions

        const { default_device, endpoints } = store.getState().currentUser
        const userExtensions = endpoints?.extension || []

        // Find the extension type
        const connectedExtension = userExtensions.find((ext) => ext.id === res.extenConnected)
        const extensionType: any = connectedExtension?.type

        // Reset only if the extension type is not webrtc or nethlink
        // ( avoid to not show phone island if default is physical and extensionType is physical)
        if (
          ((default_device?.type === 'webrtc' || default_device?.type === 'nethlink') &&
            extensionType &&
            (extensionType === 'mobile' || extensionType === 'physical')) ||
          (default_device?.type === 'physical' && extensionType && extensionType !== 'physical')
        ) {
          // Avoid to show phone island in case of answer from physical or mobile device
          store.dispatch.island.toggleAvoidToShow(true)
          // Set the preview call flag
          store.dispatch.island.setPreviewCallFromMobileOrNethlink(true)
          // Launch an event to advert the user that the call it's answered from another device
          eventDispatch('phone-island-call-answered', { extensionType })
        }
      })

      /**
       * Applies extension updates: one update of the current user, or a
       * coalesced batch of updates of other users. One store update for the
       * whole list, and the username -> extensions index is updated
       * incrementally instead of being rebuilt from all the extensions
       */
      const processExtenUpdates = (updates: ExtensionTypes[]) => {
        if (updates.length === 0) return
        // Update extensions and conversations in users store
        const extensionsBefore = store.getState().users.extensions
        if (updates.length === 1) {
          dispatch.users.updateExtension(updates[0])
        } else {
          dispatch.users.updateExtensionsBatch(updates)
        }
        //retrieve all extensions from store
        const { extensions }: any = store.getState().users
        extensionIndex.current.applyUpdates(extensionsBefore as any, extensions, updates)

        const userInformation = store.getState().currentUser

        updates.forEach((res) => {
          try {
            const associatedExtensions: any = extensionIndex.current.get(res.username)
            const conversationKeys = Object.keys(res.conversations || {})
            const isCurrentUserUpdate = res.username === username

            // Initialize conversation
            let conv = res.conversations?.[conversationKeys[0]] || {}
            if (isCurrentUserUpdate) {
              cacheSummaryConversations(res.exten, res.conversations)
            }

            // Check if this is a mobile extension call for the current user
            let isMobileExtensionCall = false
            if (res?.username === username && !isEmpty(conv) && conv?.owner) {
              const matchingExtension = userInformation?.endpoints?.extension?.find(
                (ext: any) => ext.id === conv.owner,
              )
              if (matchingExtension && matchingExtension.type === 'mobile') {
                isMobileExtensionCall = true
              }
            }

            // Update all extensions and send the dispatch event
            dispatchExtensions(res)

            // second step update conversation

            // Check if conversation is empty
            if (isEmpty(conv)) {
              // Check if there is at least one conversation not empty
              const hasNonEmptyConversation = associatedExtensions?.some((ext: any) => {
                const extConversations = extensions[ext]?.conversations

                if (!isEmpty(extConversations)) {
                  // not empty conversation found
                  return true
                }

                return false
              })

              if (!hasNonEmptyConversation) {
                // Conversation is empty and there is no conversation for the user
                dispatchConversations(res)
              }
            } else if (!isMobileExtensionCall) {
              // Dispatch conversation event
              dispatchConversations(res)
            }

            if (isMobileExtensionCall && res?.status === 'busy' && res?.username === username) {
              store.dispatch.island.toggleAvoidToShow(true)
              store.dispatch.island.setPreviewCallFromMobileOrNethlink(true)
            }
            // Handle only the events of the user
            if (res.username === username) {
              handleCurrentUserEvents(res, conv)
              // Update the conversations of the user
              dispatch.currentUser.updateConversations(res)
            }
          } catch (error) {
            console.error('Failed to process extenUpdate', res?.exten, error)
          }
        })
      }

      extenUpdateBatcher.current?.cancel()
      extenUpdateBatcher.current = createPriorityBatcher<ExtensionTypes>({
        // The events of the current user drive the call UI: never delayed
        isImmediate: (res) => res?.username === username,
        keyOf: (res) => `${res?.exten}`,
        delayMs: SOCKET_EVENT_BATCH_DELAY_MS,
        process: processExtenUpdates,
      })

      socket.current.on('extenUpdate', (res: ExtensionTypes) => {
        extenUpdateBatcher.current?.push(res)
      })

      // `queueUpdate` is the socket event when the data of a queue updates
      socket.current.on('queueUpdate', (res: QueuesUpdateTypes) => {
        dispatch.queue.updateQueue(res)

        const activeConversation = getActiveConversationForCurrentCall()

        if (activeConversation) {
          syncCurrentUserQueueCall(activeConversation)
        }

        // Dispatch queueUpdate event
        dispatchQueueUpdate(res)
      })

      // `queueMemberUpdate` is the socket event when the data of a queue member changes
      // Member updates are coalesced: they are only stored and forwarded
      queueMemberBatcher.current?.cancel()
      queueMemberBatcher.current = createPriorityBatcher<QueueUpdateMemberTypes>({
        isImmediate: () => false,
        keyOf: (res) => `${res?.queue}/${res?.member}`,
        delayMs: SOCKET_EVENT_BATCH_DELAY_MS,
        process: (updates) => {
          if (updates.length === 1) {
            dispatch.queue.updateQueueMember(updates[0])
          } else {
            dispatch.queue.updateQueueMembers(updates)
          }
          // Dispatch queueMemberUpdate event, one per member as before
          updates.forEach((res) => dispatchQueueMemberUpdate(res))
        },
      })
      socket.current.on('queueMemberUpdate', (res: QueueUpdateMemberTypes) => {
        queueMemberBatcher.current?.push(res)
      })

      // `takeOver` is the socket event when the user does login from another new window
      socket.current.on('takeOver', () => {
        // Dispatch takeOver event
        dispatchAlreadyLogin()
      })

      // `serverReload` is the socket event when server is reloaded
      socket.current.on('serverReloaded', () => {
        // The video sources may have changed (e.g. a door phone added in the wizard):
        // reload them, or the calls of a new source are treated as normal calls
        loadVideoSources().catch((error) =>
          console.warn('Failed to reload the video sources:', error),
        )
        // Dispatch serverReload event
        dispatchServerReload()
      })

      // `parkingUpdate` is the socket event when a call is parked or unparked
      socket.current.on('parkingUpdate', (event) => {
        // Dispatch parking update event with the parking information
        dispatchParkingUpdate(event)
      })

      // `actionNethLink` is the socket event when user make a call or a action from NethLink and has a physical device
      socket.current.on('actionNethLink', (link, urlType) => {
        // Dispatch phone island physical call event with the link and the urlType
        dispatchUrlCall(link, urlType)
      })

      socket.current.on('notification', dispatchNotification)

      // `satellite/summary` is the socket event when summary is ready
      socket.current.on('satellite/summary', (data: any) => {
        const uniqueid = data?.uniqueid || data?.uniqueId
        const linkedid = data?.linkedid || data?.linkedId

        if (uniqueid) {
          dispatchSummaryReady({
            linkedid,
            uniqueid,
            display_name: data?.display_name,
            display_number: data?.display_number,
            source: 'socket',
          })
        }
      })

      socket.current.on('message', (data: any) => {
        switch (data.message) {
          case 'videoCallStart':
            {
              const {
                currentCall: { incoming, outgoing, accepted },
                currentUser: { default_device },
                island: { isFromStreaming, view },
              } = store.getState()

              const isWebrtcDevice =
                default_device?.type === 'webrtc' || default_device?.type === 'nethlink'
              const hasCompatibleCallState = incoming || outgoing || accepted
              const canOpenVideoView =
                isWebrtcDevice && hasCompatibleCallState && !isFromStreaming && view !== 'video'

              if (canOpenVideoView) {
                dispatch.island.toggleSideViewVisible(false)
                dispatch.island.toggleTranscriptionViewVisible(false)
                dispatch.island.setIslandView('video')
              }
            }

            dispatchVideoCallStarted({
              initiator: 'remote',
              callUser: (data as VideoCallMessage).callUser,
              destUser: (data as VideoCallMessage).destUser,
            })
            break
          case 'screenSharingStart':
            dispatch.island.toggleSideViewVisible(false)
            dispatch.island.toggleTranscriptionViewVisible(false)
            dispatch.island.setIslandView('video')

            dispatch.screenShare.update({
              isJoiningScreenShare: true,
              room: (data as ScreenSharingMessage).roomId,
            })
            break
          case 'screenSharingStop': {
            const { room: currentShareRoom } = store.getState().screenShare
            const stoppedRoom = (data as ScreenSharingMessage).roomId
            if (currentShareRoom && stoppedRoom && `${stoppedRoom}` !== `${currentShareRoom}`) {
              break
            }
            dispatch.island.toggleSideViewVisible(false)
            dispatch.island.toggleTranscriptionViewVisible(false)
            dispatch.island.setIslandView('video')

            dispatch.screenShare.update({
              isLeavingScreenShare: true,
            })
            break
          }
          default:
            console.warn('Socket: unknown message type ', data.message)
        }
      })

      // `updateDefaultDevice` is the socket event when user change the default device
      socket.current.on('updateDefaultDevice', (extension: string) => {
        // Dispatch phone island physical call event with the link and the urlType
        dispatchDefaultDeviceUpdate(extension)
        // Update the internal store
        const { extensions } = store.getState().users
        const { endpoints } = store.getState().currentUser
        if (!extensions || !endpoints) return

        const extensionInformations: any = Object.values(extensions).filter(
          (ext) => ext?.exten === extension,
        )
        if (extensionInformations.length === 0) return

        let objectComplete = extensionInformations[0]
        const endpointExtension = endpoints.extension.find(
          (endpoint) => endpoint.id === objectComplete.exten,
        )
        if (endpointExtension) {
          objectComplete = { ...objectComplete, type: endpointExtension.type }
        }

        store.dispatch.currentUser.updateCurrentDefaultDevice(objectComplete)
        //make sure to check the media permissions
        checkMediaPermissions()
      })

      socket.current.on('confBridgeUpdate', (res: any) => {
        if (res && res?.users) {
          // Get User informations
          const conferenceId = res?.id
          const conferenceUsers = res?.users

          // Get current users list to preserve mute status
          const { usersList } = store.getState().conference

          // Create a copy of the new conference users while preserving mute status
          const updatedConferenceUsers = { ...conferenceUsers }

          // Preserve mute status for existing users
          if (usersList) {
            Object.keys(updatedConferenceUsers).forEach((userId) => {
              if (usersList[userId]) {
                // Keep the existing mute status instead of using the server's value
                updatedConferenceUsers[userId] = {
                  ...updatedConferenceUsers[userId],
                  muted: usersList[userId].muted,
                }
              }
            })
          }

          store.dispatch.conference.updateConferenceUsersList(updatedConferenceUsers)
          store.dispatch.conference.updateConferenceId(conferenceId)
        }
      })

      socket.current.on('confBridgeEnd', (res: any) => {
        if (res && res?.id) {
          // Reset the conference store when conference ends
          store.dispatch.conference.resetConference()
          eventDispatch('phone-island-conference-finished', {})
        }
      })

      socket.current.on('callWebrtc', (res: any) => {
        // On call event from socket dispatch the call start event
        eventDispatch('phone-island-call-start', { number: res })
      })

      socket.current.on('newVoiceMessageCounter', (res: any) => {
        eventDispatch('phone-island-voicemail-received', { voicemailInfo: res })
      })

      socket.current.on('streamingSourceUpdate', (res: any) => {
        eventDispatch('phone-island-streaming-information-received', { res })
        const streamingData = res.streaming || (res.res && res.res.streaming)

        if (streamingData) {
          const { source, image } = streamingData
          if (source && image) {
            dispatch.streaming.updateSourceImage({
              source: source,
              image: image,
            })
          }
        }
      })

      // Handle satellite/transcription messages
      socket.current.on('satellite/transcription', (transcriptionData: any) => {
        // Drop chunks belonging to a different call than the one open in the
        // transcription view, to prevent cross-call transcript mixing when more
        // than one call is being transcribed at the same time.
        //
        // The realtime chunk identifies its call in the `uniqueid` field, which
        // actually carries the call_id (linkedid when available — see satellite
        // backend). We only filter when we know the active linkedid: in that case
        // matching is reliable. If we don't, we forward everything (unchanged
        // behaviour) to avoid ever dropping a valid chunk.
        const active = activeTranscriptionIdsRef.current
        const chunkId = transcriptionData?.uniqueid
        const chunkLinkedId = transcriptionData?.linkedid
        if (active.linkedid && chunkId) {
          const matchesActive = (id: any) =>
            id != null && (id === active.linkedid || id === active.uniqueid)
          if (!matchesActive(chunkId) && !matchesActive(chunkLinkedId)) {
            return
          }
        }
        // Dispatch the transcription event to external listeners
        eventDispatch('phone-island-conversation-transcription', transcriptionData)
      })
    }

    initSocketConnection()

    // Stop the check socket interval
    // Close the socket connection
    return () => {
      clearInterval(connectionCheckInterval.current)
      connectionCheckInterval.current = null
      clearInterval(healthCheckInterval.current)
      healthCheckInterval.current = null
      clearManualReconnect()
      // Pending events of the previous user/host must not be applied
      extenUpdateBatcher.current?.cancel()
      presenceBatcher.current?.cancel()
      queueMemberBatcher.current?.cancel()
      // Drop fallback-resolved caller names so a previous user's group-shared
      // phonebook names cannot surface after a host/user/auth change (the effect
      // re-runs on username/authToken changes without unmounting the component).
      resolvedContactNamesRef.current.clear()
      contactLookupConversationsRef.current.clear()
      socket.current.close()
    }
  }, [hostName, username, authToken, uaType, apiMode, dispatch])

  // Manage reload events: wake after a long inactivity, forced reload
  // (phone-island-reload-component, alert icon), reset() and the WebRTC
  // automatic reload. The socket_down alert alone does not trigger them anymore:
  // the socket recovers through socket.io and the health watchdog
  useEffect(() => {
    if (reload) {
      console.info('Socket reload requested')
      const { forceReload } = store.getState().island
      const current = socket.current
      const now = Date.now()
      const isConnected = !!current?.connected

      // A connected socket waiting for the login answer is not down: reconnecting
      // it would restart the login and, with a slow server, loop forever
      const isLoginPending =
        isConnected &&
        loginPendingSince.current !== null &&
        now - loginPendingSince.current < SOCKET_LOGIN_PENDING_GRACE_MS

      // Note: forceReload is NOT reset here, the WebRTC reload effect runs
      // after this one and needs to read it too; App resets it when the
      // reload cycle completes
      if (forceReload) {
        // Explicitly requested: reconnect at once
        reconnectSocket('forced reload', true)
      } else if (isLoginPending) {
        console.info('Socket connected and authenticating, skipping reconnection')
      } else if (isConnected) {
        if (now - lastInboundAt.current >= SOCKET_DEGRADED_AFTER_MS) {
          // Nothing received for a while (e.g. wake from standby): reconnect,
          // unless one is already pending or in backoff
          reconnectSocket('reload requested while the connection is silent')
        } else {
          console.info('Socket connected and receiving, skipping reconnection')
        }
      } else if (current?.active || manualReconnectTimer.current) {
        // socket.io (or a pending forced reconnect) is already reconnecting with
        // backoff: a second reconnect would double the connections
        console.info('Socket already reconnecting, skipping reconnection')
      } else {
        // Disconnected and socket.io is not reconnecting by itself
        reconnectSocket('reload requested while disconnected')
      }
      reloadedCallback()
    }
  }, [reload])

  return <>{children}</>
}
