// Copyright (C) 2024 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { FC, ReactNode, ComponentPropsWithRef } from 'react'
import { classNames } from '../utils'

interface ButtonProps extends ComponentPropsWithRef<'button'> {
  children: ReactNode
  variant:
  | 'red'
  | 'green'
  | 'default'
  | 'neutral'
  | 'transparent'
  | 'transparentSideView'
  | 'transparentSettings'
  | 'gray'
  active?: boolean
  conference?: boolean
}

export const Button: FC<ButtonProps> = ({
  children,
  variant,
  active = false,
  conference = false,
  className = '',
  ...props
}) => {
  const classes = {
    base: 'pi:flex pi:content-center pi:items-center pi:justify-center pi:tracking-wide pi:duration-200 pi:translate-x-0 pi:outline-hidden pi:focus-visible:ring-2 pi:focus-visible:z-20 pi:focus-visible:ring-offset-2 pi:disabled:opacity-40 pi:disabled:cursor-not-allowed pi:border pi:border-transparent pi:focus:ring-offset-white pi:dark:focus:ring-offset-black pi:text-sm pi:leading-4 pi:col-start-auto pi-transition-color pi:shrink-0',
    variant: {
      red: 'pi:bg-phoneIslandClose pi:dark:bg-phoneIslandCloseDark pi:hover:bg-phoneIslandCloseHover pi:dark:hover:bg-phoneIslandCloseHoverDark pi:focus:ring-emerald-500 dark:focus:ring-emerald-300 pi:text-white pi:dark:text-gray-950 pi:h-12 pi:w-12 pi:rounded-full',
      green:
        'pi:bg-phoneIslandCall pi:dark:bg-phoneIslandCallDark pi:hover:bg-phoneIslandCallHover pi:dark:hover:bg-phoneIslandCallHoverDark pi:focus:ring-green-500 focus:dark:pi-ring-200 pi:text-white pi:dark:text-gray-950 pi:h-12 pi:w-12 pi:rounded-full',
      default:
        'pi:bg-phoneIslandActive pi:dark:bg-phoneIslandActiveDark pi:hover:bg-gray-500 pi:dark:hover:bg-gray-50 pi:focus:ring-emerald-500 pi:dark:focus:ring-emerald-300 pi:text-primaryInvert pi:dark:text-primaryInvertDark pi:h-12 pi:w-12 pi:rounded-full',
      neutral:
        'pi:bg-transparent pi:enabled:hover:bg-gray-500 pi:enabled:hover:border-gray-500 pi:border pi:border-gray-700 pi:focus-visible:ring-0 pi:h-12 pi:w-12 pi:rounded-full',
      transparent:
        'pi:bg-transparent pi:dark:enabled:hover:bg-gray-700/30 pi:enabled:hover:bg-gray-300/70 pi:focus:ring-offset-gray-200 pi:dark:focus:ring-gray-500 pi:dark:focus:ring-gray-500 pi:focus:ring-gray-400 pi:text-secondaryNeutral pi:dark:text-secondaryNeutralDark pi:h-12 pi:w-12 pi:rounded-full',
      transparentSideView:
        'pi:bg-transparent pi:dark:enabled:hover:bg-gray-600 pi:enabled:hover:bg-gray-600 pi:focus:ring-offset-gray-200 pi:dark:focus:ring-gray-500 pi:dark:focus:ring-gray-500 pi:focus:ring-gray-400 pi:h-8 pi:w-8 pi:rounded-sm pi:text-iconWhite pi:dark:text-iconWhiteDark',
      transparentSettings:
        'pi:bg-transparent pi:dark:hover:bg-gray-600 pi:hover:bg-gray-300 pi:focus:ring-offset-gray-200 pi:dark:focus:ring-gray-500 pi:dark:focus:ring-gray-500 pi:focus:ring-gray-400 pi:dark:text-white pi:h-8 pi:w-8 pi:rounded-sm',
      gray: 'pi:dark:bg-gray-300 pi:bg-gray-700 pi:hover:bg-gray-800 pi:dark:hover:bg-gray-50 pi:focus:ring-gray-500 dark:focus:ring-gray-300 pi:text-gray-50 pi:dark:text-gray-900 pi:rounded-full pi:py-4 pi:px-4 pi:max-w-56',
    },
    background: {
      base: {
        default: 'pi:bg-gray-700 pi:dark:bg-gray-300',
      },
      active: {
        default: 'pi:bg-gray-500 pi:dark:bg-gray-50',
      },
    },
  }

  return (
    <>
      <button
        data-stop-propagation={true}
        className={classNames(
          active && classes.background.active[variant]
            ? classes.background.active[variant]
            : classes.background.base[variant] && classes.background.base[variant],
          classes.base,
          variant && classes.variant[variant],
          className && className,
          conference ? 'pi:font-medium' : 'pi:font-light',
        )}
        {...props}
      >
        {children}
      </button>
    </>
  )
}
