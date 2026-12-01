import { describe, expect, test } from "bun:test"

import { Tide } from "../src/tide"

const MINUTE = 60_000
const options = { visitEveryMs: 5 * MINUTE, heartbeatMs: 30_000, visitMaxMs: MINUTE }
const linked = { linked: true, live: false }
const unlinked = { linked: false, live: false }

describe("tide", () => {
  test("a linked account visits at once, then sleeps until the next visit", () => {
    const tide = new Tide(options)
    expect(tide.plan(0, linked)).toEqual({ open: true, wakeAt: 30_000 })

    tide.release("visit")
    expect(tide.plan(10_000, linked)).toEqual({ open: false, wakeAt: 5 * MINUTE })
    expect(tide.plan(5 * MINUTE, linked)).toEqual({ open: true, wakeAt: 5 * MINUTE + 30_000 })
  })

  test("a visit that never catches up ends, and the next one keeps its turn", () => {
    const tide = new Tide(options)
    tide.plan(0, linked)
    expect(tide.plan(MINUTE, linked)).toEqual({ open: false, wakeAt: 5 * MINUTE })
  })

  test("a lease keeps the socket open until it runs out, and the longer one wins", () => {
    const tide = new Tide(options)
    tide.plan(0, linked)
    tide.release("visit")
    tide.hold("use", 2 * MINUTE)
    tide.hold("use", MINUTE)
    expect(tide.plan(MINUTE + 1, linked).open).toBe(true)
    expect(tide.plan(2 * MINUTE, linked)).toEqual({ open: false, wakeAt: 5 * MINUTE })
  })

  test("an unlinked account never visits, and pairing ends with its lease", () => {
    const tide = new Tide(options)
    expect(tide.plan(0, unlinked)).toEqual({ open: false, wakeAt: null })

    tide.hold("pairing", 3 * MINUTE)
    expect(tide.plan(MINUTE, unlinked).open).toBe(true)
    expect(tide.plan(3 * MINUTE, unlinked)).toEqual({ open: false, wakeAt: null })
  })

  test("a live webhook or a zero interval keeps a linked account open", () => {
    const live = new Tide(options)
    expect(live.plan(0, { linked: true, live: true })).toEqual({ open: true, wakeAt: 30_000 })
    expect(live.plan(10 * MINUTE, { linked: true, live: true }).open).toBe(true)

    const always = new Tide({ ...options, visitEveryMs: 0 })
    expect(always.plan(10 * MINUTE, linked)).toEqual({ open: true, wakeAt: 10 * MINUTE + 30_000 })
  })

  test("a live webhook does not keep an unlinked account open", () => {
    const tide = new Tide(options)
    expect(tide.plan(0, { linked: false, live: true })).toEqual({ open: false, wakeAt: null })
  })
})
