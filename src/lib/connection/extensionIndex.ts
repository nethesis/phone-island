// Copyright (C) 2026 Nethesis S.r.l.
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Index username -> extensions of the users store, kept up to date
 * incrementally: the extenUpdate handler used to rebuild it from all the
 * extensions (about one thousand on large systems) for every event.
 *
 * No imports on purpose: unit tested with node:test (see tests/).
 */

interface IndexableExtension {
  exten: string
  username: string
}

type ExtensionsMap = Record<string, IndexableExtension> | null | undefined

export class UserExtensionIndex {
  private byUser = new Map<string, Set<string>>()
  private ownerOf = new Map<string, string>()
  // The store extensions object the index reflects
  private source: ExtensionsMap = undefined

  /** Rebuilds the whole index from an extensions map */
  rebuild(extensions: ExtensionsMap): void {
    this.byUser = new Map()
    this.ownerOf = new Map()
    if (extensions) {
      Object.keys(extensions).forEach((key) => {
        const extension = extensions[key]
        if (extension) this.set(extension.exten ?? key, extension.username)
      })
    }
    this.source = extensions
  }

  /**
   * Applies `updates`, which turned the store extensions `before` into
   * `after`. When the index does not reflect `before` (the map was replaced in
   * another way, e.g. the full load at login) it is rebuilt from `after`.
   */
  applyUpdates(before: ExtensionsMap, after: ExtensionsMap, updates: IndexableExtension[]): void {
    if (this.source === undefined || this.source !== before) {
      this.rebuild(after)
      return
    }
    updates.forEach((update) => this.set(update.exten, update.username))
    this.source = after
  }

  /** Extensions of a user, empty when unknown */
  get(username: string): string[] {
    const extens = this.byUser.get(username)
    return extens ? Array.from(extens) : []
  }

  private set(exten: string, username: string): void {
    if (exten === undefined || exten === null) return
    const previousOwner = this.ownerOf.get(exten)
    if (previousOwner === username) return
    if (previousOwner !== undefined) {
      const previous = this.byUser.get(previousOwner)
      if (previous) {
        previous.delete(exten)
        if (previous.size === 0) this.byUser.delete(previousOwner)
      }
    }
    this.ownerOf.set(exten, username)
    let extens = this.byUser.get(username)
    if (!extens) {
      extens = new Set()
      this.byUser.set(username, extens)
    }
    extens.add(exten)
  }
}
