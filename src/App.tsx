import React, {
  useState,
  useEffect,
  forwardRef,
  useImperativeHandle,
  useRef,
  useSyncExternalStore,
} from 'react'
import { Events, Socket, WebRTC, Island, RestAPI } from './components'
import { LocalIdentity } from './components/LocalIdentity'
import { Provider } from 'react-redux'
import { store, downloadStoresAsJSON } from './store'
import { Base64 } from 'js-base64'
import wakeUpWorker from './workers/wake_up'
import { initI18n } from './lib/i18n'

// Enable cookie sending for cross-origin requests when behind the support proxy
if (typeof window !== 'undefined' && window.location.hostname.includes('.support.my.')) {
  const originalFetch = window.fetch
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    return originalFetch(input, { credentials: 'include', ...init })
  }
}

import {
  useEventListener,
  eventDispatch,
  setJSONItem,
  getJSONItem,
  dispatchSummaryReady,
  dispatchSummaryNotReady,
} from './utils'
import { detach } from './lib/webrtc/messages'
import { checkDarkTheme, setTheme } from './lib/darkTheme'
import { changeOperatorStatus } from './services/user'
import { getParamUrl } from './services/user'
import { isEmpty } from './utils/genericFunctions/isEmpty'
import { checkInternetConnection } from './utils/genericFunctions/checkConnection'
import { isBackCallActive } from './utils/genericFunctions/isBackCallVisible'
import { isFromTrunk } from './lib/user/extensions'
import { callNumber } from './lib/phone/call'
import type { AlertsPresentation } from './models/alerts'

interface PhoneIslandProps {
  dataConfig: string
  showAlways?: boolean
  uaType: string
  urlParamWithEvent?: boolean
  sipOnly?: boolean
  displayName?: string
  alertsPresentation?: AlertsPresentation
}

interface DeviceInputOutputTypes {
  deviceId: string
}

export interface PhoneIslandRef {
  reset: () => void
}

