import { describe, expect, test } from "bun:test"

import { Tide } from "../src/tide"

const MINUTE = 60_000
const options = { visitEveryMs: 5 * MINUTE, heartbeatMs: 30_000, visitMaxMs: MINUTE }
const unlinked = { linked: false, live: false, lastVisitAt: null }

function visitedAt(lastVisitAt: number | null) {
  return { linked: true, live: false, lastVisitAt }
}

describe("tide", () => {
  test("a linked account visits at once, then sleeps until the next visit", () => {
    const tide = new Tide(options)
    expect(tide.plan(0, visitedAt(null))).toEqual({ open: true, visit: true, wakeAt: 30_000 })

    tide.release("visit")
    expect(tide.plan(10_000, visitedAt(0))).toEqual({
      open: false,
      visit: false,
      wakeAt: 5 * MINUTE,
    })
    expect(tide.plan(5 * MINUTE, visitedAt(0))).toEqual({
      open: true,
      visit: true,
      wakeAt: 5 * MINUTE + 30_000,
    })
  })

  test("an object woken from hibernation keeps the turn of the last visit", () => {
    const woken = new Tide(options)
    expect(woken.plan(MINUTE, visitedAt(0))).toEqual({
      open: false,
      visit: false,
      wakeAt: 5 * MINUTE,
    })
  })

  test("a visit that never catches up ends, and the next one keeps its turn", () => {
    const tide = new Tide(options)
    tide.plan(0, visitedAt(null))
    expect(tide.plan(MINUTE, visitedAt(0))).toEqual({
      open: false,
      visit: false,
      wakeAt: 5 * MINUTE,
    })
  })

  test("a lease keeps the socket open until it runs out, and the longer one wins", () => {
    const tide = new Tide(options)
    tide.hold("use", 2 * MINUTE)
    tide.hold("use", MINUTE)
    expect(tide.plan(MINUTE + 1, visitedAt(0)).open).toBe(true)
    expect(tide.plan(2 * MINUTE, visitedAt(0))).toEqual({
      open: false,
      visit: false,
      wakeAt: 5 * MINUTE,
    })
  })

  test("an unlinked account never visits, and pairing ends with its lease", () => {
    const tide = new Tide(options)
    expect(tide.plan(0, unlinked)).toEqual({ open: false, visit: false, wakeAt: null })

    tide.hold("pairing", 3 * MINUTE)
    expect(tide.plan(MINUTE, unlinked).open).toBe(true)
    expect(tide.plan(3 * MINUTE, unlinked)).toEqual({ open: false, visit: false, wakeAt: null })
  })

  test("a live webhook or a zero interval keeps a linked account open, and never starts visits", () => {
    const live = new Tide(options)
    const withWebhook = { linked: true, live: true, lastVisitAt: null }
    expect(live.plan(0, withWebhook)).toEqual({ open: true, visit: false, wakeAt: 30_000 })
    expect(live.plan(10 * MINUTE, withWebhook).open).toBe(true)

    const always = new Tide({ ...options, visitEveryMs: 0 })
    expect(always.plan(10 * MINUTE, visitedAt(null))).toEqual({
      open: true,
      visit: false,
      wakeAt: 10 * MINUTE + 30_000,
    })
  })

  test("a live webhook does not keep an unlinked account open", () => {
    const tide = new Tide(options)
    expect(tide.plan(0, { ...unlinked, live: true })).toEqual({
      open: false,
      visit: false,
      wakeAt: null,
    })
  })
})
