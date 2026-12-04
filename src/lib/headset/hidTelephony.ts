// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

// Call control of a headset over the HID telephony standard (USB HID Usage Tables,
// Telephony page 0x0B and LED page 0x08), on top of WebHID.
//
// The protocol has two directions:
// - the headset sends input reports when a button is pressed (hook switch, mute, flash)
// - the host sends output reports with the state of the call (off-hook, ring, mute, hold):
//   the headset uses them for its leds and tones, and to know what its buttons mean
//
// This file has no dependency on React or on the store of the phone island.

// lib.dom has no WebHID types: these are the parts used here
export interface HidReportItem {
  isAbsolute?: boolean
  isArray?: boolean
  isRange?: boolean
  isConstant?: boolean
  usages?: number[]
  usageMinimum?: number
  usageMaximum?: number
  reportSize?: number
  reportCount?: number
}
export interface HidReportInfo {
  reportId?: number
  items?: HidReportItem[]
}
export interface HidCollectionInfo {
  usagePage?: number
  usage?: number
  inputReports?: HidReportInfo[]
  outputReports?: HidReportInfo[]
}
export interface HidDeviceLike extends EventTarget {
  opened: boolean
  vendorId: number
  productId: number
  productName: string
  collections: HidCollectionInfo[]
  open(): Promise<void>
  close(): Promise<void>
  forget?(): Promise<void>
  sendReport(reportId: number, data: Uint8Array): Promise<void>
}
export interface HidInputReportEvent extends Event {
  reportId: number
  data: DataView
}

const TELEPHONY_PAGE = 0x0b

// usage page << 16 | usage id
export const USAGE = {
  HOOK_SWITCH: 0x000b0020,
  FLASH: 0x000b0021,
  HOLD: 0x000b0023,
  PHONE_MUTE: 0x000b002f,
  LINE_BUSY_TONE: 0x000b0097,
  RINGER: 0x000b009e,
  LED_MUTE: 0x00080009,
  LED_OFF_HOOK: 0x00080017,
  LED_RING: 0x00080018,
  LED_HOLD: 0x00080020,
} as const

export type HeadsetAction = 'answer' | 'hangup' | 'reject' | 'mute' | 'unmute' | 'hold' | 'unhold'

export type CallState = {
  // an incoming call is waiting for an answer
  ringing: boolean
  // a call is in progress: dialing, talking or on hold
  active: boolean
  muted: boolean
  held: boolean
}

type Field = {
  reportId: number
  bit: number
  size: number
  absolute: boolean
}

// How long the headset is left with a state the app did not confirm
const RESYNC_DELAY = 2000
// The state of the call is written after it settles: the events of a call come in
// bursts, and a state that lasts a few milliseconds would make the headset flap
const SYNC_DELAY = 50
// How long the headset has to tell that it followed a state written by the app
const FOLLOW_TIMEOUT = 1000

/** Where each usage sits inside the reports, and how long each report is */
function mapFields(reports: HidReportInfo[] = []) {
  const fields = new Map<number, Field>()
  const lengths = new Map<number, number>()
  for (const report of reports) {
    const reportId = report.reportId ?? 0
    let bit = 0
    for (const item of report.items ?? []) {
      const size = item.reportSize ?? 0
      const count = item.reportCount ?? 0
      // array items carry a usage as value, buttons of headsets are not declared that way
      if (!item.isConstant && !item.isArray) {
        for (let i = 0; i < count; i++) {
          const usage = item.isRange ? (item.usageMinimum ?? 0) + i : item.usages?.[i]
          if (usage !== undefined && !fields.has(usage)) {
            fields.set(usage, {
              reportId,
              bit: bit + i * size,
              size,
              absolute: item.isAbsolute !== false,
            })
          }
        }
      }
      bit += size * count
    }
    lengths.set(reportId, Math.ceil(bit / 8))
  }
  return { fields, lengths }
}

function telephonyCollections(device: HidDeviceLike) {
  return (device.collections ?? []).filter((c) => c.usagePage === TELEPHONY_PAGE)
}

