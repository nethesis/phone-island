// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { FC, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSelector } from 'react-redux'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faArrowsRotate, faXmark } from '@fortawesome/free-solid-svg-icons'
import { t } from 'i18next'
import { RootState } from '../../store'
import { eventDispatch, useEventListener } from '../../utils'
import {
  alertKey,
  CONNECTION_ALERTS,
  getAlertTexts,
  getAutoCloseDelay,
  isAlertReady,
  isReloadable,
  reloadAfterAlert,
  sortAlerts,
} from '../../lib/alerts/alerts'
import { useAlertClock } from '../../lib/alerts/useAlertClock'
import { SEVERITY_ICON, SEVERITY_ICON_BACKGROUND, SEVERITY_ICON_COLOR } from './styles'

export const AlertToast: FC<AlertToastProps> = ({ uaType, islandVisible }) => {
  const { data, status } = useSelector((state: RootState) => state.alerts)
  const { default_device } = useSelector((state: RootState) => state.currentUser)
  const [dismissed, setDismissed] = useState<string[]>([])
  const [dismissedConnections, setDismissedConnections] = useState<string[]>([])
  const [sizeRequest, setSizeRequest] = useState(0)
  const toastRef = useRef<HTMLDivElement>(null)
  const isShown = useRef(false)

  const activeAlerts = useMemo(() => Object.values(data).filter((alert) => alert.active), [data])

  const hasConnectionAlert = activeAlerts.some((item) => CONNECTION_ALERTS.includes(item.type))

  const now = useAlertClock(hasConnectionAlert)

  useEffect(() => {
    if (!hasConnectionAlert) {
      setDismissedConnections([])
    }
  }, [hasConnectionAlert])

  useEventListener('phone-island-call-start', () => {
    setDismissed([])
    setDismissedConnections([])
  })
  useEventListener('phone-island-call-ended', () => {
    setTimeout(() => setSizeRequest((value) => value + 1), 0)
  })

  const alert = useMemo(
    () =>
      sortAlerts(
        activeAlerts.filter(
          (item) =>
            !dismissed.includes(alertKey(item)) &&
            !dismissedConnections.includes(item.type) &&
            isAlertReady(item, now, status.internetBackAt),
        ),
      )[0] ?? null,
    [activeAlerts, dismissed, dismissedConnections, now, status.internetBackAt],
  )
  const currentKey = alert ? alertKey(alert) : null
  const isVisible = !!alert && !islandVisible
  const offline = status.internetOffline && !!alert && CONNECTION_ALERTS.includes(alert.type)
  const showReload = !!alert && !offline && isReloadable(alert, now)

  const dismiss = (key: string) =>
    setDismissed((keys) => (keys.includes(key) ? keys : [...keys, key]))

  useEffect(() => {
    if (!alert || islandVisible) {
      return
    }
    const delay = getAutoCloseDelay(alert)
    if (delay === null) {
      return
    }
    const timeout = setTimeout(() => dismiss(alertKey(alert)), delay)
    return () => clearTimeout(timeout)
  }, [currentKey, islandVisible])

  useLayoutEffect(() => {
    if (islandVisible) {
      isShown.current = false
      return
    }
    if (isVisible && toastRef.current) {
      const { width, height } = toastRef.current.getBoundingClientRect()
      isShown.current = true
      eventDispatch('phone-island-size-change', {
        sizeInformation: {
          width: `${Math.ceil(width)}px`,
          height: `${Math.ceil(height)}px`,
          mode: 'toast',
        },
      })
    } else if (isShown.current) {
      isShown.current = false
      eventDispatch('phone-island-size-change', {
        sizeInformation: { width: '0px', height: '0px' },
      })
    }
  }, [isVisible, islandVisible, currentKey, offline, showReload, sizeRequest])

  useEffect(
    () => () => {
      if (isShown.current) {
        eventDispatch('phone-island-size-change', {
          sizeInformation: { width: '0px', height: '0px' },
        })
      }
    },
    [],
  )

  if (!isVisible || !alert) {
    return null
  }

  const { title, description } = getAlertTexts(alert, offline, uaType)

  return (
    <div
      ref={toastRef}
      className='pi-fixed pi-top-[var(--pi-alert-toast-top,0px)] pi-right-[var(--pi-alert-toast-right,0px)] pi-p-2 pi-pointer-events-auto pi-font-sans'
    >
      <div
        role={alert.severity === 'error' ? 'alert' : 'status'}
        className='pi-relative pi-w-96 pi-max-w-[var(--pi-alert-toast-max-width,none)] pi-overflow-hidden pi-rounded-lg pi-bg-white dark:pi-bg-gray-950 pi-p-4 pi-text-sm pi-shadow-lg pi-ring-1 pi-ring-gray-500/5 dark:pi-ring-gray-500/10'
      >
        <button
          type='button'
          onClick={() =>
            CONNECTION_ALERTS.includes(alert.type)
              ? setDismissedConnections(
                  activeAlerts
                    .filter((item) => CONNECTION_ALERTS.includes(item.type))
                    .map((item) => item.type),
                )
              : dismiss(alertKey(alert))
          }
          className='pi-absolute pi-top-3 pi-right-3 pi-flex pi-h-6 pi-w-6 pi-items-center pi-justify-center pi-rounded-md pi-bg-transparent pi-p-0 pi-font-sans pi-text-gray-600 hover:pi-text-gray-700 dark:pi-text-gray-300 dark:hover:pi-text-gray-200 pi-outline-none focus-visible:pi-ring-2 focus-visible:pi-ring-focusRing dark:focus-visible:pi-ring-focusRingDark'
        >
          <span className='pi-sr-only'>{t('Alerts.Close')}</span>
          <FontAwesomeIcon icon={faXmark} className='pi-h-5 pi-w-5' aria-hidden='true' />
        </button>
        <div className='pi-flex pi-items-start pi-gap-3'>
          <div
            className={`pi-flex pi-h-10 pi-w-10 pi-shrink-0 pi-items-center pi-justify-center pi-rounded-full ${
              SEVERITY_ICON_BACKGROUND[alert.severity]
            }`}
          >
            <FontAwesomeIcon
              icon={SEVERITY_ICON[alert.severity]}
              className={`pi-h-5 pi-w-5 ${SEVERITY_ICON_COLOR[alert.severity]}`}
              aria-hidden='true'
            />
          </div>
          <div className='pi-min-w-0 pi-flex-1 pi-pt-0.5 pi-pr-6'>
            <p className='pi-m-0 pi-font-medium pi-text-gray-900 dark:pi-text-gray-50'>{title}</p>
            {description && (
              <p className='pi-m-0 pi-mt-2 pi-break-words pi-text-gray-700 dark:pi-text-gray-200'>
                {description}
              </p>
            )}
            {showReload && (
              <div className='pi-mt-4 pi-flex'>
                <button
                  type='button'
                  onClick={() => reloadAfterAlert(alert, default_device?.type, uaType)}
                  className='pi-flex pi-items-center pi-gap-2 pi-rounded pi-bg-transparent pi-px-2 pi-py-1 pi-font-sans pi-text-sm pi-font-medium pi-text-emerald-700 pi-shadow-sm pi-ring-1 pi-ring-gray-300 pi-transition-colors pi-duration-200 hover:pi-bg-gray-200/70 hover:pi-text-emerald-800 dark:pi-text-emerald-500 dark:pi-ring-gray-500 dark:hover:pi-bg-gray-600/30 dark:hover:pi-text-emerald-400 pi-outline-none focus-visible:pi-ring-2 focus-visible:pi-ring-focusRing focus-visible:pi-ring-offset-2 focus-visible:pi-ring-offset-white dark:focus-visible:pi-ring-focusRingDark dark:focus-visible:pi-ring-offset-gray-950'
                >
                  <FontAwesomeIcon
                    icon={faArrowsRotate}
                    className='pi-h-4 pi-w-4'
                    aria-hidden='true'
                  />
                  {t('Alerts.Reload')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

interface AlertToastProps {
  uaType?: string
  islandVisible: boolean
}
