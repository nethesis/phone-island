// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from 'react'

export const useAlertClock = (running: boolean) => {
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    if (!running) {
      return
    }
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [running])

  return now
}
