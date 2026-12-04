// Copyright (C) 2024 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

export * from './App'
// development: a headset that exists only in memory, to try the call controls without hardware
export { installFakeHeadset } from './lib/headset/fakeHeadset'
export type {
  FakeHeadsetButton,
  FakeHeadsetController,
  FakeHeadsetProfile,
} from './lib/headset/fakeHeadset'