function readField(data: DataView, field: Field): boolean {
  for (let i = field.bit; i < field.bit + field.size; i++) {
    const byte = i >> 3
    if (byte < data.byteLength && data.getUint8(byte) & (1 << (i & 7))) {
      return true
    }
  }
  return false
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ')
}

export class HeadsetCallControl {
  private input: Map<number, Field>
  private output: Map<number, Field>
  private outputLengths: Map<number, number>
  private state: CallState = {
    ringing: false,
    active: false,
    muted: false,
    held: false,
  }
  // position of the hook switch of the headset, for the absolute ones: the last
  // one it reported, or the one the app wrote since. A headset takes the
  // off-hook state from the app and not all of them report it back
  private hook = false
  // same for an absolute mute
  private mute = false
  private lastSent = new Map<number, string>()
  private sending: Promise<void> = Promise.resolve()
  private resyncTimer: ReturnType<typeof setTimeout> | undefined
  private syncTimer: ReturnType<typeof setTimeout> | undefined
  // positions of the hook switch the headset is going to report because the app
  // wrote them: they are not presses of the button
  private followed: { value: boolean; until: number }[] = []

  constructor(
    readonly device: HidDeviceLike,
    private onAction: (action: HeadsetAction) => void,
    private log: (...args: unknown[]) => void = () => {},
  ) {
    const collections = telephonyCollections(device)
    this.input = mapFields(collections.flatMap((c) => c.inputReports ?? [])).fields
    const output = mapFields(collections.flatMap((c) => c.outputReports ?? []))
    this.output = output.fields
    this.outputLengths = output.lengths
    const describe = (fields: Map<number, Field>) =>
      Array.from(fields, ([usage, f]) => {
        const name = Object.entries(USAGE).find(([, value]) => value === usage)?.[0]
        return name
          ? `${name}(report ${f.reportId}, bit ${f.bit}, ${f.absolute ? 'absolute' : 'relative'})`
          : null
      })
        .filter(Boolean)
        .join(' ')
    this.log('input:', describe(this.input) || 'none', '- output:', describe(this.output) || 'none')
  }

  /**
   * True for a device with a telephony collection that has call buttons, or only the
   * leds of the call: a status light that follows the standard has no buttons
   */
  static supports(device: HidDeviceLike): boolean {
    const collections = telephonyCollections(device)
    const input = mapFields(collections.flatMap((c) => c.inputReports ?? [])).fields
    const output = mapFields(collections.flatMap((c) => c.outputReports ?? [])).fields
    return (
      input.has(USAGE.HOOK_SWITCH) ||
      input.has(USAGE.PHONE_MUTE) ||
      output.has(USAGE.LED_OFF_HOOK) ||
      output.has(USAGE.LED_RING)
    )
  }

  async start() {
    if (!this.device.opened) await this.device.open()
    this.device.addEventListener('inputreport', this.onReport)
    await this.sync(true)
  }

  async stop() {
    clearTimeout(this.resyncTimer)
    clearTimeout(this.syncTimer)
    this.device.removeEventListener('inputreport', this.onReport)
    this.state = { ringing: false, active: false, muted: false, held: false }
    await this.sync(true)
    if (this.device.opened) await this.device.close()
  }

