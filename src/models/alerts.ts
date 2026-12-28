// Copyright (C) 2024 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createModel } from '@rematch/core'
import type { RootModel } from '.'

const defaultState: AlertsTypes = {
  data: {
    // Alerts that break calls
    browser_permissions: {
      active: false,
      break: true,
      message: "No microphone or camera permissions.",
      type: 'browser_permissions',
      severity: 'error',
    },
    user_permissions: {
      active: false,
      break: true,
      message: 'You must accept audio and video permissions.',
      type: 'user_permissions',
      severity: 'error',
    },
    unknown_media_permissions: {
      active: false,
      break: true,
      message: "Unknown audio or camera permissions.",
      type: 'unknown_media_permissions',
      severity: 'error',
    },
    webrtc_down: {
      active: false,
      break: true,
      message: 'Click icon to reconnect',
      type: 'webrtc_down',
      severity: 'error',
    },
    socket_down: {
      active: false,
      break: false,
      message: 'Click icon to reconnect',
      type: 'socket_down',
      severity: 'warning',
    },
    // Warning alerts
    busy_camera: {
      active: false,
      message: 'Camera is already used.',
      type: 'busy_camera',
      severity: 'warning',
    },
    // Success alerts
    call_transfered: {
      active: false,
      success: true,
      message: 'Call transferred successfully.',
      type: 'call_transfered',
      severity: 'success',
    },
  },
  status: {
    activeAlertsCount: 0,
    breakActiveAlertsCount: 0,
    presentation: 'island',
    internetOffline: false,
    internetBackAt: 0,
    stripHeight: 0,
  },
}

export const alerts = createModel<RootModel>()({
  state: defaultState,
  reducers: {
    setAlert: (state, payload: AlertsKeys) => {
      if (!state.data[payload].active) {
        const newActiveAlertsCount = state.status.activeAlertsCount + 1
        const newBreakActiveAlertsCount = state.data[payload].break
          ? state.status.breakActiveAlertsCount + 1
          : state.status.breakActiveAlertsCount

        return {
          ...state,
          data: {
            ...state.data,
            [payload]: {
              ...state.data[payload],
              active: true,
              since: Date.now(),
            },
          },
          status: {
            ...state.status,
            activeAlertsCount: newActiveAlertsCount,
            breakActiveAlertsCount: newBreakActiveAlertsCount,
          },
        }
      }
    },
    removeAlert: (state, payload: AlertsKeys) => {
      if (state.data[payload].active) {
        const newActiveAlertsCount = state.status.activeAlertsCount - 1
        const newBreakActiveAlertsCount = state.data[payload].break
          ? state.status.breakActiveAlertsCount - 1
          : state.status.breakActiveAlertsCount

        return {
          data: {
            ...state.data,
            [payload]: {
              ...state.data[payload],
              active: false,
              activeAlertsCount: newActiveAlertsCount,
              breakActiveAlertsCount: newBreakActiveAlertsCount,
            },
          },
          status: {
            ...state.status,
            activeAlertsCount: newActiveAlertsCount,
            breakActiveAlertsCount: newBreakActiveAlertsCount,
          },
        }
      }
    },
    setInternetOffline: (state, payload: boolean) => {
      if (state.status.internetOffline === payload) {
        return state
      }
      return {
        ...state,
        status: {
          ...state.status,
          internetOffline: payload,
          internetBackAt: payload ? state.status.internetBackAt : Date.now(),
        },
      }
    },
    setStripHeight: (state, payload: number) => {
      if (state.status.stripHeight === payload) {
        return state
      }
      return {
        ...state,
        status: {
          ...state.status,
          stripHeight: payload,
        },
      }
    },
    setPresentation: (state, payload: AlertsPresentation) => {
      return {
        ...state,
        status: {
          ...state.status,
          presentation: payload,
        },
      }
    },
    //remove all alerts
    removeAllAlerts: (state) => {
      for (const key in state.data) {
        state.data[key].active = false
      }
      state.status.activeAlertsCount = 0
      state.status.breakActiveAlertsCount = 0
    },
  },
})

export type AlertsTypes = {
  data: { [key in AlertsKeys]: AlertTypes }
  status: {
    activeAlertsCount: number
    breakActiveAlertsCount: number
    presentation: AlertsPresentation
    internetOffline: boolean
    internetBackAt: number
    stripHeight: number
  }
}

export type AlertsPresentation = 'island' | 'toast'

export type AlertsKeys =
  | 'browser_permissions'
  | 'user_permissions'
  | 'busy_camera'
  | 'unknown_media_permissions'
  | 'webrtc_down'
  | 'socket_down'
  | 'call_transfered'

export interface AlertTypes {
  active: boolean
  message: string
  break?: boolean // This means that it brokes WebRTC audio calls or Socket connection
  success?: boolean
  type: string
  severity: 'error' | 'warning' | 'success'
  since?: number
}
