// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { FC, useEffect, useRef } from 'react'
import { useSelector } from 'react-redux'
import { RootState } from '../store'
import { eventDispatch } from '../utils'
import {
  answerIncomingCall,
  hangupAllExtensions,
  hangupByUser,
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
import { AudioDeviceLike, chooseHeadsets } from '../lib/headset/selection'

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
  // as the red button of the island
  hangup: hangupByUser,
  // as the button of the island that refuses an incoming call
  reject: hangupAllExtensions,
  mute: muteCurrentCall,
  unmute: unmuteCurrentCall,
  hold: pauseCurrentCall,
  unhold: unpauseCurrentCall,
}

function loadDeviceId(key: string): string | null {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null')?.deviceId || null
  } catch {
    return null
  }
}

// the audio devices and the ones chosen for the calls: tell which headset is in use
async function loadAudio() {
  let devices: AudioDeviceLike[] = []
  try {
    devices = (await navigator.mediaDevices?.enumerateDevices()) ?? []
  } catch {
    // without the list every headset is used
  }
  return {
    devices,
    selected: {
      input: loadDeviceId('phone-island-audio-input-device'),
      output: loadDeviceId('phone-island-audio-output-device'),
    },
  }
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
export const HeadsetEvents: FC<{ sipExten?: string }> = ({ sipExten }) => {
  const { incoming, accepted, outgoing, muted, paused } = useSelector(
    (state: RootState) => state.currentCall,
  )
  const device = useSelector((state: RootState) => state.currentUser.default_device)
  // the headset follows the calls whose audio is in this page: the main device is
  // the extension this island registered with. The CTI and NethLink are both open
  // with the same main device, and only one of them must react to a button
  const hasAudioHere =
    (device?.type === 'webrtc' || device?.type === 'nethlink') &&
    Boolean(sipExten) &&
    (device?.id || device?.exten) === sipExten
  const call = useRef<CallState>({ ringing: false, active: false, muted: false, held: false })
  const controls = useRef(new Map<HidDeviceLike, HeadsetCallControl>())
  // takes the headsets from another tab of the same site: set by the effect below
  const claim = useRef<() => void>(() => {})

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
    // the call is in this tab: the headsets belong here, whichever tab has them
    if (call.current.active) claim.current()
  }, [incoming, accepted, outgoing, muted, paused, hasAudioHere])

  useEffect(() => {
    let enabled = loadEnabled()
    let unmounted = false
    // set while this page is the one that uses the headsets
    let release: (() => void) | null = null
    let holding = false
    let waiting = false
    let watched: Hid | undefined
    // the page is not allowed to use HID devices, for example in an iframe
    // without allow="hid": asking again gives the same answer
    let blocked = false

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

    const onConnect = () => attachAllowed()
    const onDisconnect = (e: Event) => {
      detach((e as any).device)
      // a headset left aside is used when the one in use is unplugged
      attachAllowed()
    }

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

    // among the devices the page is already allowed to use, the ones that
    // belong to the audio of the calls: see chooseHeadsets
    const attachAllowed = async () => {
      if (blocked) return
      try {
        const allowed = ((await watch()?.getDevices()) ?? []).filter((device) =>
          HeadsetCallControl.supports(device),
        )
        const audio = await loadAudio()
        if (!enabled || !holding) return
        const chosen = chooseHeadsets(allowed, audio.devices, audio.selected)
        Array.from(controls.current.keys())
          .filter((device) => chosen.indexOf(device) === -1)
          .forEach(detach)
        await Promise.all(chosen.map(attach))
      } catch (e) {
        blocked = (e as Error)?.name === 'SecurityError'
        console.warn('[headset] unable to list the devices', e)
      }
    }

    const hold = (resolve: () => void) => {
      if (!enabled || unmounted || holding) return resolve()
      holding = true
      release = resolve
      attachAllowed()
    }

    // another tab took the headsets: wait for them again
    const onLockLost = () => {
      if (!holding) return
      stop()
      start()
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
      locks
        .request(
          LOCK_NAME,
          () =>
            new Promise<void>((resolve) => {
              waiting = false
              hold(resolve)
            }),
        )
        .catch(onLockLost)
    }

    // the first tab that asks has the headsets, but a call can be made from
    // another one: the tab with the call takes them
    claim.current = () => {
      const locks = (navigator as any).locks
      if (!enabled || holding || unmounted || !getHid() || !locks) return
      locks
        .request(LOCK_NAME, { steal: true }, () => new Promise<void>((resolve) => hold(resolve)))
        .catch(onLockLost)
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
        await watch()?.requestDevice({ filters: TELEPHONY_FILTER })
        if (holding) await attachAllowed()
        else start()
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

    // another microphone or speaker chosen, or an audio device plugged in
    const onAudioChange = () => {
      if (holding) attachAllowed()
    }

    const listeners: [string, (e: Event) => void][] = [
      ['phone-island-headset-connect', onConnectRequest],
      ['phone-island-headset-disconnect', onDisconnectRequest],
      ['phone-island-headset-enabled-change', onEnabledChange],
      ['phone-island-headset-status', notify],
      ['focus', onFocus],
      ['phone-island-audio-input-changed', onAudioChange],
      ['phone-island-audio-output-changed', onAudioChange],
    ]
    listeners.forEach(([name, listener]) => window.addEventListener(name, listener))
    navigator.mediaDevices?.addEventListener?.('devicechange', onAudioChange)
    start()
    notify()

    return () => {
      unmounted = true
      claim.current = () => {}
      navigator.mediaDevices?.removeEventListener?.('devicechange', onAudioChange)
      listeners.forEach(([name, listener]) => window.removeEventListener(name, listener))
      watched?.removeEventListener('connect', onConnect)
      watched?.removeEventListener('disconnect', onDisconnect)
      stop()
    }
  }, [])

  return null
}
