// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which of the connected devices with call controls are used.
 *
 * With two headsets plugged in, only the one that carries the audio of the
 * calls must react: the other one would light up, and a press of its button
 * would end the call. The browser gives no link between an audio device and a
 * HID device, but writes the USB ids at the end of the label of the audio
 * device, "Jabra Evolve2 65 (0b0e:0e41)", the same ids the HID device has.
 */

export interface UsbIdentity {
  vendorId: number
  productId: number
}

export interface AudioDeviceLike {
  deviceId: string
  kind: string
  label: string
}

export interface SelectedAudio {
  input?: string | null
  output?: string | null
}

const USB_ID_IN_LABEL = /\(([0-9a-f]{4}):([0-9a-f]{4})\)\s*$/i

const hex = (n: number) => ('0000' + n.toString(16)).slice(-4)

export const usbIdOf = (device: UsbIdentity) => `${hex(device.vendorId)}:${hex(device.productId)}`

/** "0b0e:0e41" from "Default - Jabra Evolve2 65 (0b0e:0e41)", null when the label has none */
export function usbIdOfLabel(label: string): string | null {
  const found = USB_ID_IN_LABEL.exec(label || '')
  return found ? `${found[1]}:${found[2]}`.toLowerCase() : null
}

function selectedUsbId(
  audio: AudioDeviceLike[],
  kind: 'audioinput' | 'audiooutput',
  deviceId?: string | null,
): string | null {
  const ofKind = audio.filter((device) => device.kind === kind)
  // nothing chosen, or a device no longer there: the calls use the default one,
  // whose label carries the ids of the real device ("Default - ...")
  const device =
    ofKind.find((d) => d.deviceId === deviceId) || ofKind.find((d) => d.deviceId === 'default')
  return device ? usbIdOfLabel(device.label) : null
}

/**
 * - when a device is the microphone or the speaker of the calls, it is used and
 *   the other devices that also are audio devices (a second headset) are not
 * - devices without audio (a button box, a status light) are always used
 * - when no device matches the audio of the calls, all of them are used
 */
export function chooseHeadsets<T extends UsbIdentity>(
  devices: T[],
  audio: AudioDeviceLike[],
  selected: SelectedAudio,
): T[] {
  const inUse = [
    selectedUsbId(audio, 'audioinput', selected.input),
    selectedUsbId(audio, 'audiooutput', selected.output),
  ]
  if (!devices.some((device) => inUse.indexOf(usbIdOf(device)) !== -1)) return devices

  const audioIds = audio.map((device) => usbIdOfLabel(device.label))
  return devices.filter((device) => {
    const id = usbIdOf(device)
    return inUse.indexOf(id) !== -1 || audioIds.indexOf(id) === -1
  })
}
