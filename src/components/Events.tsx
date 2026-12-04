// Copyright (C) 2024 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { type ReactNode, FC } from 'react'
import { CallEvents, HeadsetEvents, PlayerEvents, RecorderEvents } from '../events'

interface EventsProps {
  children: ReactNode
  sipHost: string
  sipExten?: string
}

export const Events: FC<EventsProps> = ({ sipHost, sipExten, children }) => {
  return (
    <>
      {<PlayerEvents />}
      {<RecorderEvents />}
      {<CallEvents sipHost={sipHost} />}
      {<HeadsetEvents sipExten={sipExten} />}
      {children}
    </>
  )
}
