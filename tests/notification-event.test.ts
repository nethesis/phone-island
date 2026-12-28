// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../utils' && context.parentURL?.endsWith('/src/events/SocketEvents.ts')) {
      return nextResolve('../utils/genericFunctions/eventDispatch.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const target = new EventTarget()
Object.assign(globalThis, { window: target })

const { dispatchNotification } = await import('../src/events/SocketEvents.ts')

let details: unknown[] = []
target.addEventListener('phone-island-notification', (event) => {
  details.push((event as CustomEvent).detail)
})

describe('notification center event', () => {
  beforeEach(() => {
    details = []
  })

  test('forwards the socket message unchanged in a single browser event', () => {
    const message = {
      action: 'created' as const,
      notification: {
        id: 27,
        type: 'missed_call',
        data: {
          number: '210',
          name: 'Test User',
          linkedid: '1798111232.23366',
          uniqueid: '1798111232.23366',
          origin: 'direct',
        },
        created_at: '2026-12-24T10:00:00Z',
        read: false,
      },
      unread_count: 8,
      alert: true,
    }
    const expected = structuredClone(message)

    dispatchNotification(message)

    assert.equal(details.length, 1)
    assert.equal(details[0], message)
    assert.deepEqual(details[0], expected)
  })

  for (const action of ['read_all', 'cleared'] as const) {
    test(`forwards ${action}, which carries no notification`, () => {
      dispatchNotification({ action, unread_count: 0, alert: false })

      assert.deepEqual(details, [{ action, unread_count: 0, alert: false }])
    })
  }

  test('forwards preferences_updated, whose notification is null', () => {
    const message = {
      action: 'preferences_updated' as const,
      alert: false,
      notification: null,
      unread_count: 3,
    }

    dispatchNotification(message)

    assert.equal(details.length, 1)
    assert.equal(details[0], message)
  })

  test('ignores a missing or non-object payload', () => {
    for (const payload of [undefined, null, '', 'created', 0, 8, true]) {
      assert.doesNotThrow(() => dispatchNotification(payload as any))
    }

    assert.equal(details.length, 0)
  })
})
