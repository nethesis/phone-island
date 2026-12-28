// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from 'i18next'
import type { AlertTypes } from '../../models/alerts'
import { eventDispatch } from '../../utils'

export const CONNECTION_ALERTS = ['webrtc_down', 'socket_down']
export const CONNECTION_ALERT_DELAY = 10 * 1000
export const CONNECTION_RECOVERY_DELAY = 30 * 1000
export const RELOAD_BUTTON_DELAY = 30 * 1000

const AUTO_CLOSE: Record<AlertTypes['severity'], number | null> = {
  error: null,
  warning: 10 * 1000,
  success: 5 * 1000,
}

const SEVERITY_RANK: Record<AlertTypes['severity'], number> = {
  error: 0,
  warning: 1,
  success: 2,
}

const MEDIA_ALERTS = ['browser_permissions', 'user_permissions', 'unknown_media_permissions']

export const alertKey = (alert: AlertTypes) => `${alert.type}-${alert.since ?? 0}`

export const sortAlerts = (alerts: AlertTypes[]) =>
  [...alerts].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (b.since ?? 0) - (a.since ?? 0),
  )

export const isAlertReady = (alert: AlertTypes, now: number, internetBackAt = 0) => {
  if (!CONNECTION_ALERTS.includes(alert.type)) {
    return true
  }
  const since = alert.since ?? 0
  return internetBackAt > since
    ? now - internetBackAt >= CONNECTION_RECOVERY_DELAY
    : now - since >= CONNECTION_ALERT_DELAY
}

export const getAutoCloseDelay = (alert: AlertTypes) => AUTO_CLOSE[alert.severity]

export const isReloadable = (alert: AlertTypes, now: number) => {
  if (alert.type === 'webrtc_down') {
    return now - (alert.since ?? 0) >= RELOAD_BUTTON_DELAY
  }
  return MEDIA_ALERTS.includes(alert.type)
}

export const getAlertTexts = (alert: AlertTypes, offline: boolean, uaType?: string) => {
  if (offline && CONNECTION_ALERTS.includes(alert.type)) {
    return {
      title: t('Alerts.offline.title'),
      description: t('Alerts.offline.description'),
    }
  }
  switch (alert.type) {
    case 'webrtc_down':
    case 'socket_down':
    case 'busy_camera':
      return {
        title: t(`Alerts.${alert.type}.title`),
        description: t(`Alerts.${alert.type}.description`),
      }
    case 'browser_permissions':
    case 'user_permissions':
      return {
        title: t('Alerts.microphone.title'),
        description: t(uaType === 'mobile' ? 'Alerts.microphone.app' : 'Alerts.microphone.browser'),
      }
    case 'unknown_media_permissions':
      return {
        title: t('Alerts.microphone.title'),
        description: t('Alerts.microphone.unknown'),
      }
    default:
      return { title: t('Alerts.call_transfered.title'), description: '' }
  }
}

export const reloadAfterAlert = (alert: AlertTypes, deviceType?: string, uaType?: string) => {
  if (MEDIA_ALERTS.includes(alert.type) || (deviceType === 'nethlink' && uaType === 'mobile')) {
    window.location.reload()
  } else {
    eventDispatch('phone-island-reload-component', { force: true })
  }
}