  /** The state of the call in the app: it is written to the headset */
  setCallState(state: CallState) {
    this.state = { ...state }
    clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => this.sync(), SYNC_DELAY)
  }

  private emit(action: HeadsetAction) {
    this.log('action', action)
    this.onAction(action)
    // the headset already changed its own state: if the app does not follow
    // (the call is gone, the command failed) the state of the app is written back
    this.resyncLater()
  }

  private resyncLater() {
    clearTimeout(this.resyncTimer)
    this.resyncTimer = setTimeout(() => this.sync(true), RESYNC_DELAY)
  }

  private onReport = (event: Event) => {
    const { reportId, data } = event as HidInputReportEvent
    this.log(
      'input report',
      reportId,
      hex(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
    )
    const read = (usage: number) => {
      const field = this.input.get(usage)
      if (!field || field.reportId !== reportId) return undefined
      return { value: readField(data, field), absolute: field.absolute }
    }
    const { ringing, active, muted, held } = this.state

    const hook = read(USAGE.HOOK_SWITCH)
    if (hook?.absolute) {
      // the report carries the position of the switch: only its changes matter,
      // and a change to a state written by the app is the headset following the app
      if (hook.value !== this.hook) {
        this.hook = hook.value
        const now = Date.now()
        this.followed = this.followed.filter((f) => f.until > now)
        const followed = this.followed.findIndex((f) => f.value === hook.value)
        if (followed >= 0) {
          this.followed.splice(0, followed + 1)
          // the app moved on in the meantime: write its state again
          if (hook.value !== active) this.resyncLater()
        } else if (hook.value !== active) {
          if (!hook.value) this.emit('hangup')
          else if (ringing) this.emit('answer')
          // off-hook with no call to answer: put the headset back
          else this.resyncLater()
        }
      } else {
        // the headset tells the position the app wrote: it is no longer expected
        const told = this.followed.findIndex((f) => f.value === hook.value)
        if (told >= 0) this.followed.splice(0, told + 1)
      }
    } else if (hook?.value) {
      // the report carries a press of the button: its meaning depends on the call
      if (active) this.emit('hangup')
      else if (ringing) this.emit('answer')
    }

    const mute = read(USAGE.PHONE_MUTE)
    // an absolute mute is in every report of its report id: only its changes
    // are presses, or the press of another button would undo a mute of the app
    const muteChanged = mute?.absolute && mute.value !== this.mute
    if (mute?.absolute) this.mute = mute.value
    if (mute && active) {
      if (mute.absolute) {
        if (muteChanged && mute.value !== muted) this.emit(mute.value ? 'mute' : 'unmute')
      } else if (mute.value) {
        this.emit(muted ? 'unmute' : 'mute')
      }
    } else if (mute?.value) {
      // muted with no call: put the headset back
      this.resyncLater()
    }

    if (active && (read(USAGE.FLASH)?.value || read(USAGE.HOLD)?.value)) {
      this.emit(held ? 'unhold' : 'hold')
    }

    if (ringing && !active && read(USAGE.LINE_BUSY_TONE)?.value) {
      this.emit('reject')
    }
  }

  /** Writes the state of the call to the headset, one report for each report id */
  private sync(force = false): Promise<void> {
    const { ringing, active, muted, held } = this.state
    const values: [number, boolean][] = [
      [USAGE.LED_OFF_HOOK, active],
      [USAGE.LED_RING, ringing && !active],
      [USAGE.RINGER, ringing && !active],
      [USAGE.LED_MUTE, active && muted],
      [USAGE.LED_HOLD, active && held],
    ]
    if (this.input.get(USAGE.HOOK_SWITCH)?.absolute && this.output.has(USAGE.LED_OFF_HOOK)) {
      // the report of a headset that tells its new position can come late,
      // after the app moved on: it is not a press of the button
      if (active !== this.hook) {
        this.followed.push({ value: active, until: Date.now() + FOLLOW_TIMEOUT })
      }
      this.hook = active
    }
    if (this.input.get(USAGE.PHONE_MUTE)?.absolute && this.output.has(USAGE.LED_MUTE)) {
      this.mute = active && muted
    }
    const reports = new Map<number, Uint8Array>()
    for (const [usage, on] of values) {
      const field = this.output.get(usage)
      if (!field) continue
      let bytes = reports.get(field.reportId)
      if (!bytes) {
        bytes = new Uint8Array(this.outputLengths.get(field.reportId) ?? 1)
        reports.set(field.reportId, bytes)
      }
      if (on) bytes[field.bit >> 3] |= 1 << (field.bit & 7)
    }
    reports.forEach((bytes, reportId) => {
      const key = bytes.join(',')
      if (!force && this.lastSent.get(reportId) === key) return
      this.lastSent.set(reportId, key)
      this.log('output report', reportId, hex(bytes))
      this.sending = this.sending
        .then(() => this.device.sendReport(reportId, bytes))
        .catch((e) => this.log('unable to write to the headset', e))
    })
    return this.sending
  }
}
