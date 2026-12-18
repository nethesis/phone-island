// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { FC, useLayoutEffect, useMemo, useRef } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { Dispatch, RootState } from '../../store'
import { CONNECTION_ALERTS, getAlertTexts, sortAlerts } from '../../lib/alerts/alerts'
import {
  SEVERITY_ICON,
  STRIP_CONTAINER,
  STRIP_DESCRIPTION,
  STRIP_ICON,
  STRIP_TITLE,
} from './styles'

const STRIP_MARGIN = 16

export const AlertStrip: FC<AlertStripProps> = ({ uaType }) => {
  const { data, status } = useSelector((state: RootState) => state.alerts)
  const dispatch = useDispatch<Dispatch>()
  const stripRef = useRef<HTMLDivElement>(null)

  const alert = useMemo(
    () => sortAlerts(Object.values(data).filter((item) => item.active))[0] ?? null,
    [data],
  )

  const offline = !!alert && status.internetOffline && CONNECTION_ALERTS.includes(alert.type)
  const texts = alert ? getAlertTexts(alert, offline, uaType) : null

  useLayoutEffect(() => {
    const element = stripRef.current
    dispatch.alerts.setStripHeight(element ? element.offsetHeight + STRIP_MARGIN : 0)
  }, [alert?.type, texts?.title, texts?.description])

  useLayoutEffect(
    () => () => {
      dispatch.alerts.setStripHeight(0)
    },
    [],
  )

  if (!alert || !texts) {
    return null
  }

  const { title, description } = texts

  return (
    <div
      ref={stripRef}
      role={alert.severity === 'error' ? 'alert' : 'status'}
      className={`pi-mb-4 pi-flex pi-gap-3 pi-overflow-hidden pi-rounded-md pi-border-0 pi-border-l-4 pi-border-solid pi-p-3 pi-text-sm pi-font-sans ${
        STRIP_CONTAINER[alert.severity]
      }`}
    >
      <FontAwesomeIcon
        icon={SEVERITY_ICON[alert.severity]}
        className={`pi-mt-0.5 pi-h-4 pi-w-4 pi-shrink-0 ${STRIP_ICON[alert.severity]}`}
        aria-hidden='true'
      />
      <div className='pi-min-w-0'>
        <p className={`pi-m-0 pi-font-medium pi-line-clamp-2 ${STRIP_TITLE[alert.severity]}`}>
          {title}
        </p>
        {description && (
          <p
            className={`pi-m-0 pi-mt-1 pi-text-xs pi-line-clamp-2 ${
              STRIP_DESCRIPTION[alert.severity]
            }`}
          >
            {description}
          </p>
        )}
      </div>
    </div>
  )
}

interface AlertStripProps {
  uaType?: string
}