const PhoneIslandComponent = forwardRef<PhoneIslandRef, PhoneIslandProps>(
  (
    {
      dataConfig,
      showAlways = false,
      uaType,
      urlParamWithEvent = false,
      sipOnly = false,
      displayName,
      alertsPresentation = 'island',
    }: PhoneIslandProps,
    ref,
  ) => {
    const CONFIG: string[] = Base64.atob(dataConfig || '').split(':')
    const HOST_NAME: string = CONFIG[0]
    const USERNAME: string = CONFIG[1]
    const AUTH_TOKEN: string = CONFIG[2]
    const SIP_EXTEN: string = CONFIG[3]
    const SIP_SECRET: string = CONFIG[4]
    const SIP_HOST: string = CONFIG[5]
    const SIP_PORT: string = CONFIG[6]

    // Initialize the state to manage the reload events
    const [reload, setReload] = useState<boolean>(false)
    const [reloadedWebRTC, setReloadedWebRTC] = useState<boolean>(false)
    const [reloadedSocket, setReloadedSocket] = useState<boolean>(false)

    // Cooldown to prevent reload loop when network is down
    const lastReloadTime = useRef<number>(0)
    const RELOAD_COOLDOWN = 10 * 1000 // 10 seconds between reload attempts
    const activeTranscriptionUniqueIdRef = useRef<string | null>(null)
    const activeTranscriptionLinkedIdRef = useRef<string | null>(null)

    // Expose reset method via imperativeHandle
    useImperativeHandle(
      ref,
      () => ({
        reset: () => {
          console.info('PhoneIsland: Performing full component reset')
          setReload(true)
        },
      }),
      [],
    )

    useEffect(() => {
      store.dispatch.alerts.setPresentation(alertsPresentation)
    }, [alertsPresentation])

    // Keepalive system to maintain tab active without heavy reload
  useEffect(() => {
    let lastActiveTime = Date.now()
    const INACTIVITY_THRESHOLD = 5 * 60 * 1000 // 5 minutes

    // Handle visibility change (tab becomes visible/hidden)
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        const now = Date.now()
        const timeSinceLastActive = now - lastActiveTime
        // Trigger emergency stop ringtone after 2 seconds when tab becomes active again
        setTimeout(() => {
            eventDispatch('phone-island-emergency-stop-ringtone', {})
          }, 2000)

        // Only reload if tab was hidden for more than threshold
        if (timeSinceLastActive > INACTIVITY_THRESHOLD) {
          console.info('Tab inactive for long period, performing soft reconnection')
          setReload(true)
        }
        lastActiveTime = now
      }
    }

    // Lightweight worker for keepalive ping
    const worker = new Worker(wakeUpWorker, { type: 'module' })
    worker.onmessage = (event: MessageEvent<string>) => {
      if (event.data === 'ping') {
        // Simple ping to keep tab active - no action needed
        lastActiveTime = Date.now()
      }
    }

    // Listen for visibility changes
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      worker.terminate()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  useEffect(() => {
    if (reloadedSocket && reloadedWebRTC) {
      setReload(false)
      setReloadedWebRTC(false)
      setReloadedSocket(false)
      store.dispatch.island.setForceReload(false)
    }
  }, [reloadedSocket, reloadedWebRTC])

  // Failsafe: if a reload cycle never completes (a reload effect returning
  // without calling its reloaded callback), reload would stay true forever,
  // making both the automatic monitor and the manual refresh button no-ops
  useEffect(() => {
    if (!reload) return
    const failsafe = setTimeout(() => {
      console.warn('Reload cycle did not complete within 30s, resetting reload state')
      setReload(false)
      setReloadedWebRTC(false)
      setReloadedSocket(false)
      store.dispatch.island.setForceReload(false)
    }, 30000)
    return () => clearTimeout(failsafe)
  }, [reload])

  // Monitor alerts and trigger automatic reload when webrtc_down becomes active.
  // socket_down is not a trigger anymore: the socket recovers by itself
  // (socket.io reconnection with backoff, health watchdog in Socket), while a
  // reload here reconnected the socket a second time for the same outage.
  // Socket and WebRTC recover independently
  useEffect(() => {
    const checkInterval = setInterval(() => {
      const { data } = store.getState().alerts
      const isWebRTCDown = data.webrtc_down?.active || false
      const now = Date.now()
      const timeSinceLastReload = now - lastReloadTime.current

      // Check if there's an active call - if so, don't reload automatically
      // WebRTC/ICE is designed to recover from brief network interruptions
      const { sipcall }: { sipcall: any } = store.getState().webrtc
      const { accepted, outgoing } = store.getState().currentCall
      const iceState = sipcall?.webrtcStuff?.pc?.iceConnectionState
      const hasActiveCall = accepted || outgoing || iceState === 'connected' || iceState === 'completed'

      // If the alert is active and we're not already reloading and cooldown has passed
      // Don't trigger reload if we're completely offline - wait for network to come back
      // Don't trigger reload if there's an active call - let ICE try to recover
      const isOnline = navigator.onLine
      if (isWebRTCDown && !reload && timeSinceLastReload > RELOAD_COOLDOWN && isOnline) {
        if (hasActiveCall) {
          console.info('Alert detected but active call in progress - skipping automatic reload to let ICE recover', {
            timeSinceLastReload: Math.round(timeSinceLastReload / 1000) + 's',
            isWebRTCDown,
            iceState,
            accepted,
            outgoing
          })
          // Don't reload - let ICE try to recover the call
          return
        }
        console.info('Alert detected (webrtc_down), triggering automatic reload', {
          timeSinceLastReload: Math.round(timeSinceLastReload / 1000) + 's',
          isWebRTCDown,
        })
        lastReloadTime.current = now
        setReload(true)
      }
    }, 1000) // Check every second

    return () => clearInterval(checkInterval)
  }, [reload])

  useEventListener('phone-island-expand', () => {
    store.dispatch.island.toggleIsOpen(true)
    eventDispatch('phone-island-expanded', {})
  })
  useEventListener('phone-island-compress', () => {
    store.dispatch.island.toggleIsOpen(false)
    eventDispatch('phone-island-compressed', {})
  })

  useEventListener('phone-island-call-keypad-close', () => {
    store.dispatch.island.setIslandView('call')
    eventDispatch('phone-island-call-keypad-closed', {})
  })
  useEventListener('phone-island-call-transfer-close', () => {
    store.dispatch.island.setIslandView('call')
    eventDispatch('phone-island-call-transfer-closed', {})
  })
  useEventListener('phone-island-recording-close', () => {
    store.dispatch.island.setIslandView(null)
    eventDispatch('phone-island-recording-closed', {})
  })
  useEventListener('phone-island-audio-player-close', () => {
    store.dispatch.island.setIslandView(null)
    eventDispatch('phone-island-audio-player-closed', {})
  })

  useEventListener('phone-island-emergency-stop-ringtone', () => {
    const { view } = store.getState().island

    // If phone-island is active (view is not null), don't stop the ringtone
    if (view !== null) {
      console.log('Phone island is active, ringtone stop ignored')
      return
    }

    // Phone-island is not active (view is null), force stop ringtone
    console.warn('Emergency stop ringtone triggered - phone island inactive')
    store.dispatch.player.emergencyStopAudioPlayer()
    eventDispatch('phone-island-emergency-stop-ringtone-completed', {})
  })

  useEventListener('phone-island-detach', (data) => {
    detach()
    store.dispatch.webrtc.updateWebRTC({
      sipcall: null,
      registered: false,
      isDetached: true,
      jsepGlobal: null,
    })
    store.dispatch.webrtc.updateRemoteAudioStream(null)
    store.dispatch.webrtc.updateLocalAudioStream(null)
    store.dispatch.webrtc.updateLocalVideoStream(null)
    store.dispatch.webrtc.updateRemoteVideoStream(null)
    eventDispatch('phone-island-detached', {})
  })

  useEventListener('phone-island-reload-component', (data: any) => {
    if (data?.force) {
      store.dispatch.island.setForceReload(true)
    }
    setReload(true)
  })

  useEventListener('phone-island-audio-input-change', async (data: DeviceInputOutputTypes) => {
    let targetDeviceId = data.deviceId

    // Check if the requested device is available
    if (targetDeviceId && targetDeviceId !== 'default') {
      const isAvailable = await isAudioInputDeviceAvailable(targetDeviceId)

      if (!isAvailable) {
        console.warn(
          `Audio input device ${targetDeviceId} not available, falling back to default device`,
        )
        targetDeviceId = await getDefaultAudioInputDevice()
      }
    }

    // Save the final device choice
    setJSONItem('phone-island-audio-input-device', { deviceId: targetDeviceId })
    eventDispatch('phone-island-audio-input-changed', {})

    if (targetDeviceId !== data.deviceId) {
      console.info(
        `Audio input device changed from ${data.deviceId} to ${targetDeviceId} (fallback)`,
      )
    }
  })

  useEventListener('phone-island-video-input-change', async (data: DeviceInputOutputTypes) => {
    let targetDeviceId = data.deviceId

    // Check if the requested device is available
    if (targetDeviceId && targetDeviceId !== 'default') {
      const isAvailable = await isVideoInputDeviceAvailable(targetDeviceId)

      if (!isAvailable) {
        console.warn(
          `Video input device ${targetDeviceId} not available, falling back to default device`,
        )
        targetDeviceId = await getDefaultVideoInputDevice()
      }
    }

    // Save the final device choice
    setJSONItem('phone-island-video-input-device', { deviceId: targetDeviceId })
    eventDispatch('phone-island-video-input-changed', {})

    if (targetDeviceId !== data.deviceId) {
      console.info(
        `Video input device changed from ${data.deviceId} to ${targetDeviceId} (fallback)`,
      )
    }
  })

  const [firstRender, setFirstRender] = useState(true)
  const [firstAudioOutputInit, setFirstAudioOutputInit] = useState(true)
  const [paramUrlInitialized, setParamUrlInitialized] = useState(false)
  const fetchReady = useSyncExternalStore(
    store.subscribe,
    () => store.getState().fetchDefaults.fetchReady || false,
  )

  // Initialize application on first render
  useEffect(() => {
    if (firstRender) {
      // Initialize i18n
      initI18n()
      setFirstRender(false)
    }
  }, [firstRender])

  useEffect(() => {
    const initParamUrl = async () => {
      try {
        const paramUrlResponse: any = await getParamUrl()
        const url = paramUrlResponse?.url || ''
        const isValid = url && url.trim() !== ''

        store.dispatch.paramUrl.setParamUrl({
          url,
          onlyQueues: paramUrlResponse?.only_queues || false,
          hasValidUrl: isValid,
        })
      } catch (error) {
        console.warn('Non-blocking param URL fetch failed:', error)
        store.dispatch.paramUrl.setParamUrl({
          url: '',
          onlyQueues: false,
          hasValidUrl: false,
        })
      }
    }

    if (!fetchReady || paramUrlInitialized || sipOnly) {
      return
    }

    setParamUrlInitialized(true)
    initParamUrl()
  }, [fetchReady, paramUrlInitialized])

  // Helper function to check if an audio output device is available
  const isAudioOutputDeviceAvailable = async (deviceId: string): Promise<boolean> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return false
      }

      const devices = await navigator.mediaDevices.enumerateDevices()
      const audioOutputDevices = devices.filter((device) => device.kind === 'audiooutput')

      return audioOutputDevices.some((device) => device.deviceId === deviceId)
    } catch (err) {
      console.warn('Error checking device availability:', err)
      return false
    }
  }

  // Helper function to get default audio output device
  const getDefaultAudioOutputDevice = async (): Promise<string> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return 'default'
      }

      const devices = await navigator.mediaDevices.enumerateDevices()
      const audioOutputDevices = devices.filter((device) => device.kind === 'audiooutput')

      // Find the default device (usually has deviceId 'default' or is the first one)
      const defaultDevice =
        audioOutputDevices.find(
          (device) => device.deviceId === 'default' || device.deviceId === '',
        ) || audioOutputDevices[0]

      return defaultDevice ? defaultDevice.deviceId : 'default'
    } catch (err) {
      console.warn('Error getting default device:', err)
      return 'default'
    }
  }

  // Helper function to check if an audio input device is available
  const isAudioInputDeviceAvailable = async (deviceId: string): Promise<boolean> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return false
      }

      const devices = await navigator.mediaDevices.enumerateDevices()
      const audioInputDevices = devices.filter((device) => device.kind === 'audioinput')

      return audioInputDevices.some((device) => device.deviceId === deviceId)
    } catch (err) {
      console.warn('Error checking audio input device availability:', err)
      return false
    }
  }

  // Helper function to get default audio input device
  const getDefaultAudioInputDevice = async (): Promise<string> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return 'default'
      }

      const devices = await navigator.mediaDevices.enumerateDevices()
      const audioInputDevices = devices.filter((device) => device.kind === 'audioinput')

      // Find the default device (usually has deviceId 'default' or is the first one)
      const defaultDevice =
        audioInputDevices.find(
          (device) => device.deviceId === 'default' || device.deviceId === '',
        ) || audioInputDevices[0]

      return defaultDevice ? defaultDevice.deviceId : 'default'
    } catch (err) {
      console.warn('Error getting default audio input device:', err)
      return 'default'
    }
  }

  // Helper function to check if a video input device is available
  const isVideoInputDeviceAvailable = async (deviceId: string): Promise<boolean> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return false
      }

      const devices = await navigator.mediaDevices.enumerateDevices()
      const videoInputDevices = devices.filter((device) => device.kind === 'videoinput')

      return videoInputDevices.some((device) => device.deviceId === deviceId)
    } catch (err) {
      console.warn('Error checking video input device availability:', err)
      return false
    }
  }

  // Helper function to get default video input device
  const getDefaultVideoInputDevice = async (): Promise<string> => {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return 'default'
      }

      const devices = await navigator.mediaDevices.enumerateDevices()
      const videoInputDevices = devices.filter((device) => device.kind === 'videoinput')

      // Find the default device (usually has deviceId 'default' or is the first one)
      const defaultDevice =
        videoInputDevices.find(
          (device) => device.deviceId === 'default' || device.deviceId === '',
        ) || videoInputDevices[0]

      return defaultDevice ? defaultDevice.deviceId : 'default'
    } catch (err) {
      console.warn('Error getting default video input device:', err)
      return 'default'
    }
  }

  useEventListener('phone-island-audio-output-change', (data: DeviceInputOutputTypes) => {
    const trySetSinkId = async () => {
      const remoteAudioElement: any = store.getState().player.remoteAudio

      if (!remoteAudioElement?.current) {
        console.warn('Remote audio element not available')
        return
      }

      let targetDeviceId = data.deviceId

      // Check if the requested device is available
      if (targetDeviceId && targetDeviceId !== 'default') {
        const isAvailable = await isAudioOutputDeviceAvailable(targetDeviceId)

        if (!isAvailable) {
          console.warn(
            `Audio output device ${targetDeviceId} not available, falling back to default device`,
          )
          targetDeviceId = await getDefaultAudioOutputDevice()

          // Update localStorage with the fallback device
          setJSONItem('phone-island-audio-output-device', { deviceId: targetDeviceId })
        }
      }

      try {
        // Try to set sink ID directly first (works if audio element is already active)
        await remoteAudioElement.current.setSinkId(targetDeviceId)
        console.info('Default audio output device changed successfully!')

        // Save device to localStorage
        setJSONItem('phone-island-audio-output-device', { deviceId: targetDeviceId })
        eventDispatch('phone-island-audio-output-changed', {})
      } catch (err) {
        console.log('Direct setSinkId failed, trying with temporary stream:', err)

        try {
          // Create a temporary silent audio stream to activate the audio element
          const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)()
          const oscillator = audioContext.createOscillator()
          const gainNode = audioContext.createGain()

          // Create silent audio
          oscillator.frequency.setValueAtTime(440, audioContext.currentTime)
          gainNode.gain.setValueAtTime(0, audioContext.currentTime) // Silent

          oscillator.connect(gainNode)

          // Get MediaStream from audio context
          const destination = audioContext.createMediaStreamDestination()
          gainNode.connect(destination)

          // Set the stream to the audio element
          remoteAudioElement.current.srcObject = destination.stream

          // Start the oscillator
          oscillator.start()

          // Try setSinkId again after a short delay
          setTimeout(async () => {
            try {
              await remoteAudioElement.current.setSinkId(targetDeviceId)
              console.info(
                'Default audio output device changed successfully with temporary stream!',
              )

              // Clean up temporary stream
              oscillator.stop()
              audioContext.close()
              remoteAudioElement.current.srcObject = null

              // Save device to localStorage
              setJSONItem('phone-island-audio-output-device', { deviceId: targetDeviceId })
              eventDispatch('phone-island-audio-output-changed', {})
            } catch (finalErr) {
              console.error('Final setSinkId attempt failed:', finalErr)

              // Clean up on failure
              oscillator.stop()
              audioContext.close()
              remoteAudioElement.current.srcObject = null

              // If original device failed and we're not already using default, try default
              if (targetDeviceId !== 'default') {
                console.log('Trying fallback to default device')
                try {
                  await remoteAudioElement.current.setSinkId('default')
                  setJSONItem('phone-island-audio-output-device', { deviceId: 'default' })
                  console.info('Fallback to default audio device successful')
                } catch (defaultErr) {
                  console.error('Even default device failed:', defaultErr)
                }
              }

              // Save device preference anyway for future calls
              setJSONItem('phone-island-audio-output-device', { deviceId: targetDeviceId })
              eventDispatch('phone-island-audio-output-changed', {})
            }
          }, 100)
        } catch (streamErr) {
          console.error('Failed to create temporary audio stream:', streamErr)

          // Final fallback: try default device
          if (targetDeviceId !== 'default') {
            try {
              await remoteAudioElement.current.setSinkId('default')
              setJSONItem('phone-island-audio-output-device', { deviceId: 'default' })
              console.info('Emergency fallback to default audio device successful')
            } catch (defaultErr) {
              console.error('Emergency fallback to default device failed:', defaultErr)
              setJSONItem('phone-island-audio-output-device', { deviceId: targetDeviceId })
            }
          } else {
            setJSONItem('phone-island-audio-output-device', { deviceId: targetDeviceId })
          }

          eventDispatch('phone-island-audio-output-changed', {})
        }
      }
    }

    trySetSinkId()
  })

  // Listen for the operator status change
  useEventListener('phone-island-presence-change', (data: any) => {
    changeOperatorStatus(data)
    eventDispatch('phone-island-presence-changed', {})
  })

  useEventListener('phone-island-view-changed', (data) => {
    const viewType = data?.viewType
    store.dispatch.island.setIslandView(viewType)
  })

  const remoteAudioElement: any = store.getState().player.remoteAudio

  //get output device from localstorage
  useEffect(() => {
    if (firstAudioOutputInit && remoteAudioElement) {
      const defaultAudioOutputDevice: any = getJSONItem(
        `phone-island-audio-output-device`,
      )?.deviceId
      eventDispatch('phone-island-audio-output-change', {
        deviceId: defaultAudioOutputDevice,
      })
      setFirstAudioOutputInit(false)
    }
  }, [firstAudioOutputInit, remoteAudioElement])

  useEffect(() => {
    checkDarkTheme()
  }, [])

  useEventListener('phone-island-theme-change', (data: any) => {
    setTheme(data?.selectedTheme)
  })

  useEventListener('phone-island-default-device-change', (data) => {
    store.dispatch.currentUser.updateCurrentDefaultDevice(data?.deviceInformationObject)
    eventDispatch('phone-island-default-device-changed', {})
  })

  useEventListener('phone-island-alert', (data: any) => {
    store.dispatch.alerts.setAlert(data.toString())
  })

  // Ringtone management events
  useEventListener('phone-island-ringing-tone-list', () => {
    const ringtones = store.getState().ringtones.availableRingtones
    const ringtoneList = ringtones.map((r) => ({
      name: r.name,
      displayName: r.displayName,
      base64Audio: r.base64Audio,
    }))
    eventDispatch('phone-island-ringing-tone-list-response', { ringtones: ringtoneList })
  })

  useEventListener('phone-island-ringing-tone-select', (data: { name: string }) => {
    if (data?.name) {
      // Save to localStorage
      setJSONItem('phone-island-selected-ringtone', { value: data.name })
      // Update store
      store.dispatch.ringtones.setSelectedRingtone(data.name)
      eventDispatch('phone-island-ringing-tone-selected', { name: data.name })
    }
  })

  useEventListener('phone-island-ringing-tone-output', (data: { deviceId: string }) => {
    if (data?.deviceId) {
      // Save to localStorage
      setJSONItem('phone-island-ringtone-output-device', { value: data.deviceId })
      // Update store
      store.dispatch.ringtones.setOutputDeviceId(data.deviceId)
      eventDispatch('phone-island-ringing-tone-output-changed', { deviceId: data.deviceId })
    }
  })

  // Load ringtone preferences from localStorage on mount
  useEffect(() => {
    const savedRingtone = getJSONItem('phone-island-selected-ringtone')
    const savedOutputDevice = getJSONItem('phone-island-ringtone-output-device')

    if (savedRingtone?.value) {
      store.dispatch.ringtones.setSelectedRingtone(savedRingtone.value)
    }
    if (savedOutputDevice?.value) {
      store.dispatch.ringtones.setOutputDeviceId(savedOutputDevice.value)
    }
  }, [])

  // Manually check if internet connection is enabled or not
  useEventListener('phone-island-check-connection', () => {
    checkInternetConnection().then((internetIsActive) => {
      if (internetIsActive) {
        store.dispatch.alerts.setInternetOffline(false)
        eventDispatch('phone-island-internet-connected', {})
      } else {
        store.dispatch.alerts.setInternetOffline(true)
        eventDispatch('phone-island-internet-disconnected', {})
      }
    })
  })

  // Check internet connection every 5 seconds
  useEffect(() => {
    const intervalId = setInterval(() => {
      checkInternetConnection().then((internetIsActive) => {
        if (internetIsActive) {
          store.dispatch.alerts.setInternetOffline(false)
          eventDispatch('phone-island-internet-connected', {})
        } else {
          store.dispatch.alerts.setInternetOffline(true)
          eventDispatch('phone-island-internet-disconnected', {})
        }
      })
    }, 5000)

    return () => clearInterval(intervalId)
  }, [])

  useEventListener('phone-island-main-presence', (data: any) => {
    const currentUsernameInformation: any = store.getState().currentUser?.username
    const currentUserObject: any = store.getState().currentUser
    let mainPresenceValueBeforeUpdate = currentUserObject?.mainPresence
    if (
      currentUsernameInformation !== undefined &&
      currentUsernameInformation !== '' &&
      !isEmpty(data[currentUsernameInformation]) &&
      data[currentUsernameInformation]?.mainPresence !== undefined
    ) {
      let newMainPresenceValue = data[currentUsernameInformation]?.mainPresence
      store.dispatch.currentUser.updateMainPresence(data[currentUsernameInformation]?.mainPresence)
      let mainPresenceValueAfterUpdate = newMainPresenceValue
      if (mainPresenceValueAfterUpdate === 'online' && mainPresenceValueBeforeUpdate !== 'online') {
        eventDispatch('phone-island-call-ended', {})
      }
    }
  })

  useEventListener('phone-island-call-status', () => {
    const callInformation = store.getState().currentCall
    console.log('Call status debug informations: ', callInformation)
  })

  const openParameterizedUrl = (callerNum: any, callerName: any, called: any, uniqueId: any, automatic?: any) => {
    const paramUrlInfo = store.getState().paramUrl

    if (!paramUrlInfo?.hasValidUrl) {
      return
    }

    const paramUrl = paramUrlInfo.url || ''

    if (!paramUrl) {
      return
    }

    const { urlOpened } = store.getState().island
    const openParamUrlType = paramUrlInfo.openParamUrlType

    if (urlOpened && openParamUrlType !== 'button') {
      return
    }

    let processedUrl = paramUrl

    if (processedUrl.includes('$CALLER_NUMBER') && callerNum) {
      processedUrl = processedUrl.replace(/\$CALLER_NUMBER/g, encodeURIComponent(callerNum))
    }
    if (processedUrl.includes('$CALLER_NAME') && callerName) {
      processedUrl = processedUrl.replace(/\$CALLER_NAME/g, encodeURIComponent(callerName))
    }
    if (processedUrl.includes('$UNIQUEID') && uniqueId) {
      processedUrl = processedUrl.replace(/\$UNIQUEID/g, encodeURIComponent(uniqueId))
    }
    if (processedUrl.includes('$CALLED') && called) {
      processedUrl = processedUrl.replace(/\$CALLED/g, encodeURIComponent(called))
    }
    if (processedUrl.includes('{phone}') && callerNum) {
      processedUrl = processedUrl.replace(/\{phone\}/g, encodeURIComponent(callerNum))
    }

    const formattedUrl = processedUrl.startsWith('http') ? processedUrl : `https://${processedUrl}`

    if (uaType !== 'mobile' && !urlParamWithEvent && automatic) {
      const newWindow = window.open('about:blank', '_blank')
      if (newWindow) {
        newWindow.location.href = formattedUrl
        store.dispatch.island.setUrlOpened(true)
      }
    } else {
      eventDispatch('phone-island-url-parameter-opened-external', { formattedUrl })
    }
  }

  useEventListener('phone-island-already-opened-external-page', () => {
    store.dispatch.island.setUrlOpened(true)
  })

  useEventListener('phone-island-url-parameter-opened', (data) => {
    const paramUrlInfo = store.getState().paramUrl

    if (!paramUrlInfo.hasValidUrl) {
      return
    }

    const { urlOpened } = store.getState().island
    if (urlOpened) {
      return
    }

    const onlyQueues = paramUrlInfo.onlyQueues || false
    const throughTrunk = isFromTrunk(data?.counterpartNum)
    store.dispatch.paramUrl.setThroughTrunk(throughTrunk)

    // Calculate automatic flag: false when desktop with nethlink device, true otherwise
    const { default_device } = store.getState().currentUser
    const automatic = !(uaType === 'desktop' && default_device?.type === 'nethlink')

    if (data?.direction === 'in') {
      if (onlyQueues === true && data?.throughQueue === true) {
        openParameterizedUrl(
          data?.counterpartNum,
          data?.counterpartName,
          data?.owner,
          data?.linkedId,
          automatic,
        )
      } else if (onlyQueues === false && (throughTrunk === true || data?.throughQueue === true)) {
        openParameterizedUrl(
          data?.counterpartNum,
          data?.counterpartName,
          data?.owner,
          data?.linkedId,
          automatic,
        )
      }
    }
  })

  useEventListener('phone-island-user-status', () => {
    const userInformation = store.getState().currentUser
    console.log('User status debug informations: ', userInformation)
  })

  useEventListener('phone-island-all-users-status', () => {
    const allUsersInformation = store.getState().users
    console.log('Users status debug informations: ', allUsersInformation)
  })

  useEventListener('phone-island-status', () => {
    const phoneIslandInformation = store.getState().island
    console.log('Phone island status debug informations: ', phoneIslandInformation)
  })

  useEventListener('phone-island-webrtc-status', () => {
    const webrtcInformation = store.getState().webrtc
    console.log('Webrtc status debug informations: ', webrtcInformation)
  })

  useEventListener('phone-island-player-status', () => {
    const playerInformation = store.getState().player
    console.log('Player status debug informations: ', playerInformation)
  })

  useEventListener('phone-island-conference-status', () => {
    const conferenceInformation = store.getState().conference
    console.log('Webrtc status debug informations: ', conferenceInformation)
  })

  useEventListener('phone-island-streaming-status', () => {
    const streamingInformation = store.getState().streaming
    console.log('Streaming status debug informations: ', streamingInformation)
  })

  useEventListener('phone-island-paramurl-status', () => {
    const paramurl = store.getState().paramUrl
    console.log('Paramurl status debug informations: ', paramurl)
  })

  useEventListener('phone-island-queue-status', () => {
    const queueInformation = store.getState().queue
    console.log('Queue status debug informations: ', queueInformation)
  })

  useEventListener('phone-island-player-force-stop', () => {
    store.dispatch.player.reset()
    console.log('Audio player is interrupted')
  })

  // Download all stores as JSON file - for debugging and backup
  useEventListener('phone-island-stores-download', () => {
    downloadStoresAsJSON()
    eventDispatch('phone-island-stores-downloaded', {})
  })

  useEventListener('phone-island-sideview-open', () => {
    store.dispatch.island.toggleSideViewVisible(true)
    store.dispatch.island.setUrlOpened(false)
    eventDispatch('phone-island-sideview-opened', {})
  })

  useEventListener('phone-island-sideview-close', () => {
    store.dispatch.island.toggleSideViewVisible(false)
    eventDispatch('phone-island-sideview-closed', {})
  })

  useEventListener('phone-island-transcription-close', () => {
    store.dispatch.island.toggleTranscriptionViewVisible(false)
    if (activeTranscriptionUniqueIdRef.current || activeTranscriptionLinkedIdRef.current) {
      eventDispatch('phone-island-stop-transcription', {
        uniqueid: activeTranscriptionUniqueIdRef.current,
        linkedid: activeTranscriptionLinkedIdRef.current,
      })
      activeTranscriptionUniqueIdRef.current = null
      activeTranscriptionLinkedIdRef.current = null
    }
    eventDispatch('phone-island-transcription-closed', {})
  })

  useEventListener('phone-island-transcription-open', (data: { linkedid?: string; uniqueid?: string }) => {
    const linkedid = data?.linkedid
    const uniqueid = data?.uniqueid
    if (!linkedid && !uniqueid) {
      return
    }
    activeTranscriptionLinkedIdRef.current = linkedid || null
    activeTranscriptionUniqueIdRef.current = uniqueid || null
    eventDispatch('phone-island-start-transcription', {
      linkedid,
      uniqueid,
    })
    store.dispatch.island.toggleTranscriptionViewVisible(true)
    eventDispatch('phone-island-transcription-opened', {})
  })

  useEventListener('phone-island-init-audio', () => {
    // Check if there's an active call - don't interrupt it with audio warm-up
    const { accepted, incoming, outgoing, incomingWebRTC, incomingSocket } = store.getState().currentCall
    const hasActiveCall = accepted || incoming || outgoing || incomingWebRTC || incomingSocket

    if (hasActiveCall) {
      console.log('[AUDIO-WARMUP] Skipping audio warm-up: active call in progress')
      return
    }

    // Validate SIP_HOST before attempting call
    if (!SIP_HOST || typeof SIP_HOST !== 'string' || SIP_HOST.length === 0) {
      console.warn('[AUDIO-WARMUP] Skipping audio warm-up: SIP_HOST not available', { SIP_HOST })
      return
    }

    const { featureCodes } = store.getState().currentUser
    const audioTestCode = featureCodes?.audio_test
    // Always fallback to *41 if audio_test is not available
    const codeToCall = (audioTestCode && typeof audioTestCode === 'string' && audioTestCode.length > 0)
      ? audioTestCode
      : '*41'

    console.log('[AUDIO-WARMUP] Starting audio warm-up test call', { codeToCall, SIP_HOST })
    callNumber(codeToCall, SIP_HOST)
  })

  useEventListener('phone-island-transcription-toggle', () => {
    const { transcriptionViewIsVisible } = store.getState().island
    const newState = !transcriptionViewIsVisible
    store.dispatch.island.toggleTranscriptionViewVisible(newState)
    eventDispatch(
      newState ? 'phone-island-transcription-opened' : 'phone-island-transcription-closed',
      {},
    )
  })

  // Check if call summary/transcription exists
  useEventListener(
    'phone-island-summary-call-check',
    async (data: { linkedid?: string; uniqueid?: string; linkedId?: string; uniqueId?: string }) => {
      const linkedid = data?.linkedid || data?.linkedId
      const uniqueid = data?.uniqueid || data?.uniqueId
      if (!linkedid) {
        return
      }

      if (!uniqueid) {
        return
      }

      const { isActive, usersList, conferenceStartedFrom } = store.getState().conference
      const { name, username } = store.getState().currentUser
      const isUserInConference =
        isActive &&
        (conferenceStartedFrom === username ||
          (!!usersList && Object.values(usersList).some((user: any) => user.name === name)))

      if (isUserInConference) {
        return
      }

      await new Promise(resolve => setTimeout(resolve, 1000))

      try {
        const { checkSummaryCall } = await import('./services/user')
        await checkSummaryCall(uniqueid, linkedid)
        dispatchSummaryReady({
          linkedid,
          uniqueid,
          source: 'check',
        })
      } catch (error: any) {
        // 204 means summary not present yet - not an error, just not ready
        if (error?.status === 204) {
          dispatchSummaryNotReady({
            linkedid,
            uniqueid,
            source: 'check',
          })
        }
      }
    },
  )

  // Watch for call summary/transcription notifications
  useEventListener(
    'phone-island-call-summary-notify',
    async (data: { linkedid?: string; uniqueid?: string }) => {
      const linkedid = data?.linkedid
      const uniqueid = data?.uniqueid

      if (!linkedid) {
        return
      }

      if (!uniqueid) {
        return
      }

      try {
        const { watchSummaryCall } = await import('./services/user')
        await watchSummaryCall(linkedid, uniqueid)

        eventDispatch('phone-island-summary-call-notified', {
          linkedid,
          uniqueid,
        })
      } catch {
        return
      }
    },
  )

  useEventListener('phone-island-size-change', (data: any) => {
    const { sideViewIsVisible, transcriptionViewIsVisible, actionsExpanded } =
      store.getState().island

    // Get current dimensions from data
    const { sizeInformation } = data
    // A closed island stays 0x0, without the extra rows below
    const isClosed =
      parseFloat(sizeInformation?.width) === 0 && parseFloat(sizeInformation?.height) === 0

    // // Calculate extra row dimension ( side view and back call )
    const updatedSizeInformation = {
      ...sizeInformation,
      right: sideViewIsVisible && !isClosed ? '42px' : '0px',
      top: isBackCallActive() && !isClosed ? '40px' : '0px',
      bottomTranscription: isClosed
        ? '0px'
        : transcriptionViewIsVisible && actionsExpanded
          ? '335px'
          : transcriptionViewIsVisible && !actionsExpanded
          ? '330px'
          : '0px',
    }
    eventDispatch('phone-island-size-changed', { sizes: updatedSizeInformation })
  })

  // Listen for the call end event and set the island size to 0
  useEventListener('phone-island-call-ended', () => {
    const { mainPresence } = store.getState().currentUser
    if (mainPresence === 'online') {
      const sizeInformation: any = {
        width: '0px',
        height: '0px',
      }
      eventDispatch('phone-island-size-change', { sizeInformation })
      eventDispatch('phone-island-sideview-close', {})
      store.dispatch.island.handleResetIslandStore()
      store.dispatch.paramUrl.setThroughTrunk(false)
    }
  })

  useEventListener('phone-island-conference-list-open', () => {
    store.dispatch.island.toggleConferenceList(true)
    eventDispatch('phone-island-conference-list-opened', {})
  })

  useEventListener('phone-island-alert-removed', (data) => {
    // Get current alerts status
    const { activeAlertsCount } = store.getState().alerts.status
    const { view, previousView } = store.getState().island
    const { isActive } = store.getState().conference
    const alertsData = store.getState().alerts.data
    const currentCall = store.getState().currentCall
    const { incoming, outgoing, accepted } = currentCall

    // Check if alert type was provided
    const alertType = data?.type

    // Check if user is in a call
    const isInCall =
      currentCall.incoming ||
      currentCall.outgoing ||
      currentCall.accepted ||
      currentCall.conversationId !== ''

    // Determine if the island should remain visible
    const shouldKeepVisible =
      incoming ||
      outgoing ||
      accepted ||
      activeAlertsCount > 0 ||
      view === 'player' ||
      view === 'recorder' ||
      view === 'physicalPhoneRecorder' ||
      (view === 'waitingConference' && isActive) ||
      (view === 'transfer' && isActive) ||
      (view === 'settings' && isActive) ||
      (view === 'settings' && (previousView === 'recorder' || previousView === 'player')) ||
      (view === 'operatorBusy' && !isActive)

    // Reset the island store only if:
    // 1. The island should not remain visible
    // 2. No more active alerts
    // 3. The specific alert is not active anymore
    // 4. User is not currently in a call
    if (
      !shouldKeepVisible &&
      activeAlertsCount === 0 &&
      (!alertType || (alertsData[alertType] && !alertsData[alertType].active)) &&
      !isInCall
    ) {
      const sizeInformation: any = {
        width: '0px',
        height: '0px',
      }
      eventDispatch('phone-island-size-change', { sizeInformation })
      eventDispatch('phone-island-sideview-close', {})
      store.dispatch.island.handleResetIslandStore()
    }
  })

  useEventListener('phone-island-conference-list-close', () => {
    store.dispatch.island.toggleConferenceList(false)
    eventDispatch('phone-island-conference-list-closed', {})
  })

  // Listen for conversations updates to handle 'answered' preference for parameterized URL
  useEventListener('phone-island-conversations', (data: any) => {
    // Get the current username (first key in the data object)
    const username = Object.keys(data)[0]
    const currentUsernameInformation: any = store.getState().currentUser?.username

    if (username === currentUsernameInformation) {
      const conversations = data[username].conversations
      const paramUrlInfo = store.getState().paramUrl
      const { urlOpened } = store.getState().island

      // Only proceed if URL is valid and not already opened
      if (!paramUrlInfo.hasValidUrl || urlOpened) {
        return
      }

      // Check if the openParamUrlType is set to 'answered'
      if (paramUrlInfo.openParamUrlType === 'answered') {
        // Check if there are any conversations
        if (conversations && Object.keys(conversations).length > 0) {
          // Get the first conversation (usually there's only one active call)
          const convId = Object.keys(conversations)[0]
          const conv = conversations[convId]
          const { default_device } = store.getState().currentUser
          const automatic = !(uaType === 'desktop' && default_device?.type === 'nethlink')

          // Check conditions: must be connected and incoming
          if (conv?.connected && conv?.direction === 'in') {
            const onlyQueues = paramUrlInfo.onlyQueues || false
            const calculatedThroughTrunk = isFromTrunk(conv.counterpartNum)
            // Update throughTrunk in paramUrl store
            store.dispatch.paramUrl.setThroughTrunk(calculatedThroughTrunk)

            // Check queue conditions based on preferences
            if (onlyQueues === true && conv?.throughQueue === true) {
              // Open URL only for queue calls when onlyQueues is true
              openParameterizedUrl(
                conv.counterpartNum,
                conv.counterpartName,
                conv.owner,
                conv.uniqueId,
                automatic
              )
            } else if (
              onlyQueues === false &&
              (calculatedThroughTrunk === true || conv?.throughQueue === true)
            ) {
              // Open URL for both trunk and queue calls when onlyQueues is false
              openParameterizedUrl(
                conv.counterpartNum,
                conv.counterpartName,
                conv.owner,
                conv.uniqueId,
                automatic
              )
            }
          }
        }
      }
    }
  })

  return (
    <>
      <Provider store={store}>
        {sipOnly && SIP_EXTEN && SIP_EXTEN.trim() !== '' ? (
          <WebRTC
            hostName={HOST_NAME}
            sipExten={SIP_EXTEN}
            sipSecret={SIP_SECRET}
            sipHost={SIP_HOST}
            sipPort={SIP_PORT}
            reload={reload}
            reloadedCallback={() => {
              setReloadedSocket(true)
              setReloadedWebRTC(true)
            }}
            uaType={uaType}
            sipOnly
          >
            <LocalIdentity sipExten={SIP_EXTEN} displayName={displayName}>
              <Events sipHost={SIP_HOST}>
                <Island showAlways={showAlways} uaType={uaType} />
              </Events>
            </LocalIdentity>
          </WebRTC>
        ) : SIP_EXTEN && SIP_EXTEN.trim() !== '' ? (
          // Full stack with WebRTC when SIP extension is provided
          <WebRTC
            hostName={HOST_NAME}
            sipExten={SIP_EXTEN}
            sipSecret={SIP_SECRET}
            sipHost={SIP_HOST}
            sipPort={SIP_PORT}
            reload={reload}
            reloadedCallback={() => setReloadedWebRTC(true)}
            uaType={uaType}
          >
            <RestAPI hostName={HOST_NAME} username={USERNAME} authToken={AUTH_TOKEN}>
              <Socket
                hostName={HOST_NAME}
                username={USERNAME}
                authToken={AUTH_TOKEN}
                reload={reload}
                reloadedCallback={() => setReloadedSocket(true)}
                uaType={uaType}
              >
                <Events sipHost={SIP_HOST} sipExten={SIP_EXTEN}>
                  <Island showAlways={showAlways} uaType={uaType} />
                </Events>
              </Socket>
            </RestAPI>
          </WebRTC>
        ) : (
          // Minimal stack without WebRTC when no SIP extension
          <RestAPI hostName={HOST_NAME} username={USERNAME} authToken={AUTH_TOKEN}>
            <Socket
              hostName={HOST_NAME}
              username={USERNAME}
              authToken={AUTH_TOKEN}
              reload={reload}
              reloadedCallback={() => {
                setReloadedSocket(true)
                setReloadedWebRTC(true)
              }}
              uaType={uaType}
            >
              <Events sipHost={SIP_HOST}>
                <Island showAlways={showAlways} uaType={uaType} />
              </Events>
            </Socket>
          </RestAPI>
        )}
      </Provider>
    </>
  )
})

PhoneIslandComponent.displayName = 'PhoneIslandComponent'

export const PhoneIsland = forwardRef<PhoneIslandRef, PhoneIslandProps>(
  (props, ref) => <PhoneIslandComponent {...props} ref={ref} />,
)

PhoneIsland.displayName = 'PhoneIsland'
