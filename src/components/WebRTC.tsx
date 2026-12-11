// Copyright (C) 2024 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { type ReactNode, FC, useEffect, useRef, useCallback, useState } from 'react'
import { useDispatch } from 'react-redux'
import { Dispatch } from '../store'
import adapter from 'webrtc-adapter'
import JanusLib from '../lib/webrtc/janus.js'
import type { JanusTrack } from '../types'
import { register, unregister, handleRemote } from '../lib/webrtc/messages'
import { store } from '../store'
import {
  checkMediaPermissions,
  getCurrentAudioInputDeviceId,
  getCurrentVideoInputDeviceId,
} from '../lib/devices/devices'
import { attendedTransfer, hangupCurrentCall, releaseStreamingSource } from '../lib/phone/call'
import {
  notifyPeerVideoStart,
  releaseLocalVideo,
  sdpDeclinesVideo,
  sdpHasActiveVideo,
} from '../lib/phone/video'
import { dispatchVideoCallStarted } from '../events/SocketEvents'
import { webrtcCheck } from '../lib/webrtc/connection'
import outgoingRingtone from '../static/outgoing_ringtone'
import { eventDispatch, useEventListener, getJSONItem, setJSONItem } from '../utils'
import { isPhysical } from '../lib/user/default_device'
import { releaseScreenShareHandles } from '../lib/phone/screenShare'
import { JANUS_LONG_POLL_TIMEOUT_MS } from '../lib/connection/resilience'

interface WebRTCProps {
  children: ReactNode
  sipExten: string
  sipSecret: string
  hostName: string
  sipHost: string
  sipPort: string
  reload: boolean
  uaType: string
  reloadedCallback?: () => void
  sipOnly?: boolean
}

const getSipCaller = (result: any) => {
  const number = String(result?.username || '').match(/^sips?:([^@;]+)/)?.[1] || ''
  const displayName = String(result?.displayname || '').replace(/^"|"$/g, '').trim()
  return { number, displayName: displayName || number }
}

