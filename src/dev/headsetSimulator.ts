// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * DEV-ONLY simulator of a headset with call controls.
 *
 * Plugs a fake HID headset (see src/lib/headset/fakeHeadset.ts) and shows a panel
 * with its buttons and the leds the phone island writes to it, so the call controls
 * can be tried without hardware.
 *
 * It is part of the `npm run dev` harness, and it can be built as a single script to
 * paste in the console of any page that embeds the phone island:
 *   npx esbuild src/dev/headsetSimulator.ts --bundle --format=iife --outfile=headset-simulator.js
 */

import {
  FakeHeadsetButton,
  FakeHeadsetProfile,
  installFakeHeadset,
} from '../lib/headset/fakeHeadset'

const PANEL_ID = 'pi-dev-headset-panel'

export function showHeadsetSimulator() {
  if (typeof window === 'undefined' || document.getElementById(PANEL_ID)) return
  const fake = installFakeHeadset()
  let connected: string[] = []
  let lastAction = '-'

  const panel = document.createElement('div')
  panel.id = PANEL_ID
  panel.style.cssText =
    'position:fixed;bottom:16px;right:16px;z-index:2147483647;background:#111827;' +
    'color:#f9fafb;font:12px/1.4 sans-serif;padding:12px;border-radius:10px;' +
    'box-shadow:0 6px 24px rgba(0,0,0,.4);width:270px;'
  document.body.appendChild(panel)

  const led = (label: string, on?: boolean) =>
    `<span style="padding:1px 5px;border-radius:4px;background:${
      on ? '#16a34a' : '#374151'
    }">${label}</span>`
  const button = (action: string, label: string, disabled = false) =>
    `<button data-action="${action}" ${
      disabled ? 'disabled' : ''
    } style="flex:1;padding:4px 6px;border:0;border-radius:6px;font:inherit;cursor:pointer;background:#e5e7eb;color:#111827;opacity:${
      disabled ? 0.4 : 1
    }">${label}</button>`

  const render = () => {
    const headset = fake.headset
    const used = headset ? connected.includes(headset.productName) : false
    panel.innerHTML = `
      <div data-drag="1" style="display:flex;justify-content:space-between;font-weight:600;margin-bottom:8px;cursor:move;user-select:none">
        <span data-drag="1">DEV · Headset simulator</span>
        <span data-action="close" style="cursor:pointer">✕</span>
      </div>
      <div style="display:flex;gap:6px;margin-bottom:6px">
        ${button('plug-absolute', 'Plug (absolute)')}
        ${button('plug-relative', 'Plug (relative)')}
        ${button('unplug', 'Unplug', !headset)}
      </div>
      <div style="display:flex;gap:6px;margin-bottom:8px">
        ${button('connect', 'Connect to the phone island', !headset || used)}
      </div>
      <div style="display:flex;gap:6px;margin-bottom:8px">
        ${(['hook', 'mute', 'flash', 'reject'] as FakeHeadsetButton[])
          .map((b) => button(`press-${b}`, b, !headset))
          .join('')}
      </div>
      <div style="display:flex;gap:4px;margin-bottom:6px">
        ${led('off-hook', headset?.leds.offHook)}
        ${led('ring', headset?.leds.ring)}
        ${led('mute', headset?.leds.mute)}
        ${led('hold', headset?.leds.hold)}
      </div>
      <div>${
        headset
          ? `${headset.profile} hook switch · ${
              used ? 'used by the phone island' : 'not connected'
            }`
          : 'not plugged'
      }</div>
      <div>last action: ${lastAction}</div>
    `
  }

  // dragged by its title, not to cover the page under test
  let grab: { x: number; y: number } | null = null
  panel.addEventListener('pointerdown', (e) => {
    if (!(e.target as HTMLElement).dataset?.drag) return
    const box = panel.getBoundingClientRect()
    grab = { x: e.clientX - box.left, y: e.clientY - box.top }
    e.preventDefault()
  })
  window.addEventListener('pointermove', (e) => {
    if (!grab) return
    const left = Math.min(Math.max(0, e.clientX - grab.x), window.innerWidth - panel.offsetWidth)
    const top = Math.min(Math.max(0, e.clientY - grab.y), window.innerHeight - panel.offsetHeight)
    panel.style.left = `${left}px`
    panel.style.top = `${top}px`
    panel.style.right = 'auto'
    panel.style.bottom = 'auto'
  })
  window.addEventListener('pointerup', () => {
    grab = null
  })

  panel.addEventListener('click', (e) => {
    const action = (e.target as HTMLElement).dataset?.action
    if (!action) return
    if (action === 'close') {
      fake.unplug()
      panel.remove()
    } else if (action.startsWith('plug-')) {
      fake.plug(action.replace('plug-', '') as FakeHeadsetProfile)
    } else if (action === 'unplug') {
      fake.unplug()
    } else if (action === 'connect') {
      // what the page does from its own "connect a headset" button
      window.dispatchEvent(new CustomEvent('phone-island-headset-connect', { detail: {} }))
    } else if (action.startsWith('press-')) {
      const pressed = action.replace('press-', '') as FakeHeadsetButton
      lastAction = pressed
      fake.press(pressed)
    }
    render()
  })

  fake.onChange = render
  window.addEventListener('phone-island-headset-changed', (e) => {
    connected = ((e as CustomEvent).detail?.devices ?? []).map((d: { name: string }) => d.name)
    render()
  })
  render()
  window.dispatchEvent(new CustomEvent('phone-island-headset-status', { detail: {} }))
}

// pasted in a console as a single script: window.phoneIslandHeadsetSimulator() opens the panel
if (typeof window !== 'undefined') {
  ;(window as any).phoneIslandHeadsetSimulator = showHeadsetSimulator
}
