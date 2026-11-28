// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { FC, useEffect, useRef } from 'react'
import { useSelector } from 'react-redux'
import { RootState } from '../store'
import { eventDispatch } from '../utils'
import {
  answerIncomingCall,
  hangupAllExtensions,
  hangupCurrentCall,
  muteCurrentCall,
  pauseCurrentCall,
  unmuteCurrentCall,
  unpauseCurrentCall,
} from '../lib/phone/call'
import {
  CallState,
  HeadsetAction,
  HeadsetCallControl,
  HidDeviceLike,
} from '../lib/headset/hidTelephony'

// { enabled: boolean }, the call controls of the headsets are used unless turned off
const STORAGE_KEY = 'phone-island-headset-control'
// one page at a time uses the headset: with more tabs of the same site, a press
// of a button would otherwise reach every tab
const LOCK_NAME = 'phone-island-headset'
const TELEPHONY_FILTER = [{ usagePage: 0x0b }]

type Hid = EventTarget & {
  getDevices(): Promise<HidDeviceLike[]>
  requestDevice(options: { filters: { usagePage: number }[] }): Promise<HidDeviceLike[]>
}

const ACTIONS: Record<HeadsetAction, () => void> = {
  answer: answerIncomingCall,
  hangup: hangupCurrentCall,
  // as the button of the island that refuses an incoming call
  reject: hangupAllExtensions,
  mute: muteCurrentCall,
  unmute: unmuteCurrentCall,
  hold: pauseCurrentCall,
  unhold: unpauseCurrentCall,
}

function loadEnabled(): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
    return saved?.enabled !== false
  } catch {
    return true
  }
}

/**
 * Call controls of the headsets (answer, end, mute, hold) over WebHID.
 *
 * Listens to:
 * - phone-island-headset-connect: asks the user for a headset, from a click (browsers)
 * - phone-island-headset-disconnect: releases the headsets and forgets them
 * - phone-island-headset-enabled-change { enabled }: turns the feature on or off
 * - phone-island-headset-status: asks for a phone-island-headset-changed
 * Dispatches phone-island-headset-changed { supported, enabled, devices }.
 */
export const HeadsetEvents: FC = () => {
  const { incoming, accepted, outgoing, muted, paused } = useSelector(
    (state: RootState) => state.currentCall,
  )
  const deviceType = useSelector((state: RootState) => state.currentUser.default_device?.type)
  // the headset follows the calls whose audio is in this page
  const hasAudioHere = deviceType === 'webrtc' || deviceType === 'nethlink'
  const call = useRef<CallState>({ ringing: false, active: false, muted: false, held: false })
  const controls = useRef(new Map<HidDeviceLike, HeadsetCallControl>())

  useEffect(() => {
    call.current = hasAudioHere
      ? {
          ringing: Boolean(incoming && !accepted),
          active: Boolean(accepted || outgoing),
          muted: Boolean(muted),
          held: Boolean(paused),
        }
      : { ringing: false, active: false, muted: false, held: false }
    controls.current.forEach((control) => control.setCallState(call.current))
  }, [incoming, accepted, outgoing, muted, paused, hasAudioHere])

  useEffect(() => {
    let enabled = loadEnabled()
    let unmounted = false
    // set while this page is the one that uses the headsets
    let release: (() => void) | null = null
    let holding = false
    let waiting = false
    let watched: Hid | undefined

    const getHid = () => (navigator as any).hid as Hid | undefined

    const notify = () => {
      eventDispatch('phone-island-headset-changed', {
        supported: Boolean(getHid()),
        enabled,
        devices: Array.from(controls.current.keys(), (device) => ({
          name: device.productName,
          vendorId: device.vendorId,
          productId: device.productId,
        })),
      })
    }

    const attach = async (device: HidDeviceLike) => {
      if (!enabled || !holding || controls.current.has(device)) return
      if (!HeadsetCallControl.supports(device)) return
      const control = new HeadsetCallControl(
        device,
        (action) => {
          console.info('[headset]', device.productName, action)
          ACTIONS[action]()
        },
        (...args) => console.debug('[headset]', device.productName, ...args),
      )
      controls.current.set(device, control)
      try {
        await control.start()
        control.setCallState(call.current)
        console.info('[headset] connected', device.productName)
      } catch (e) {
        controls.current.delete(device)
        console.warn('[headset] unable to open', device.productName, e)
      }
      notify()
    }

    const detach = (device: HidDeviceLike) => {
      const control = controls.current.get(device)
      if (!control) return
      controls.current.delete(device)
      control.stop().catch(() => {})
      console.info('[headset] disconnected', device.productName)
      notify()
    }

    const onConnect = (e: Event) => attach((e as any).device)
    const onDisconnect = (e: Event) => detach((e as any).device)

    // navigator.hid is read when needed: a test can replace it after the start
    const watch = () => {
      const hid = getHid()
      if (hid === watched) return hid
      watched?.removeEventListener('connect', onConnect)
      watched?.removeEventListener('disconnect', onDisconnect)
      watched = hid
      hid?.addEventListener('connect', onConnect)
      hid?.addEventListener('disconnect', onDisconnect)
      return hid
    }

    // the devices the page is already allowed to use
    const attachAllowed = async () => {
      try {
        const devices = (await watch()?.getDevices()) ?? []
        await Promise.all(devices.map(attach))
      } catch (e) {
        console.warn('[headset] unable to list the devices', e)
      }
    }

    const start = () => {
      if (!enabled || holding || waiting || !getHid()) return
      const locks = (navigator as any).locks
      if (!locks) {
        holding = true
        attachAllowed()
        return
      }
      waiting = true
      locks.request(
        LOCK_NAME,
        () =>
          new Promise<void>((resolve) => {
            waiting = false
            if (!enabled || unmounted) return resolve()
            holding = true
            release = resolve
            attachAllowed()
          }),
      )
    }

    const stop = () => {
      Array.from(controls.current.keys()).forEach(detach)
      holding = false
      release?.()
      release = null
    }

    const onConnectRequest = async () => {
      enabled = true
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ enabled }))
      try {
        // in a browser this opens the chooser, and must come from a click
        const devices = (await watch()?.requestDevice({ filters: TELEPHONY_FILTER })) ?? []
        start()
        await Promise.all(devices.map(attach))
      } catch (e) {
        console.warn('[headset] no device chosen', e)
      }
      notify()
    }

    const onDisconnectRequest = () => {
      const devices = Array.from(controls.current.keys())
      devices.forEach(detach)
      devices.forEach((device) => device.forget?.().catch(() => {}))
      notify()
    }

    const onEnabledChange = (e: Event) => {
      enabled = (e as CustomEvent).detail?.enabled !== false
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ enabled }))
      if (enabled) start()
      else stop()
      notify()
    }

    // a headset allowed from another tab is found when the page is used again
    const onFocus = () => {
      if (holding) attachAllowed()
    }

    const listeners: [string, (e: Event) => void][] = [
      ['phone-island-headset-connect', onConnectRequest],
      ['phone-island-headset-disconnect', onDisconnectRequest],
      ['phone-island-headset-enabled-change', onEnabledChange],
      ['phone-island-headset-status', notify],
      ['focus', onFocus],
    ]
    listeners.forEach(([name, listener]) => window.addEventListener(name, listener))
    start()
    notify()

    return () => {
      unmounted = true
      listeners.forEach(([name, listener]) => window.removeEventListener(name, listener))
      watched?.removeEventListener('connect', onConnect)
      watched?.removeEventListener('disconnect', onDisconnect)
      stop()
    }
  }, [])

  return null
}