export const WebRTC: FC<WebRTCProps> = ({
  hostName,
  sipExten,
  sipSecret,
  children,
  sipHost,
  sipPort,
  reload,
  uaType,
  reloadedCallback,
  sipOnly = false,
}) => {
  // Initialize store dispatch
  const dispatch = useDispatch<Dispatch>()

  // Initialize janus check interval id
  const janusCheckInterval = useRef<any>(null)

  // Flag to prevent concurrent reloads
  const isReloading = useRef<boolean>(false)

  // Track when tab goes to background to detect long standby periods
  const lastVisibilityChange = useRef<number>(Date.now())
  const wasHidden = useRef<boolean>(false)
  const lastInactivityDuration = useRef<number>(0) // Duration of last inactivity period in ms

  // Track if connection became stale due to network errors (e.g., during standby)
  const connectionStale = useRef<boolean>(false)

  // Track when jsepGlobal was saved (for incoming calls)
  const jsepGlobalTimestamp = useRef<number | null>(null)

  // Track if page was frozen (standby, browser froze tab)
  const wasFrozen = useRef<boolean>(false)

  // Flag to prevent concurrent initWebRTC calls
  const isInitializing = useRef<boolean>(false)

  // Timeout ID for initialization safety timeout
  const initTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Timeout ID for network error grace period (during active calls)
  const networkErrorGraceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Media recovery of an established call after a network change (e.g. VPN):
  // the ICE path towards Janus breaks when the local address changes, and the
  // Janus HTTP session can be lost while the call is still alive server side
  const iceRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const iceRestartAttempts = useRef<number>(0)
  const iceRestartPendingSince = useRef<number | null>(null)
  const janusReconnectTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const ICE_RESTART_MAX_ATTEMPTS = 5
  const ICE_RESTART_RETRY_MS = 5000
  const JANUS_RECONNECT_RETRY_MS = 3000
  // Janus destroys a session without activity after about 60 seconds
  const JANUS_RECONNECT_MAX_MS = 60000

  // Initialize Janus from Janus library
  const janus = useRef<any>(JanusLib)

  const hasEstablishedCall = () => {
    const { sipcall }: { sipcall: any } = store.getState().webrtc
    const { accepted } = store.getState().currentCall
    return !!(accepted && sipcall?.webrtcStuff?.pc)
  }

  const stopJanusReconnect = () => {
    if (janusReconnectTimerRef.current) {
      clearInterval(janusReconnectTimerRef.current)
      janusReconnectTimerRef.current = null
    }
  }

  // Reclaim the existing Janus session during an established call: a full
  // reload would create a new session and drop the call
  const startJanusReconnect = () => {
    if (janusReconnectTimerRef.current) return
    const startedAt = Date.now()
    let inFlight = false
    const attempt = () => {
      const { janusInstance }: { janusInstance: any } = store.getState().webrtc
      if (
        !janusInstance?.reconnect ||
        janusInstance.isConnected?.() ||
        !hasEstablishedCall() ||
        Date.now() - startedAt > JANUS_RECONNECT_MAX_MS
      ) {
        stopJanusReconnect()
        return
      }
      if (inFlight) return
      inFlight = true
      janusInstance.reconnect({
        success: () => {
          inFlight = false
          console.info('[MEDIA-RECOVERY] Janus session reclaimed during active call', {
            sessionId: janusInstance.getSessionId?.(),
            timestamp: new Date().toISOString(),
          })
          connectionStale.current = false
          stopJanusReconnect()
          // The media path may be broken as well
          scheduleIceRestart(0)
        },
        error: (error: any) => {
          inFlight = false
          console.warn('[MEDIA-RECOVERY] Janus session reclaim failed, retrying', {
            error,
            timestamp: new Date().toISOString(),
          })
        },
      })
    }
    janusReconnectTimerRef.current = setInterval(attempt, JANUS_RECONNECT_RETRY_MS)
    attempt()
  }

  const clearIceRestart = () => {
    if (iceRestartTimerRef.current) {
      clearTimeout(iceRestartTimerRef.current)
      iceRestartTimerRef.current = null
    }
    iceRestartAttempts.current = 0
  }

  const scheduleIceRestart = (delay: number) => {
    if (iceRestartTimerRef.current) return
    iceRestartTimerRef.current = setTimeout(runIceRestart, delay)
  }

  // Restart ICE with a re-INVITE on the same call, so that the media flows
  // again on the new network path without hanging up
  const runIceRestart = () => {
    iceRestartTimerRef.current = null
    const { sipcall, janusInstance }: { sipcall: any; janusInstance: any } = store.getState().webrtc
    const iceState = sipcall?.webrtcStuff?.pc?.iceConnectionState
    if (
      !hasEstablishedCall() ||
      iceState === 'connected' ||
      iceState === 'completed' ||
      iceState === 'closed'
    ) {
      iceRestartAttempts.current = 0
      return
    }
    // The re-INVITE and the new candidates go through Janus: reclaim the
    // session first, its success schedules the ICE restart again
    if (!janusInstance?.isConnected?.()) {
      startJanusReconnect()
      return
    }
    // Don't overlap re-INVITEs, wait for the previous one to be answered
    const pendingSince = iceRestartPendingSince.current
    if (pendingSince && Date.now() - pendingSince < ICE_RESTART_RETRY_MS * 2) {
      scheduleIceRestart(ICE_RESTART_RETRY_MS)
      return
    }
    if (iceRestartAttempts.current >= ICE_RESTART_MAX_ATTEMPTS) {
      console.warn('[MEDIA-RECOVERY] ICE restart attempts exhausted', {
        iceState,
        timestamp: new Date().toISOString(),
      })
      return
    }
    iceRestartAttempts.current++
    console.info('[MEDIA-RECOVERY] Media path down during active call, restarting ICE', {
      attempt: iceRestartAttempts.current,
      iceState,
      timestamp: new Date().toISOString(),
    })
    sipcall.createOffer({
      iceRestart: true,
      success: (jsep: any) => {
        iceRestartPendingSince.current = Date.now()
        sipcall.send({ message: { request: 'update' }, jsep })
      },
      error: (error: any) => {
        console.error('[MEDIA-RECOVERY] ICE restart offer failed', { error })
      },
    })
    // Try again if ICE does not get connected
    scheduleIceRestart(ICE_RESTART_RETRY_MS)
  }

  let localTracks = {}
  let localVideos = 0
  let remoteTracks = {}
  let remoteVideos = 0

  const handleSipUpdateJsep = useCallback((jsep: any, sourceEvent: string) => {
    if (!jsep) {
      return
    }

    if (jsep.type === 'answer') {
      handleRemote(jsep)
      return
    }

    if (jsep.type !== 'offer') {
      console.warn('[SIP UPDATE] Unsupported JSEP type', {
        sourceEvent,
        type: jsep.type,
      })
      handleRemote(jsep)
      return
    }

    const { sipcall }: { sipcall: any } = store.getState().webrtc
    const { isLocalVideoEnabled } = store.getState().currentCall

    if (!sipcall) {
      return
    }

    const transceivers: RTCRtpTransceiver[] = sipcall?.webrtcStuff?.pc?.getTransceivers?.() ?? []
    const hasLocalAudioSender = transceivers.some(
      (transceiver) => transceiver.sender?.track?.kind === 'audio',
    )
    const tracks: JanusTrack[] = []
    const offeredAudio = typeof jsep.sdp === 'string' && jsep.sdp.includes('m=audio ')
    const offeredVideo = sdpHasActiveVideo(jsep.sdp)

    if (offeredAudio && !hasLocalAudioSender) {
      const currentAudioInputDeviceId = getCurrentAudioInputDeviceId()

      tracks.push(
        currentAudioInputDeviceId
          ? {
              type: 'audio',
              capture: { deviceId: { exact: currentAudioInputDeviceId } },
              recv: true,
            }
          : { type: 'audio', capture: true, recv: true },
      )
    }

    if (offeredVideo) {
      if (isLocalVideoEnabled) {
        const currentVideoInputDeviceId = getCurrentVideoInputDeviceId()

        tracks.push(
          currentVideoInputDeviceId
            ? {
                type: 'video',
                capture: { deviceId: { exact: currentVideoInputDeviceId } },
                recv: true,
              }
            : { type: 'video', capture: true, recv: true },
        )
      } else {
        tracks.push({ type: 'video', recv: true })
      }
    }

    sipcall.createAnswer({
      jsep,
      tracks,
      success: function (answerJsep: any) {
        sipcall.send({
          message: { request: 'update' },
          jsep: answerJsep,
        })
      },
      error: function (error: any) {
        console.error('[SIP UPDATE] WebRTC error...', {
          sourceEvent,
          error,
        })
      },
    })
  }, [])

  // Initializes the webrtc connection and handlers
  const initWebRTC = useCallback(() => {
    // Prevent concurrent initWebRTC calls
    if (isInitializing.current) {
      console.log('[JANUS-GUARD] initWebRTC already in progress, skipping', {
        timestamp: new Date().toISOString()
      })
      return
    }
    isInitializing.current = true

    // Safety timeout: reset isInitializing if initialization doesn't complete in 30 seconds
    // This prevents getting stuck in an unrecoverable state after network timeouts
    if (initTimeoutRef.current) {
      clearTimeout(initTimeoutRef.current)
    }
    initTimeoutRef.current = setTimeout(() => {
      if (isInitializing.current) {
        console.warn('[JANUS-GUARD] Initialization timeout (30s) - resetting isInitializing flag', {
          timestamp: new Date().toISOString()
        })
        isInitializing.current = false
        connectionStale.current = true
        dispatch.alerts.setAlert('webrtc_down')
        eventDispatch('phone-island-alert-set', { type: 'webrtc_down' })
      }
      initTimeoutRef.current = null
    }, 30000)

    // Prevent multiple Janus session creation
    const { janusInstance: existingInstance, registered, isDetached } = store.getState().webrtc

    // Check if existing session is valid and connected
    let shouldInit = true

    if (existingInstance) {
      // Verify the session is still connected
      const sessionId = existingInstance.getSessionId?.()
      const isConnected = existingInstance.isConnected?.()

      // Check how long the tab was in background (from last visibility change)
      const inactivityMs = lastInactivityDuration.current
      const inactivityMinutes = Math.round(inactivityMs / 60000)
      const longInactivity = inactivityMs > 30 * 60 * 1000 // 30 minutes

      // Check if there's an active call that should be preserved
      const { sipcall: currentSipcall, jsepGlobal: currentJsep }: { sipcall: any; jsepGlobal: any } = store.getState().webrtc
      const hasIncomingCall = !!currentJsep
      const hasActiveCall = currentSipcall?.webrtcStuff?.pc?.iceConnectionState === 'connected' ||
                             currentSipcall?.webrtcStuff?.pc?.iceConnectionState === 'completed'
      const hasAnyCall = hasIncomingCall || hasActiveCall

      // If session exists AND is connected AND registered, skip init
      // UNLESS there has been long inactivity (>30 min) WITHOUT an active call
      // (we preserve sessions with active calls even after long inactivity)
      if (isConnected && registered && !isDetached && (!longInactivity || hasAnyCall)) {
        console.log('[JANUS-GUARD] Valid session already exists, skipping init', {
          sessionId,
          isConnected,
          registered,
          isDetached,
          inactivityMinutes,
          hasIncomingCall,
          hasActiveCall,
          timestamp: new Date().toISOString()
        })
        shouldInit = false
        // NOTE: Do NOT reset lastInactivityDuration here! It will be reset on next visibility change
        // or after a successful reload. Resetting here causes race conditions with phone-island-attach.
      } else {
        // Session exists but is dead/disconnected/stale, clean it up and recreate
        const reason = !isConnected
          ? 'not connected'
          : isDetached
            ? 'phone island detached'
          : !registered
            ? 'not registered'
            : longInactivity
              ? `long inactivity (${inactivityMinutes} min) without active call`
              : 'unknown'

        console.warn('[JANUS-GUARD] Session exists but is invalid, cleaning up and reinitializing', {
          reason,
          sessionId,
          isConnected,
          registered,
          isDetached,
          inactivityMinutes,
          hasIncomingCall,
          hasActiveCall,
          timestamp: new Date().toISOString()
        })

        // Cleanup dead/stale session
        try {
          existingInstance.destroy({ unload: true, notifyDestroyed: false, cleanupHandles: true })
        } catch (e) {
          console.error('[JANUS-GUARD] Error destroying session', e)
        }

        // Clear state to allow new session
        store.dispatch.webrtc.updateWebRTC({
          janusInstance: null,
          sipcall: null,
          registered: false,
          isDetached: false,
          jsepGlobal: null,
        })
        // Will reset inactivity after successful reload
      }
    }

    if (!shouldInit) {
      isInitializing.current = false
      if (initTimeoutRef.current) {
        clearTimeout(initTimeoutRef.current)
        initTimeoutRef.current = null
      }
      return
    }

    console.log('[JANUS-GUARD] Creating new session', {
      timestamp: new Date().toISOString()
    })

    janus.current.init({
      debug: 'all',
      dependencies: janus.current.useDefaultDependencies({
        adapter,
      }),
      callback: function () {
        const janusInstance = new janus.current({
          server: `https://${hostName}/janus`,
          // Below the 60 s server session timeout: a lost or late long-poll
          // answer is retried before the session expires (timing math in
          // JANUS_LONG_POLL_TIMEOUT_MS)
          longPollTimeout: JANUS_LONG_POLL_TIMEOUT_MS,
          success: () => {
            if (janusInstance.attach) {
              // Use Janus Sip Plugin
              janusInstance.attach({
                plugin: 'janus.plugin.sip',
                opaqueId: 'sebastian' + '_' + new Date().getTime(),
                success: function (pluginHandle) {
                  // Set sipcall to the store
                  if (pluginHandle) {
                    dispatch.webrtc.updateWebRTC({
                      sipcall: pluginHandle,
                    })
                    // Register the extension to the server
                    register({ sipExten, sipSecret, sipHost, sipPort })
                    if (pluginHandle) {
                      if (janus.current.log)
                        janus.current.log(
                          'SIP plugin attached! (' + pluginHandle.getPlugin() + ', id = ' + ')',
                        )
                    }
                  }
                },
                error: function (error) {
                  if (janus.current.error) {
                    janus.current.error('  -- Error attaching plugin...')
                    janus.current.error(error)
                  }
                  // Reset init flag on plugin attach error
                  isInitializing.current = false
                  if (initTimeoutRef.current) {
                    clearTimeout(initTimeoutRef.current)
                    initTimeoutRef.current = null
                  }
                  // reject()
                },
                consentDialog: function (on) {
                  if (janus.current.log) janus.current.log(`janus consentDialog (on: ${on})`)
                },
                webrtcState: function (on) {
                  if (janus.current.log)
                    janus.current.log(
                      'Janus says our WebRTC PeerConnection is ' + (on ? 'up' : 'down') + ' now',
                    )

                  // Fix: Ensure view is set to 'call' when WebRTC is up but view is null
                  // This can happen after standby when socket events are missed
                  if (on) {
                    const { view } = store.getState().island
                    const { accepted, outgoing, incoming } = store.getState().currentCall
                    const hasActiveCall = accepted || outgoing || incoming

                    if (hasActiveCall && !view) {
                      console.warn('[WEBRTC] WebRTC up but view is null with active call - forcing view to "call"')
                      store.dispatch.island.setIslandView('call')
                    }
                  }
                },
                iceState: function (newState) {
                  const { sipcall }: { sipcall: any } = store.getState().webrtc

                  if (sipcall) {
                    if (janus.current.log)
                      janus.current.log(
                        `ICE state of PeerConnection of handle has changed to "${newState}"`,
                      )
                  }

                  // The media path broke (e.g. network change): restart ICE. A
                  // 'disconnected' state can recover by itself, give it a moment
                  if ((newState === 'disconnected' || newState === 'failed') && hasEstablishedCall()) {
                    scheduleIceRestart(newState === 'failed' ? 0 : 2000)
                  } else if (newState === 'connected' || newState === 'completed') {
                    clearIceRestart()
                  }

                  // Fix: Ensure view is set to 'call' when ICE is connected but view is null
                  // This can happen after standby when socket events are missed
                  if (newState === 'connected' || newState === 'completed') {
                    const { view } = store.getState().island
                    const { accepted, outgoing, incoming } = store.getState().currentCall
                    const hasActiveCall = accepted || outgoing || incoming

                    if (hasActiveCall && !view) {
                      console.warn('[WEBRTC] ICE connected but view is null with active call - forcing view to "call"')
                      store.dispatch.island.setIslandView('call')
                    }
                  }
                },
                mediaState: function (medium, on) {
                  if (janus.current.log)
                    janus.current.log(
                      'Janus ' + (on ? 'started' : 'stopped') + ' receiving our ' + medium,
                    )
                },
                slowLink: function (uplink, count) {
                  if (uplink) {
                    if (janus.current.warn)
                      janus.current.warn(`SLOW link: several missing packets from janus (${count})`)
                  } else {
                    if (janus.current.warn)
                      janus.current.warn(
                        `SLOW link: janus is not receiving all your packets (${count})`,
                      )
                  }
                },
                onmessage: function (msg, jsep) {
                  // Get webrtc state
                  const { sipcall }: { sipcall: any } = store.getState().webrtc

                  if (janus.current.debug) {
                    janus.current.debug(' ::: Got a message :::')
                    janus.current.debug(JSON.stringify(msg))
                  }

                  // Handle errors in message
                  var error = msg['error']
                  if (error != null && error != undefined) {
                    if (iceRestartPendingSince.current) {
                      // A refused ICE restart re-INVITE must not hang up the call
                      console.warn('[MEDIA-RECOVERY] ICE restart update refused', { error })
                      iceRestartPendingSince.current = null
                      return
                    }
                    if (!store.getState().webrtc.registered) {
                      if (janus.current.log) janus.current.log('User is not registered')
                    } else {
                      // Reset status
                      sipcall && sipcall.hangup()

                      // Stop the local audio element ringing
                      store.dispatch.player.stopAudioPlayer()
                    }
                    return
                  }
                  // Manage events
                  var result = msg['result']
                  if (
                    result !== null &&
                    result !== undefined &&
                    result['event'] !== undefined &&
                    result['event'] !== null
                  ) {
                    // Get event data
                    var event = result['event']

                    // Get the recording state
                    const { recording } = store.getState().recorder
                    const { view } = store.getState().island

                    // Manage different types of events
                    switch (event) {
                      case 'registration_failed':
                        if (janus.current.error)
                          janus.current.error(
                            'Registration failed: ' + result['code'] + ' ' + result['reason'],
                          )
                        // Init is over (unsuccessfully): reset the init state now,
                        // otherwise reload requests are skipped until the 30s safety
                        // timeout and no registration retry is ever scheduled
                        isInitializing.current = false
                        if (initTimeoutRef.current) {
                          clearTimeout(initTimeoutRef.current)
                          initTimeoutRef.current = null
                        }
                        store.dispatch.webrtc.updateWebRTC({
                          registered: false,
                        })
                        // Set the alert so the automatic reload monitor retries
                        dispatch.alerts.setAlert('webrtc_down')
                        eventDispatch('phone-island-alert-set', { type: 'webrtc_down' })
                        break

                      case 'unregistered':
                        if (janus.current.log)
                          janus.current.log(
                            'Successfully un-registered as ' + result['username'] + '!',
                          )
                        // Update registered status to false
                        store.dispatch.webrtc.updateWebRTC({
                          registered: false,
                        })
                        eventDispatch('phone-island-webrtc-unregistered', {})
                        break

                      case 'registered':
                        if (janus.current.log)
                          janus.current.log(
                            'Successfully registered as ' + result['username'] + '!',
                          )
                        console.log('[REGISTER] Registration successful', {
                          username: result['username'],
                          wasAlreadyRegistered: store.getState().webrtc.registered,
                          timestamp: new Date().toISOString()
                        })
                        eventDispatch('phone-island-webrtc-registered', {})
                        if (!store.getState().webrtc.registered) {
                          store.dispatch.webrtc.updateWebRTC({
                            registered: true,
                            isDetached: false,
                          })
                        }
                        // Remove WebRTC connections alert if any
                        dispatch.alerts.removeAlert('webrtc_down')
                        eventDispatch('phone-island-alert-removed', {
                          type: 'webrtc_down',
                        })
                        // Connection is healthy again, reset stale flag
                        connectionStale.current = false
                        // Init completed successfully
                        isInitializing.current = false
                        if (initTimeoutRef.current) {
                          clearTimeout(initTimeoutRef.current)
                          initTimeoutRef.current = null
                        }
                        // Clear any network error grace timeout - connection is back
                        if (networkErrorGraceRef.current) {
                          clearTimeout(networkErrorGraceRef.current)
                          networkErrorGraceRef.current = null
                          console.info('[JANUS-GUARD] Cleared network error grace timeout - connection restored')
                        }
                        // Update webrtc lastActivity time
                        dispatch.webrtc.updateLastActivity(new Date().getTime())
                        break

                      case 'registering':
                        if (janus.current.log) {
                          janus.current.log('janus registering')
                        }
                        break

                      // This event arrive on outgoing call start
                      case 'calling':
                        // Number and display name are updated inside socket
                        dispatch.currentCall.checkOutgoingUpdate({
                          outgoingWebRTC: true,
                        })

                        // Update webrtc last activity time
                        dispatch.webrtc.updateLastActivity(new Date().getTime())
                        break

                      // After an outgoing call start on 180 code, it means
                      // ...that the local outgoing ringtone must be player
                      case 'ringing':
                        const { audioPlayerPlaying } = store.getState().player

                        // Check if the local audio is already playing and start playing
                        if (!audioPlayerPlaying) {
                          // Update audio player and start playing
                          dispatch.player.updateStartAudioPlayer({
                            src: outgoingRingtone,
                            loop: true,
                          })
                        }
                        // Update webrtc lastActivity time
                        dispatch.webrtc.updateLastActivity(new Date().getTime())
                        if (view !== 'call') {
                          dispatch.island.setIslandView('call')
                        }
                        break

                      // After an outgoing call start on 183 code, it means
                      // ...that the outgoing ringtone arrives from the stream
                      // ...playing the local outgoing ringtone isn't needed
                      case 'progress':
                        if (janus.current.log) {
                          janus.current.log(
                            "There's early media from " +
                              result['username'] +
                              ', wairing for the call!',
                          )
                        }
                        // Set the remote description to janus lib
                        if (jsep) {
                          handleRemote(jsep)
                        }
                        // Update webrtc lastActivity time
                        dispatch.webrtc.updateLastActivity(new Date().getTime())
                        break

                      case 'incomingcall':
                        const { default_device } = store.getState().currentUser
                        const { endpoints, username } = store.getState().currentUser
                        const { extensions } = store.getState().users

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
                            return (
                              endpointExtension?.type === 'nethlink' && ext?.status !== 'offline'
                            )
                          })
                        }

                        // ALWAYS save jsepGlobal when we receive an incoming call JSEP
                        // This allows answering from any device, even if it's not the default
                        if (jsep) {
                          console.log('[JSEP] Saving jsepGlobal for incoming call', {
                            from: result['username'],
                            timestamp: new Date().toISOString()
                          })
                          dispatch.webrtc.updateWebRTC({ jsepGlobal: jsep })
                          // Track when this call arrived
                          jsepGlobalTimestamp.current = Date.now()
                        }

                        if (
                          (uaType === 'mobile' && hasOnlineNethlink()) ||
                          (uaType === 'desktop' &&
                            (default_device?.type === 'webrtc' ||
                              (default_device?.type === undefined && !hasOnlineNethlink()) ||
                              (!hasOnlineNethlink() && default_device?.type === 'physical')))
                        ) {
                          // Check if is recording an audio through call
                          // ...recording an audio is a request made by the user
                          // ...it must be managed differently than an incoming call
                          if (recording) {
                            // Update the recorder state
                            dispatch.recorder.setIncoming(true)
                          } else {
                            // Manage the incoming message as a webrtc call
                            // Update incoming webrtc state, number and display name
                            // ...are updated inside socket
                            dispatch.currentCall.checkIncomingUpdatePlay({
                              incoming: true,
                              incomingWebRTC: true,
                              ...(sipOnly ? getSipCaller(result) : {}),
                            })

                            if (janus.current.log) {
                              dispatch.currentCall.updateIncoming(true)
                              janus.current.log('Incoming call from ' + result['username'] + '!')
                            }
                          }

                          // Update the webrtc last activity time
                          dispatch.webrtc.updateLastActivity(new Date().getTime())
                        }

                        break

                      case 'accepted':
                        // Answer to our ICE restart re-INVITE: only apply the new
                        // remote description, the call itself is already accepted
                        if (iceRestartPendingSince.current) {
                          iceRestartPendingSince.current = null
                          console.info('[MEDIA-RECOVERY] ICE restart answered', {
                            timestamp: new Date().toISOString(),
                          })
                          if (jsep) {
                            handleRemote(jsep)
                          }
                          break
                        }
                        const acceptedTimestamp = Math.floor(Date.now() / 1000)
                        if (janus.current.log) {
                          const caller = result['username'] || result['displayname'] || store.getState().currentCall.number || 'Remote party'
                          janus.current.log(caller + ' accepted the call!')
                        }
                        // Set the remote description to janus lib
                        if (jsep) {
                          handleRemote(jsep)
                        }
                        // Clear jsepGlobal after call is accepted
                        console.log('[JSEP] Clearing jsepGlobal after call accepted', {
                          timestamp: new Date().toISOString()
                        })
                        dispatch.webrtc.updateWebRTC({ jsepGlobal: null })
                        jsepGlobalTimestamp.current = null

                        // Set current call accepted
                        dispatch.currentCall.checkAcceptedUpdate({
                          acceptedWebRTC: true,
                        })

                        // Set incoming value to false and set start time
                        dispatch.currentCall.updateCurrentCall({
                          incoming: false,
                          incomingWebRTC: false,
                          startTime: acceptedTimestamp?.toString(),
                        })
                        // Call started with the camera in the first INVITE
                        if (store.getState().currentCall.isLocalVideoEnabled) {
                          if (sdpHasActiveVideo(jsep?.sdp)) {
                            dispatch.island.setIslandView('video')
                            notifyPeerVideoStart()
                            dispatchVideoCallStarted({
                              initiator: 'local',
                              callUser: store.getState().currentUser.username,
                              destUser: store.getState().currentCall.username,
                            })
                            eventDispatch('phone-island-video-enabled', {})
                          } else {
                            // The remote party refused the video stream: release the camera and stay audio only
                            releaseLocalVideo()
                          }
                        }

                        // Stop the local audio element ringing
                        store.dispatch.player.stopAudioPlayer()

                        // Update webrtc lastActivity time
                        dispatch.webrtc.updateLastActivity(new Date().getTime())
                        break

                      case 'updatingcall':
                        if (janus.current.log) {
                          janus.current.log('Got SIP re-INVITE, preparing update answer')
                        }

                        // Asterisk declines our video stream when the other party has none
                        if (jsep && sdpDeclinesVideo(jsep.sdp) && store.getState().currentCall.isLocalVideoEnabled) {
                          releaseLocalVideo()
                        }
                        if (jsep) {
                          handleSipUpdateJsep(jsep, 'updatingcall')
                        }

                        dispatch.webrtc.updateLastActivity(new Date().getTime())
                        break

                      case 'hangup':
                        // Stop any media recovery of the ended call
                        clearIceRestart()
                        stopJanusReconnect()
                        iceRestartPendingSince.current = null
                        // Clear jsepGlobal when call ends
                        console.log('[JSEP] Clearing jsepGlobal on hangup', {
                          timestamp: new Date().toISOString()
                        })
                        dispatch.webrtc.updateWebRTC({ jsepGlobal: null })
                        jsepGlobalTimestamp.current = null

                        // Manage hangup message during recording
                        if (recording) {
                          dispatch.recorder.setRecording(false)
                        }
                        if (!isPhysical() && uaType !== 'mobile') {
                          hangupCurrentCall()
                          sipcall.hangup()

                          // Stop the local audio element ringing
                          store.dispatch.player.stopAudioPlayer()

                          // Release the video source of a streaming call that was not answered
                          // here (e.g. answered on another device of the user)
                          releaseStreamingSource()
                          // Reset current call info
                          store.dispatch.currentCall.reset()
                          if (janus.current.log)
                            janus.current.log(
                              'Call hung up (' + result['code'] + ' ' + result['reason'] + ')!',
                            )
                          // Update webrtc lastActivity time
                          dispatch.webrtc.updateLastActivity(new Date().getTime())
                          // stopScreenSharingI()
                        } else if (uaType === 'mobile') {
                          // The ringing leg of this client ended before being answered here
                          // (answered on another device of the user, or cancelled): leave the
                          // incoming call state and release the video of a streaming call. The
                          // calls answered here are reset by the socket events, as before
                          const { incoming, accepted } = store.getState().currentCall
                          if (incoming && !accepted) {
                            releaseStreamingSource()
                            store.dispatch.currentCall.reset()
                          }
                        }

                        // Stop the local audio element ringing
                        store.dispatch.player.stopAudioPlayer()

                        // Stop screen sharing if active
                        const {
                          active: screenShareActive,
                          localScreenStream,
                          remoteScreenStream,
                          pendingScreenStream,
                          role: screenShareRole,
                        } = store.getState().screenShare

                        if (screenShareActive) {
                          janus.current.stopAllTracks(localScreenStream)
                          janus.current.stopAllTracks(remoteScreenStream)
                          janus.current.stopAllTracks(pendingScreenStream)
                          dispatch.screenShare.update({ active: false, pendingScreenStream: null })
                          releaseScreenShareHandles(screenShareRole === 'publisher')
                        }

                        // After call cleanup, if connection was stale, force reload to reset Janus session
                        if (connectionStale.current) {
                          console.info('[JANUS-GUARD] Call ended with stale connection - forcing reload to reset Janus session', {
                            timestamp: new Date().toISOString()
                          })
                          // Small delay to let cleanup complete before reload
                          setTimeout(() => {
                            dispatch.island.setForceReload(true)
                          }, 500)
                        }
                        break

                      case 'gateway_down':
                        console.warn('THE GATEWAY IS DOWN')

                        break

                      case 'info':
                        // Check if it's a keyframe request (see: https://github.com/meetecho/janus-gateway/pull/3517)
                        if (
                          result['type'] === 'application/media_control+xml' &&
                          result['content'].includes('<picture_fast_update')
                        ) {
                          sipcall.send({
                            message: { request: 'keyframe', user: true, peer: true },
                          })
                        }
                        break

                      default:
                        if (janus.current.debug) {
                          janus.current.debug('Event not handled:', event)
                        }
                        break
                    }
                  }
                },
                onlocaltrack: function (track, on) {
                  if (janus.current.debug) {
                    janus.current.debug('Local track ' + (on ? 'added' : 'removed') + ':', track)
                  }

                  // We use the track ID as name of the element, but it may contain invalid characters
                  let trackId = track.id.replace(/[{}]/g, '')
                  if (!on) {
                    // Track removed, get rid of the stream and the rendering
                    let stream = localTracks[trackId]
                    if (stream) {
                      try {
                        let tracks = stream.getTracks()
                        for (let i in tracks) {
                          let mst = tracks[i]
                          if (mst) mst.stop()
                        }
                      } catch (e: any) {
                        if (janus.current.error) {
                          janus.current.error('Error removing track:', e)
                        }
                      }
                    }
                    if (track.kind === 'video') {
                      localVideos--
                    }
                    delete localTracks[trackId]
                    return
                  }
                  // If we're here, a new track was added
                  let stream = localTracks[trackId]
                  if (stream) {
                    // We've been here already
                    return
                  }
                  if (track.kind === 'audio') {
                    // We ignore local audio tracks, they'd generate echo anyway

                    stream = new MediaStream([track])

                    // Save the new audio stream to the store
                    store.dispatch.webrtc.updateLocalAudioStream(stream)
                  } else {
                    // New video track: create a stream out of it
                    localVideos++
                    stream = new MediaStream([track])

                    // Save the new video stream to the store
                    store.dispatch.webrtc.updateLocalVideoStream(stream)

                    localTracks[trackId] = stream
                    if (janus.current.debug) {
                      janus.current.debug('Created local stream:', stream)
                    }
                    const localVideoElement = store.getState().player.localVideo

                    if (
                      janus.current.attachMediaStream &&
                      localVideoElement &&
                      localVideoElement.current
                    ) {
                      janus.current.attachMediaStream(localVideoElement.current, stream)
                    }
                  }
                },
                onremotetrack: function (track, mid, on) {
                  if (janus.current.debug) {
                    janus.current.debug(
                      'Remote track (mid=' + mid + ') ' + (on ? 'added' : 'removed') + ':',
                      track,
                    )
                  }

                  // Stop the local audio element ringing
                  store.dispatch.player.stopAudioPlayer()

                  if (!on) {
                    // Track removed, get rid of the stream and the rendering
                    if (track.kind === 'video') {
                      remoteVideos--
                    }
                    delete remoteTracks[mid]

                    // Show remote video placeholder
                    dispatch.currentCall.updateCurrentCall({
                      showRemoteVideoPlaceHolder: true,
                    })

                    return
                  }

                  if (track.kind === 'audio') {
                    // New audio track: create a stream out of it, and use a hidden <audio> element
                    let stream = new MediaStream([track])
                    remoteTracks[mid] = stream
                    if (janus.current.debug) {
                      janus.current.debug('Created remote audio stream: ' + stream)
                    }
                    const remoteAudioElement = store.getState().player.remoteAudio

                    if (
                      remoteAudioElement &&
                      remoteAudioElement.current &&
                      janus.current.attachMediaStream
                    ) {
                      janus.current.attachMediaStream(remoteAudioElement.current, stream)

                      // Apply saved audio output device if available
                      const defaultAudioOutputDevice: any = getJSONItem('phone-island-audio-output-device')

                      if (defaultAudioOutputDevice?.deviceId) {
                        const applySavedDevice = async () => {
                          let targetDeviceId = defaultAudioOutputDevice.deviceId

                          // Check if the saved device is still available
                          if (targetDeviceId && targetDeviceId !== 'default') {
                            try {
                              const devices = await navigator.mediaDevices.enumerateDevices()
                              const audioOutputDevices = devices.filter(device => device.kind === 'audiooutput')
                              const deviceExists = audioOutputDevices.some(device => device.deviceId === targetDeviceId)

                              if (!deviceExists) {
                                console.warn(`Saved audio device ${targetDeviceId} no longer available, using default device`)
                                targetDeviceId = 'default'
                                // Update localStorage with the fallback
                                setJSONItem('phone-island-audio-output-device', { deviceId: 'default' })
                              }
                            } catch (err) {
                              console.warn('Error checking device availability, using default:', err)
                              targetDeviceId = 'default'
                            }
                          }

                          // Apply the device
                          if (!remoteAudioElement.current) {
                            console.warn('Remote audio element no longer available')
                            return
                          }

                          try {
                            await remoteAudioElement.current.setSinkId(targetDeviceId)
                            console.info('Audio output device applied successfully to new stream:', targetDeviceId)
                          } catch (err) {
                            console.warn('Failed to apply audio output device to new stream:', err)
                            // Final fallback to default if not already using it
                            if (targetDeviceId !== 'default' && remoteAudioElement.current) {
                              try {
                                await remoteAudioElement.current.setSinkId('default')
                                setJSONItem('phone-island-audio-output-device', { deviceId: 'default' })
                                console.info('Fallback to default device successful')
                              } catch (defaultErr) {
                                console.error('Even default device failed:', defaultErr)
                              }
                            }
                          }
                        }

                        applySavedDevice()
                      }
                    }
                    // Save the new audio stream to the store
                    store.dispatch.webrtc.updateRemoteAudioStream(stream)
                  } else {
                    // New video track: create a stream out of it
                    remoteVideos++
                    let stream = new MediaStream([track])

                    // Save the new video stream to the store
                    store.dispatch.webrtc.updateRemoteVideoStream(stream)

                    remoteTracks[mid] = stream
                    if (janus.current.debug) {
                      janus.current.debug('Created remote video stream:' + stream)
                    }
                    const largeRemoteVideoElement = store.getState().player.largeRemoteVideo
                    const smallRemoteVideoElement = store.getState().player.smallRemoteVideo

                    if (
                      janus.current.attachMediaStream &&
                      largeRemoteVideoElement &&
                      largeRemoteVideoElement.current
                    ) {
                      janus.current.attachMediaStream(largeRemoteVideoElement.current, stream)
                    }

                    if (
                      janus.current.attachMediaStream &&
                      smallRemoteVideoElement &&
                      smallRemoteVideoElement.current
                    ) {
                      janus.current.attachMediaStream(smallRemoteVideoElement.current, stream)

                      // Hide remote video placeholder
                      dispatch.currentCall.updateCurrentCall({
                        showRemoteVideoPlaceHolder: false,
                      })
                    }
                  }
                },
                oncleanup: function () {
                  if (janus.current.log) {
                    janus.current.log(' ::: janus Got a cleanup notification :::')
                  }
                },
              })
            }
          },
          error: (err: any) => {
            if (janus.current.log) janus.current.log('error', err)
            // Mark connection as stale due to network error
            console.warn('[JANUS-GUARD] Network error detected, marking connection as stale', {
              error: err,
              timestamp: new Date().toISOString()
            })
            connectionStale.current = true
            // Reset init flag on error so retry is possible
            isInitializing.current = false
            if (initTimeoutRef.current) {
              clearTimeout(initTimeoutRef.current)
              initTimeoutRef.current = null
            }

            // Check if there's an active call - if so, give ICE time to recover
            // WebRTC/ICE is resilient to brief network interruptions (WiFi roaming, etc.)
            const { sipcall: currentSipcall }: { sipcall: any } = store.getState().webrtc
            const { accepted, outgoing } = store.getState().currentCall
            const iceState = currentSipcall?.webrtcStuff?.pc?.iceConnectionState
            const hasActiveCall = accepted || outgoing || iceState === 'connected' || iceState === 'completed'

            if (hasActiveCall) {
              // Reclaim the session as soon as the network is back, before Janus
              // destroys it and the call with it
              startJanusReconnect()
              console.info('[JANUS-GUARD] Network error during active call - giving ICE grace period to recover', {
                iceState,
                accepted,
                outgoing,
                timestamp: new Date().toISOString()
              })
              // Don't set alert immediately - give 15 seconds for ICE to recover
              // Clear any existing grace timeout
              if (networkErrorGraceRef.current) {
                clearTimeout(networkErrorGraceRef.current)
              }
              networkErrorGraceRef.current = setTimeout(() => {
                // Check again if call is still active and ICE is disconnected
                const { sipcall: checkSipcall }: { sipcall: any } = store.getState().webrtc
                const checkIceState = checkSipcall?.webrtcStuff?.pc?.iceConnectionState
                const { accepted: stillAccepted, outgoing: stillOutgoing } = store.getState().currentCall
                const stillHasCall = stillAccepted || stillOutgoing

                const iceIsDown = checkIceState === 'disconnected' || checkIceState === 'failed' || !checkIceState
                if (stillHasCall && iceIsDown) {
                  console.warn('[JANUS-GUARD] ICE failed to recover after grace period - resetting call state and activating alert', {
                    checkIceState: checkIceState || 'undefined/null',
                    timestamp: new Date().toISOString()
                  })
                  // Reset call state since call is effectively dead (ICE disconnected/failed/destroyed)
                  // This allows App.tsx to proceed with reload instead of skipping it
                  store.dispatch.currentCall.reset()
                  dispatch.alerts.setAlert('webrtc_down')
                } else if (!stillHasCall) {
                  console.info('[JANUS-GUARD] Call ended during grace period - activating alert for reconnection', {
                    timestamp: new Date().toISOString()
                  })
                  dispatch.alerts.setAlert('webrtc_down')
                } else {
                  console.info('[JANUS-GUARD] ICE recovered during grace period - call preserved, Janus HTTP still stale', {
                    checkIceState,
                    connectionStale: connectionStale.current,
                    timestamp: new Date().toISOString()
                  })
                  // Keep connectionStale.current = true so hangup handler will force reload
                  // ICE recovered but Janus HTTP session is still dead
                }
                networkErrorGraceRef.current = null
              }, 15000) // 15 second grace period
            } else {
              // No active call - activate alert immediately
              dispatch.alerts.setAlert('webrtc_down')
            }
          },
          destroyed: () => {
            console.log('[JANUS-GUARD] Session destroyed, clearing janusInstance', {
              timestamp: new Date().toISOString()
            })
            // Reset init flag when session is destroyed
            isInitializing.current = false
            if (initTimeoutRef.current) {
              clearTimeout(initTimeoutRef.current)
              initTimeoutRef.current = null
            }
            // Set webrtc destroyed status and clear janusInstance
            dispatch.webrtc.updateWebRTC({
              destroyed: true,
              janusInstance: null,
            })
            // Only activate alert if we're NOT already doing a voluntary reload
            // Otherwise we create a reload loop
            if (!isReloading.current) {
              console.log('[JANUS-GUARD] Activating webrtc_down alert (not a voluntary reload)')
              dispatch.alerts.setAlert('webrtc_down')
            } else {
              console.log('[JANUS-GUARD] Skipping alert activation (voluntary reload in progress)')
            }
          },
        })
        // Set janus instance to the store
        console.log('[JANUS-GUARD] Saving janusInstance to Redux', {
          sessionId: janusInstance.getSessionId?.(),
          timestamp: new Date().toISOString()
        })
        dispatch.webrtc.updateWebRTC({
          janusInstance,
        })
      },
    })
  }, [janus.current])

  // Check audio and video permissions when default_device is loaded or changed
  useEffect(() => {
    const { default_device } = store.getState().currentUser
    if (default_device !== undefined) {
      checkMediaPermissions()
    }
  }, [store?.getState()?.currentUser?.default_device])

  const [isOnline, setIsOnline] = useState(navigator.onLine)
  const [connectionReturned, setConnectionReturned] = useState(false)
  const wasOfflineRef = useRef(false)

  useEffect(() => {
    // Event listeners for online/offline status
    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  // Reconnection management
  useEffect(() => {
    if (!isOnline) {
      console.log('Internet connection lost.')
      wasOfflineRef.current = true
      setConnectionReturned(false)
    } else if (wasOfflineRef.current) {
      console.log('Internet connection restored.')
      setConnectionReturned(true)
      wasOfflineRef.current = false
    }
  }, [isOnline])

  // Manage webrtc connections and events
  useEffect(() => {
    // Initializes the webrtc registration check interval
    function startWebrtcCheck() {
      const { CHECK_INTERVAL_TIME } = store.getState().webrtc
      if (!janusCheckInterval.current) {
        // Initialize the interval that check the webrtc
        janusCheckInterval.current = setInterval(
          () =>
            webrtcCheck(() => {
              // Do the register as callback of webrtc check
              register({ sipExten, sipSecret, sipHost, sipPort })
            }),
          CHECK_INTERVAL_TIME,
        )
      }
    }

    // Start webrtc initialization and handlers
    initWebRTC()
    // Start the check of webrtc activity
    startWebrtcCheck()

    return () => {
      // Unregister from janus
      unregister()
      // Stop Janus check interval
      clearInterval(janusCheckInterval.current)
      // Clear initialization timeout
      if (initTimeoutRef.current) {
        clearTimeout(initTimeoutRef.current)
        initTimeoutRef.current = null
      }
      // Clear network error grace timeout
      if (networkErrorGraceRef.current) {
        clearTimeout(networkErrorGraceRef.current)
        networkErrorGraceRef.current = null
      }
      // Stop any media recovery
      clearIceRestart()
      stopJanusReconnect()
    }
  }, [])

  // Manage reload events
  useEffect(() => {
    if (reload || connectionReturned) {
      // Check if WebRTC is actually disconnected using alerts (more reliable than registered/sipcall)
      const { data } = store.getState().alerts
      const { forceReload } = store.getState().island
      const { sipcall, janusInstance, jsepGlobal }: { sipcall: any; janusInstance: any; jsepGlobal: any } =
        store.getState().webrtc
      const { accepted, outgoing } = store.getState().currentCall

      // Check if there's an active call - if so, don't reload automatically
      // WebRTC/ICE is designed to recover from brief network interruptions.
      // A ringing incoming call counts as well, a reload would drop its JSEP
      const iceState = sipcall?.webrtcStuff?.pc?.iceConnectionState
      const hasActiveCall =
        accepted || outgoing || !!jsepGlobal || iceState === 'connected' || iceState === 'completed'

      // Only do full reload if webrtc_down alert is active OR force reload is requested OR connection just returned
      const isWebRTCDown = data.webrtc_down?.active || false

      // If connection returned or a reload is forced (alert reload icon) but there's an active call,
      // try to reconnect Janus HTTP without full reload: a full reload would hang up the call
      // This preserves ICE (audio) while restoring Janus signaling
      if ((connectionReturned || forceReload) && hasActiveCall) {
        const janusConnected = janusInstance?.isConnected?.()

        if (!janusConnected && janusInstance?.reconnect) {
          console.info('[JANUS-GUARD] Connection returned with active call but Janus HTTP is dead - attempting Janus reconnect', {
            iceState,
            sessionId: janusInstance?.getSessionId?.(),
            timestamp: new Date().toISOString()
          })

          janusInstance.reconnect({
            success: () => {
              console.info('[JANUS-GUARD] Janus HTTP reconnected successfully during active call (connectionReturned)', {
                sessionId: janusInstance?.getSessionId?.(),
                timestamp: new Date().toISOString()
              })
              connectionStale.current = false
              // The media path may be broken as well
              scheduleIceRestart(0)
              // Clear grace period timer since we successfully reconnected
              if (networkErrorGraceRef.current) {
                clearTimeout(networkErrorGraceRef.current)
                networkErrorGraceRef.current = null
              }
            },
            error: (error) => {
              console.error('[JANUS-GUARD] Janus reconnect failed during active call (connectionReturned)', {
                error,
                timestamp: new Date().toISOString()
              })
              connectionStale.current = true
            }
          })
        } else {
          console.info('[JANUS-GUARD] Connection returned but active call in progress - Janus still connected, no reload needed', {
            iceState,
            janusConnected,
            timestamp: new Date().toISOString()
          })
          // Restart ICE if the media path is down
          scheduleIceRestart(0)
        }

        // If this run was also driven by a reload request, complete the cycle
        // so App can reset the reload flag
        if (reload && reloadedCallback) reloadedCallback()
        setConnectionReturned(false)
        return
      }

      if (isWebRTCDown || forceReload || connectionReturned) {
        // Prevent concurrent reloads or interrupting an in-progress init
        if (isReloading.current || isInitializing.current) {
          console.log('[JANUS-GUARD] Reload or init already in progress, skipping', {
            isReloading: isReloading.current,
            isInitializing: isInitializing.current
          })
          // Complete the reload cycle anyway: without this callback the reload
          // flag in App stays true forever and both the automatic monitor and
          // the manual refresh button become no-ops
          if (reloadedCallback) reloadedCallback()
          return
        }

        isReloading.current = true

        // Clear any pending init timeout before starting reload
        if (initTimeoutRef.current) {
          clearTimeout(initTimeoutRef.current)
          initTimeoutRef.current = null
        }

        console.info(
          forceReload
            ? 'Force reload requested, performing full WebRTC reconnection'
            : connectionReturned
              ? 'Internet connection restored, performing full WebRTC reconnection'
              : 'WebRTC down detected (alert active), performing full reload'
        )
        // Reset force reload flag
        if (forceReload) {
          store.dispatch.island.setForceReload(false)
        }

        // Clear janusInstance and registered state from Redux to allow new session creation
        console.log('[JANUS-GUARD] Manual reload, clearing janusInstance and registered state', {
          timestamp: new Date().toISOString()
        })
        dispatch.webrtc.updateWebRTC({
          janusInstance: null,
          sipcall: null,
          registered: false,
          isDetached: false,
          jsepGlobal: null, // Also clear stale jsepGlobal
        })
        jsepGlobalTimestamp.current = null // Clear timestamp to match jsepGlobal
        // Unregister the WebRTC extension
        unregister()
        // Detach sipcall
        if (sipcall) sipcall.detach()
        // Destroy Janus session (use janusInstance from store, NOT janus.current which is the library!)
        if (janusInstance && janusInstance.destroy) {
          janusInstance.destroy({
            unload: true,
            notifyDestroyed: false,
            cleanupHandles: true,
          })
        }
        // Initialize a new Janus session immediately
        setTimeout(() => {
          initWebRTC()
          // Reset connection returned flag
          if (connectionReturned) {
            setConnectionReturned(false)
          }
          // Execute the reloaded callback
          if (reloadedCallback) reloadedCallback()
          // Reset reload flag and other state flags after completion
          setTimeout(() => {
            isReloading.current = false
            connectionStale.current = false
            wasFrozen.current = false
            lastInactivityDuration.current = 0
          }, 1000)
        }, 100)
      } else {
        console.info('WebRTC already connected (no alert active), skipping heavy reload')
        // Execute callback without reload
        if (reloadedCallback) reloadedCallback()
      }
    }
  }, [reload, connectionReturned])

  // Manage media devices (audio/video)
  useEffect(() => {
    const getMediaDevices = () => {
      if (navigator && navigator?.mediaDevices && navigator?.mediaDevices?.enumerateDevices) {
        navigator?.mediaDevices
          .enumerateDevices()
          .then((deviceInfos) => {
            dispatch.mediaDevices.updateMediaDevices(deviceInfos)
          })
          .catch((error) => {
            console.error('Error fetching devices:', error)
          })
      } else {
        console.warn('MediaDevices API not supported in this browser or context')
        dispatch.mediaDevices.updateMediaDevices([])
      }
    }
    getMediaDevices()

    if (navigator && navigator?.mediaDevices) {
      navigator?.mediaDevices?.addEventListener('devicechange', getMediaDevices)

      return () => {
        navigator?.mediaDevices?.removeEventListener('devicechange', getMediaDevices)
      }
    }
  }, [])

  // Detect page freeze/resume events (standby, browser freezing tab)
  useEffect(() => {
    const handleFreeze = () => {
      console.warn('[STANDBY-GUARD] Page frozen (standby or browser froze tab)', {
        timestamp: new Date().toISOString()
      })
      wasFrozen.current = true
    }

    const handleResume = () => {
      console.log('[STANDBY-GUARD] Page resumed from freeze', {
        timestamp: new Date().toISOString()
      })
      // wasFrozen flag will be checked on visibilitychange
    }

    document.addEventListener('freeze', handleFreeze)
    document.addEventListener('resume', handleResume)

    return () => {
      document.removeEventListener('freeze', handleFreeze)
      document.removeEventListener('resume', handleResume)
    }
  }, [])

  // Detect long standby periods and preemptively refresh WebRTC connection
  useEffect(() => {
    const handleVisibilityChange = () => {
      const now = Date.now()

      if (document.hidden) {
        // Tab going to background - track this
        wasHidden.current = true
        lastVisibilityChange.current = now
        console.log('[STANDBY-GUARD] Tab going to background', {
          timestamp: new Date().toISOString()
        })
      } else if (wasHidden.current) {
        // Tab returning to foreground after being hidden
        const timeHidden = now - lastVisibilityChange.current
        const threeMinutes = 3 * 60 * 1000 // 3 minutes - fallback threshold for throttling

        // Save this duration so initWebRTC can check it later
        lastInactivityDuration.current = timeHidden

        console.log('[STANDBY-GUARD] Tab returning to foreground', {
          timeHiddenMs: timeHidden,
          timeHiddenMinutes: Math.round(timeHidden / 60000),
          wasFrozen: wasFrozen.current,
          timestamp: new Date().toISOString()
        })

        const { registered, jsepGlobal, sipcall }: { registered: boolean; jsepGlobal: any; sipcall: any } = store.getState().webrtc
        const { outgoing: hasOutgoingCall } = store.getState().currentCall

        // Check if there's an active call (either incoming, outgoing, or in progress)
        const hasIncomingCall = !!jsepGlobal
        const hasActiveCall = sipcall?.webrtcStuff?.pc?.iceConnectionState === 'connected' ||
                               sipcall?.webrtcStuff?.pc?.iceConnectionState === 'completed'
        const hasAnyCall = hasIncomingCall || hasActiveCall || hasOutgoingCall

        // Check if we need to reload:
        // 1. Page was frozen (freeze event) - standby or browser froze tab, OR
        // 2. Connection is stale (network errors detected), OR
        // 3. Tab was throttled for >3 minutes without any call (preventive reload), OR
        // 4. Tab was throttled for >30 minutes ONLY if there's no call (incoming or active)
        const thirtyMinutes = 30 * 60 * 1000
        const wasThrottledShort = timeHidden > threeMinutes && !hasAnyCall // 3+ min without call
        // Only reload after 30+ min if no call at all (preserve both incoming and active calls!)
        const wasThrottledVeryLong = timeHidden > thirtyMinutes && !hasAnyCall
        const needsReload = wasFrozen.current || connectionStale.current || wasThrottledShort || wasThrottledVeryLong

        if (needsReload) {
          const reloadReason = wasFrozen.current
            ? 'frozen'
            : connectionStale.current
              ? 'stale connection'
              : wasThrottledVeryLong
                ? 'throttled >30min (session too old)'
                : 'throttled >3min'

          if (hasAnyCall) {
            const callType = hasActiveCall ? 'active call' : hasOutgoingCall ? 'outgoing call' : 'incoming call'
            console.warn(
              `[STANDBY-GUARD] Reload needed (${reloadReason}) but ${callType} in progress. ` +
              'Skipping reload to preserve call.',
              {
                wasFrozen: wasFrozen.current,
                connectionStale: connectionStale.current,
                wasThrottledShort,
                wasThrottledVeryLong,
                hasIncomingCall,
                hasOutgoingCall,
                hasActiveCall,
                timestamp: new Date().toISOString()
              }
            )
          } else {
            console.warn(
              `[STANDBY-GUARD] Reload needed (${reloadReason}), forcing reload`,
              {
                wasFrozen: wasFrozen.current,
                connectionStale: connectionStale.current,
                wasThrottledShort,
                wasThrottledVeryLong,
                timestamp: new Date().toISOString()
              }
            )
          }
        } else if (hasAnyCall) {
          // No freeze/throttling detected and there's a call - preserve it
          const callType = hasActiveCall ? 'active call' : hasOutgoingCall ? 'outgoing call' : 'incoming call'
          console.log(
            `[STANDBY-GUARD] Tab change without issues, ${callType} preserved`,
            {
              timeHiddenMinutes: Math.round(timeHidden / 60000),
              hasIncomingCall,
              hasOutgoingCall,
              hasActiveCall,
              timestamp: new Date().toISOString()
            }
          )
        }

        // Reload if page was frozen, connection is stale, or throttled too long
        // BUT NOT if there's an incoming or outgoing call (preserve call state)
        // Also don't reload if another init is already in progress
        const shouldReload = registered && !isReloading.current && !isInitializing.current && needsReload && !hasIncomingCall && !hasOutgoingCall

        if (shouldReload) {
          console.warn(
            '[STANDBY-GUARD] ⚠️ Reloading WebRTC',
            {
              timestamp: new Date().toISOString()
            }
          )

          // Trigger preventive reload
          isReloading.current = true

          // Clear any pending init timeout before starting reload
          if (initTimeoutRef.current) {
            clearTimeout(initTimeoutRef.current)
            initTimeoutRef.current = null
          }

          // Clear existing session
          const { janusInstance, sipcall: sipcallToDestroy }: { janusInstance: any; sipcall: any } = store.getState().webrtc
          // Unregister the WebRTC extension
          unregister()
          // Detach sipcall handle
          if (sipcallToDestroy) sipcallToDestroy.detach()
          // Destroy Janus session
          if (janusInstance && janusInstance.destroy) {
            janusInstance.destroy({
              unload: true,
              notifyDestroyed: false,
              cleanupHandles: true,
            })
          }

          // Clear state
          dispatch.webrtc.updateWebRTC({
            janusInstance: null,
            sipcall: null,
            registered: false,
            isDetached: false,
            jsepGlobal: null,
          })
          jsepGlobalTimestamp.current = null

          // Reinitialize after a short delay
          setTimeout(() => {
            initWebRTC()
            setTimeout(() => {
              isReloading.current = false
              // Reset flags after successful reload
              connectionStale.current = false
              wasFrozen.current = false
              lastInactivityDuration.current = 0 // Reset inactivity duration after reload
            }, 1000)
          }, 100)
        }

        // Reset flags
        wasHidden.current = false
        // Reset frozen flag even if we didn't reload (for next cycle)
        if (!shouldReload) {
          wasFrozen.current = false
          // Reset inactivity duration since we've handled the visibility change
          lastInactivityDuration.current = 0
        }
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [initWebRTC, dispatch])

  useEventListener('phone-island-attach', (data) => {
    console.log('[EVENT] phone-island-attach received, calling initWebRTC', {
      timestamp: new Date().toISOString()
    })
    initWebRTC()
    eventDispatch('phone-island-attached', {})
  })

  // Force WebRTC reload when socket reconnects after network change
  // This prevents stale Janus sessions that cause 469 "Unexpected ANSWER" errors
  // BUT if there's an active call, try to reconnect Janus HTTP without killing ICE
  useEventListener('phone-island-socket-reconnected', () => {
    const { sipcall, janusInstance, jsepGlobal }: { sipcall: any; janusInstance: any; jsepGlobal: any } =
      store.getState().webrtc
    const { accepted, outgoing } = store.getState().currentCall
    const iceState = sipcall?.webrtcStuff?.pc?.iceConnectionState
    // A ringing incoming call must be preserved too: a full reload would drop
    // its JSEP and the call could no longer be answered
    const hasIncomingCall = !!jsepGlobal
    const hasActiveCall =
      accepted || outgoing || hasIncomingCall || iceState === 'connected' || iceState === 'completed'
    const janusConnected = janusInstance?.isConnected?.()

    console.log('[EVENT] phone-island-socket-reconnected received', {
      hasActiveCall,
      hasIncomingCall,
      iceState,
      accepted,
      outgoing,
      janusConnected,
      timestamp: new Date().toISOString()
    })

    // If there's an active call and Janus HTTP is disconnected, try to reconnect without full reload
    if (hasActiveCall && !janusConnected && janusInstance?.reconnect) {
      console.info('[EVENT] Socket reconnected with active call but Janus HTTP is dead - attempting Janus reconnect', {
        iceState,
        sessionId: janusInstance?.getSessionId?.(),
        timestamp: new Date().toISOString()
      })

      janusInstance.reconnect({
        success: () => {
          console.info('[JANUS-GUARD] Janus HTTP reconnected successfully during active call', {
            sessionId: janusInstance?.getSessionId?.(),
            timestamp: new Date().toISOString()
          })
          // Reset stale flag since we reconnected
          connectionStale.current = false
          // The media path may be broken as well
          scheduleIceRestart(0)
          // Clear grace period timer since we successfully reconnected
          if (networkErrorGraceRef.current) {
            clearTimeout(networkErrorGraceRef.current)
            networkErrorGraceRef.current = null
          }
        },
        error: (error) => {
          console.error('[JANUS-GUARD] Janus reconnect failed during active call', {
            error,
            timestamp: new Date().toISOString()
          })
          // Mark connection as stale so we reload after call ends
          connectionStale.current = true
        }
      })
      return
    }

    // If there's an active call and Janus is connected, clear grace period and do nothing
    if (hasActiveCall && janusConnected) {
      console.info('[EVENT] Socket reconnected with active call, Janus HTTP still connected - no action needed', {
        iceState,
        timestamp: new Date().toISOString()
      })
      // Clear grace period timer since Janus is already connected
      if (networkErrorGraceRef.current) {
        clearTimeout(networkErrorGraceRef.current)
        networkErrorGraceRef.current = null
      }
      // Janus signaling is fine, but the media path can be down after a network change
      scheduleIceRestart(0)
      return
    }

    // No call at all (jsepGlobal is empty here) - proceed with reload to ensure clean state
    // Trigger reload via connectionReturned (forceReload not needed - connectionReturned already triggers reload)
    setConnectionReturned(true)
  })

  /**
   * Event listner for phone-island-call-transfer event
   */
  useEventListener('phone-island-call-transfer', (data) => {
    const transferNumber = data?.to
    dispatch.island.toggleIsOpen(true)
    handleAttendedTransfer(transferNumber)
    eventDispatch('phone-island-call-transfer-opened', {})
  })

  async function handleAttendedTransfer(number: string) {
    // Send attended transfer message
    const transferringMessageSent = await attendedTransfer(number)
    if (transferringMessageSent) {
      // Set transferring and disable pause
      dispatch.currentCall.updateCurrentCall({
        transferring: true,
        paused: false,
      })
      // Play the remote audio element
      dispatch.player.playRemoteAudio()
    }
  }

  return <>{children}</>
}
