// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  faCircleCheck,
  faCircleXmark,
  faTriangleExclamation,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons'
import type { AlertTypes } from '../../models/alerts'

type Severity = AlertTypes['severity']

export const SEVERITY_ICON: Record<Severity, IconDefinition> = {
  error: faCircleXmark,
  warning: faTriangleExclamation,
  success: faCircleCheck,
}

export const SEVERITY_ICON_BACKGROUND: Record<Severity, string> = {
  error: 'pi-bg-rose-100 dark:pi-bg-rose-800',
  warning: 'pi-bg-amber-100 dark:pi-bg-amber-800',
  success: 'pi-bg-green-100 dark:pi-bg-green-800',
}

export const SEVERITY_ICON_COLOR: Record<Severity, string> = {
  error: 'pi-text-rose-700 dark:pi-text-rose-50',
  warning: 'pi-text-amber-700 dark:pi-text-amber-50',
  success: 'pi-text-green-700 dark:pi-text-green-50',
}

export const STRIP_CONTAINER: Record<Severity, string> = {
  error: 'pi-border-rose-500 pi-bg-rose-100 dark:pi-border-rose-300 dark:pi-bg-rose-900',
  warning: 'pi-border-amber-500 pi-bg-amber-100 dark:pi-border-amber-300 dark:pi-bg-amber-700',
  success: 'pi-border-green-600 pi-bg-green-100 dark:pi-border-green-500 dark:pi-bg-green-900',
}

export const STRIP_ICON: Record<Severity, string> = {
  error: 'pi-text-rose-700 dark:pi-text-rose-200',
  warning: 'pi-text-amber-700 dark:pi-text-amber-100',
  success: 'pi-text-green-700 dark:pi-text-green-200',
}

export const STRIP_TITLE: Record<Severity, string> = {
  error: 'pi-text-rose-800 dark:pi-text-rose-100',
  warning: 'pi-text-amber-800 dark:pi-text-amber-50',
  success: 'pi-text-green-800 dark:pi-text-green-100',
}

export const STRIP_DESCRIPTION: Record<Severity, string> = {
  error: 'pi-text-rose-700 dark:pi-text-rose-200',
  warning: 'pi-text-amber-700 dark:pi-text-amber-100',
  success: 'pi-text-green-700 dark:pi-text-green-200',
}
