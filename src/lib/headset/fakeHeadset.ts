// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

// A headset that exists only in memory, for development and tests: it has the shape of a
// WebHID device and behaves like a headset with call controls, so the whole path
// from a button to the call can be tried without hardware.
//
// Its reports follow the HID Usage Tables, they are not copied from a real model:
// a real headset can differ (report layout, absolute or relative buttons, timing).
import { HidCollectionInfo, HidDeviceLike, USAGE } from './hidTelephony'

// 'absolute': the hook switch report carries the position (on-hook, off-hook)
// 'relative': the hook switch report carries a press of the button
export type FakeHeadsetProfile = 'absolute' | 'relative'
export type FakeHeadsetButton = 'hook' | 'mute' | 'flash' | 'reject'
export type FakeHeadsetLeds = {
  offHook: boolean
  ring: boolean
  mute: boolean
  hold: boolean
}

const INPUT_REPORT = 2
const OUTPUT_REPORT = 3
// bit of each button in the input report, and of each led in the output report
const BUTTON_BIT: Record<FakeHeadsetButton, number> = {
  hook: 0,
  mute: 1,
  flash: 2,
  reject: 3,
}
const LED_BIT: Record<keyof FakeHeadsetLeds, number> = {
  offHook: 0,
  mute: 1,
  ring: 2,
  hold: 3,
}

export class FakeHeadset implements HidDeviceLike {
  // not a subclass of EventTarget: the build targets ES5, where a native class cannot be extended
  private target = new EventTarget()
  opened = false
  vendorId = 0xffff
  productId = 0x0001
  productName: string
  collections: HidCollectionInfo[]
  leds: FakeHeadsetLeds = {
    offHook: false,
    ring: false,
    mute: false,
    hold: false,
  }
  // what the headset believes: it changes when its button is pressed, before the app answers
  hook = false
  onChange: () => void = () => {}

  constructor(readonly profile: FakeHeadsetProfile) {
    this.productName = `Fake headset (${profile} hook switch)`
    this.collections = [
      {
        usagePage: 0x0b,
        usage: 0x05,
        inputReports: [
          {
            reportId: INPUT_REPORT,
            items: [
              {
                usages: [USAGE.HOOK_SWITCH],
                reportSize: 1,
                reportCount: 1,
                isAbsolute: profile === 'absolute',
              },
              {
                usages: [USAGE.PHONE_MUTE, USAGE.FLASH, USAGE.LINE_BUSY_TONE],
                reportSize: 1,
                reportCount: 3,
                isAbsolute: false,
              },
              { isConstant: true, reportSize: 4, reportCount: 1 },
            ],
          },
        ],
        outputReports: [
          {
            reportId: OUTPUT_REPORT,
            items: [
              {
                usages: [USAGE.LED_OFF_HOOK, USAGE.LED_MUTE, USAGE.LED_RING, USAGE.LED_HOLD],
                reportSize: 1,
                reportCount: 4,
                isAbsolute: true,
              },
              { isConstant: true, reportSize: 4, reportCount: 1 },
            ],
          },
        ],
      },
    ]
  }

  addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.target.addEventListener(...args)
  }

  removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) {
    this.target.removeEventListener(...args)
  }

  dispatchEvent(event: Event) {
    return this.target.dispatchEvent(event)
  }

  async open() {
    this.opened = true
  }

  async close() {
    this.opened = false
  }

  /** The host writes the state of the call */
  async sendReport(reportId: number, data: Uint8Array) {
    if (reportId !== OUTPUT_REPORT) return
    const led = (name: keyof FakeHeadsetLeds) => Boolean(data[0] & (1 << LED_BIT[name]))
    this.leds = {
      offHook: led('offHook'),
      ring: led('ring'),
      mute: led('mute'),
      hold: led('hold'),
    }
    if (this.hook !== this.leds.offHook) {
      // the headset follows the host, and one with an absolute switch tells its new position
      this.hook = this.leds.offHook
      if (this.profile === 'absolute') this.report()
    }
    this.onChange()
  }

  /** The user presses a button of the headset */
  press(button: FakeHeadsetButton) {
    if (button === 'hook') {
      this.hook = !this.hook
      if (this.profile === 'absolute') {
        this.report()
      } else {
        this.report({ hook: true })
        this.report({ hook: false })
      }
    } else {
      this.report({ [button]: true })
      this.report({ [button]: false })
    }
    this.onChange()
  }

  private report(pressed: Partial<Record<FakeHeadsetButton, boolean>> = {}) {
    const bits: Partial<Record<FakeHeadsetButton, boolean>> = {
      hook: this.profile === 'absolute' ? this.hook : false,
      ...pressed,
    }
    let byte = 0
    for (const [button, on] of Object.entries(bits)) {
      if (on) byte |= 1 << BUTTON_BIT[button as FakeHeadsetButton]
    }
    const event = new Event('inputreport')
    Object.assign(event, {
      reportId: INPUT_REPORT,
      data: new DataView(new Uint8Array([byte]).buffer),
      device: this,
    })
    this.dispatchEvent(event)
  }
}

export type FakeHeadsetController = {
  headset: FakeHeadset | null
  // called when the headset is plugged, unplugged, or its state changes
  onChange: () => void
  plug(profile: FakeHeadsetProfile): FakeHeadset
  unplug(): void
  press(button: FakeHeadsetButton): void
}

/**
 * Replaces navigator.hid with one that also has a fake headset, to try the call
 * controls without hardware: once plugged, the fake headset is what the chooser
 * of the browser "returns". The real devices stay available.
 */
export function installFakeHeadset(): FakeHeadsetController {
  const installed = (window as any).__phoneIslandFakeHeadset as FakeHeadsetController | undefined
  if (installed) return installed

  const real = (navigator as any).hid
  const hid = new EventTarget() as any
  const announce = (type: 'connect' | 'disconnect', device: FakeHeadset) => {
    const event = new Event(type)
    Object.assign(event, { device })
    hid.dispatchEvent(event)
  }
  const controller: FakeHeadsetController = {
    headset: null,
    onChange: () => {},
    plug(profile) {
      controller.unplug()
      const headset = new FakeHeadset(profile)
      headset.onChange = () => controller.onChange()
      controller.headset = headset
      announce('connect', headset)
      controller.onChange()
      return headset
    },
    unplug() {
      const headset = controller.headset
      if (!headset) return
      controller.headset = null
      announce('disconnect', headset)
      controller.onChange()
    },
    press(button) {
      controller.headset?.press(button)
    },
  }
  const realDevices = async () => {
    try {
      return (await real?.getDevices()) ?? []
    } catch {
      return []
    }
  }
  // the real devices keep being announced
  for (const type of ['connect', 'disconnect']) {
    real?.addEventListener(type, (e: Event) => {
      const event = new Event(type)
      Object.assign(event, { device: (e as any).device })
      hid.dispatchEvent(event)
    })
  }
  hid.getDevices = async () => [
    ...(controller.headset ? [controller.headset] : []),
    ...(await realDevices()),
  ]
  hid.requestDevice = async (options: unknown) =>
    controller.headset ? [controller.headset] : (await real?.requestDevice(options)) ?? []
  Object.defineProperty(navigator, 'hid', { value: hid, configurable: true })
  ;(window as any).__phoneIslandFakeHeadset = controller
  return controller
}
