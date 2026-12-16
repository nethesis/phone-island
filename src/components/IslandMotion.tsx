// Copyright (C) 2025 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { type ReactNode, FC, useMemo, useEffect, useRef, useState } from 'react'
import { RootState } from '../store'
import { useSelector } from 'react-redux'
import { motion } from 'framer-motion'
import { eventDispatch } from '../utils'
import { isNumberOnlyName } from '../lib/phone/conversation'
import { useStreamingAspectRatio } from '../utils/customHooks/useStreamingAspectRatio'
import { useIsomorphicLayoutEffect } from '../utils'
import { getStreamingPreviewHeight } from '../utils/streaming/previewSize'

export const IslandMotion: FC<IslandMotionProps> = ({ children }) => {
  // Retrieve needed stored variables
  const {
    incoming,
    outgoing,
    accepted,
    transferring,
    incomingWebRTC,
    incomingSocket,
    conferencing,
    throughQueue,
    queueName,
    queueNumber,
    displayName,
  } = useSelector((state: RootState) => state.currentCall)
  const { isListen } = useSelector((state: RootState) => state.listen)
  const { view, isOpen, actionsExpanded, sideViewIsVisible,transcriptionViewIsVisible, isFromStreaming, isExtraLarge } = useSelector(
    (state: RootState) => state.island,
  )
  const { activeAlertsCount, presentation } = useSelector(
    (state: RootState) => state.alerts.status,
  )
  const {
    variants,
    border_radius_collapsed,
    border_radius_expanded,
    border_radius_collapsed_conference,
    padding_x_collapsed,
    padding_y_collapsed,
    padding_expanded,
    alert_padding_expanded,
  } = useSelector((state: RootState) => state.motions)
  const { isActive } = useSelector((state: RootState) => state.conference)
  // video source calls: the island fits the picture of the source and the gate chooser
  const streamingAspectRatio = useStreamingAspectRatio()
  const { gateChooserOpen, contentHeight } = useSelector((state: RootState) => state.streaming)

  // the measured content height of a streaming view becomes the island height: with a
  // border-box island (host styles) its padding and border are added, with content-box not
  const islandRef = useRef<HTMLDivElement>(null)
  const [islandBox, setIslandBox] = useState({ borderBox: true, border: 2 })
  useIsomorphicLayoutEffect(() => {
    if (!islandRef.current) return
    const style = getComputedStyle(islandRef.current)
    const border =
      (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
    const borderBox = style.boxSizing === 'border-box'
    if (borderBox !== islandBox.borderBox || border !== islandBox.border) {
      setIslandBox({ borderBox, border })
    }
  }, [])
  const streamingHeight = (
    view: 'call' | 'streamingAnswer',
    padding: number,
    estimate: number,
  ): number =>
    contentHeight && contentHeight.view === view
      ? contentHeight.height + (islandBox.borderBox ? padding * 2 + islandBox.border : 0)
      : estimate

  const motionVariants = useMemo(() => {
    // Initial size
    let size: SizeTypes = {
      width: 0,
      height: 0,
      padding: padding_expanded,
    }

    switch (view) {
      case 'call':
        if (isOpen) {
          if (accepted && transferring && conferencing) {
            if (actionsExpanded) {
              size = {
                width: variants.call.expanded.transfer.actionsExpanded.width,
                height: variants.call.expanded.transfer.actionsExpanded.height,
              }
            } else {
              size = {
                width: variants.call.expanded.transfer.width,
                height: variants.call.expanded.transfer.height,
              }
            }
          } else if (accepted && actionsExpanded) {
            size = {
              width: variants.call.expanded.accepted.actionsExpanded.width,
              height: variants.call.expanded.accepted.actionsExpanded.height,
            }
          } else if (accepted && !isListen) {
            size = {
              width: variants.call.expanded.accepted.width,
              height: variants.call.expanded.accepted.height,
            }
          } else if (accepted && isListen) {
            size = {
              width: variants.call.expanded.listening.width,
              height: variants.call.expanded.listening.height,
            }
          } else if (incoming && !isFromStreaming) {
            const showIncomingQueueBadge =
              incoming && !accepted && throughQueue && Boolean(queueName || queueNumber)
            size = showIncomingQueueBadge && !isNumberOnlyName(displayName)
              ? {
                width: variants.call.expanded.incomingQueue.width,
                height: variants.call.expanded.incomingQueue.height,
              }
              : {
                width: variants.call.expanded.incoming.width,
                height: variants.call.expanded.incoming.height,
              }
          } else if ((incoming || outgoing) && isFromStreaming) {
            const streaming = incoming
              ? variants.call.expanded.incomingStreaming
              : variants.call.expanded.outgoingStreaming
            size = {
              width: streaming.width,
              height: streamingHeight(
                'call',
                padding_expanded,
                // until the content is measured
                streaming.height +
                  getStreamingPreviewHeight(streaming.previewWidth, streamingAspectRatio) +
                  (gateChooserOpen ? streaming.gatesHeight : 0),
              ),
            }
          } else if (outgoing && !isFromStreaming) {
            size = {
              width: variants.call.expanded.outgoing.width,
              height: variants.call.expanded.outgoing.height,
            }
          }
        } else {
          size = {
            width: variants.call.collapsed.width,
            height: variants.call.collapsed.height,
          }
        }
        break

      case 'keypad':
        size = isOpen
          ? {
            width: variants.keypad.expanded.width,
            height: variants.keypad.expanded.height,
          }
          : {
            width: variants.transfer.collapsed.width,
            height: variants.transfer.collapsed.height,
          }
        break

      case 'video':
        if (isOpen) {
          size = {
            width: variants.video.expanded.width,
            height: variants.video.expanded.height,
            padding: variants.video.expanded.padding,
          }
        } else {
          size = {
            width: variants.video.collapsed.width,
            height: variants.video.collapsed.height,
          }
        }
        break
      case 'transfer':
      case 'player':
      case 'recorder':
      case 'physicalPhoneRecorder':
      case 'settings':
      case 'conference':
        size = isOpen
          ? {
            width: variants[view].expanded.width,
            height: variants[view].expanded.height,
          }
          : {
            width: variants[view].collapsed.width,
            height: variants[view].collapsed.height,
          }
        break

      case 'switchDevice':
        size = isOpen
          ? {
            width: variants.switchDevice.expanded.width,
            height: variants.switchDevice.expanded.height,
          }
          : {
            width: variants.video.collapsed.width,
            height: variants.video.collapsed.height,
          }
        break

      case 'waitingConference':
        size = isOpen
          ? {
            width: variants.waitingConference.expanded.width,
            height: variants.waitingConference.expanded.height,
          }
          : {
            width: variants.waitingConference.collapsed.width,
            height: variants.waitingConference.collapsed.height,
          }
        break
      case 'streamingAnswer': {
        const streaming = isExtraLarge
          ? variants.streamingAnswer.extraLarge
          : variants.streamingAnswer.expanded
        size = isOpen
          ? {
            width: streaming.width,
            height: streamingHeight(
              'streamingAnswer',
              streaming.padding,
              // until the content is measured
              streaming.height +
                getStreamingPreviewHeight(streaming.previewWidth, streamingAspectRatio),
            ),
            padding: streaming.padding,
          }
          : {
            width: variants.streamingAnswer.collapsed.width,
            height: variants.streamingAnswer.collapsed.height,
          }
        break
      }
        case 'operatorBusy':
        size = isOpen
          ? {
            width: variants.operatorBusy.expanded.width,
            height: variants.operatorBusy.expanded.height,
          }
          : {
            width: variants.operatorBusy.collapsed.width,
            height: variants.operatorBusy.collapsed.height,
          }
        break
    }

    const isAlert: boolean = activeAlertsCount > 0

    if (presentation === 'toast') {
      const stripHeight = isAlert && isOpen && size.height > 0 ? variants.alerts.strip : 0
      return {
        width: `${size.width}px`,
        height: `${size.height + stripHeight}px`,
        borderRadius: isOpen
          ? `${border_radius_expanded}px`
          : isActive && view === 'waitingConference'
            ? `${border_radius_collapsed_conference}px`
            : `${border_radius_collapsed}px`,
        padding: isOpen
          ? size.padding != undefined
            ? `${size.padding}px`
            : `${padding_expanded}px`
          : `${padding_x_collapsed}px ${padding_y_collapsed}px`,
      }
    }

    return {
      width: `${size.width === 0 && isAlert ? variants.alerts.width : size.width}px`,
      height: `${
        // If there is an alert and the island is open put the correct height
        isAlert && isOpen
          ? variants.alerts.height +
          (size.height === 0 ? alert_padding_expanded * 2 : alert_padding_expanded)
          : size.height
        }px`,
      borderRadius: isOpen
        ? `${border_radius_expanded}px`
        : isActive && view === 'waitingConference'
          ? `${border_radius_collapsed_conference}px`
          : `${border_radius_collapsed}px`,
      padding: isOpen
        ? size.padding != undefined
          ? `${size.padding}px`
          : `${padding_expanded}px`
        : `${padding_x_collapsed}px ${padding_y_collapsed}px`,
    }
  }, [
    view,
    isOpen,
    accepted,
    transferring,
    actionsExpanded,
    isListen,
    incoming,
    outgoing,
    activeAlertsCount,
    presentation,
    variants,
    border_radius_collapsed,
    border_radius_expanded,
    padding_x_collapsed,
    padding_y_collapsed,
    padding_expanded,
    alert_padding_expanded,
    incomingWebRTC,
    incomingSocket,
    isActive,
    isFromStreaming,
    isExtraLarge,
    streamingAspectRatio,
    gateChooserOpen,
    contentHeight,
    islandBox,
    throughQueue,
    queueName,
    queueNumber,
    displayName,
  ])

  useEffect(() => {
    let sizeInformation: any = {}
    sizeInformation.width = motionVariants?.width
    sizeInformation.height = motionVariants?.height
    eventDispatch('phone-island-size-change', {
      sizeInformation,
    })
  }, [
    motionVariants,
    view,
    isOpen,
    accepted,
    transferring,
    actionsExpanded,
    isListen,
    incoming,
    outgoing,
    activeAlertsCount,
    variants,
    border_radius_collapsed,
    border_radius_expanded,
    padding_x_collapsed,
    padding_y_collapsed,
    padding_expanded,
    alert_padding_expanded,
    sideViewIsVisible,
    transcriptionViewIsVisible,
    incomingSocket,
    incomingWebRTC,
    isActive,
    isExtraLarge,
  ])

  return (
    <motion.div
      ref={islandRef}
      className={`${isOpen ? 'pi-cursor-grab' : 'pi-cursor-pointer'
        } pi-pointer-events-auto pi-overflow-hidden dark:pi-bg-gray-950 pi-bg-gray-50 pi-border pi-border-solid pi-border-gray-200 dark:pi-border-gray-800 pi-text-xs dark:pi-text-white pi-text-gray-900 hover:pi-shadow-2xl pi-rounded-3xl pi-transition-shadow`}
      animate={motionVariants}
      transition={{
        duration: 0.15,
        ease: 'easeOut',
      }}
    >
      {children}
    </motion.div>
  )
}

interface IslandMotionProps {
  children: ReactNode
}

type SizeTypes = {
  width: number
  height: number
  padding?: number
}

export default IslandMotion
