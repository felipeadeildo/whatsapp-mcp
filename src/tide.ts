// When the WhatsApp socket should be open. Cloudflare bills a Durable Object for every
// second an outbound socket keeps it in memory, and nothing while it sleeps. WhatsApp
// keeps what a linked device misses while it is offline and hands it over on the next
// connection, the way WhatsApp Web catches up when a laptop opens. So the socket stays
// open only while a lease holds it, and a linked account visits WhatsApp every few
// minutes to catch up. See ADR 0006.

/** What keeps the socket open. Each lease lasts until a time, or until released. */
export type Lease =
  // A QR code on the pairing page, waiting to be scanned.
  | "pairing"
  // The phone sending history after a link.
  | "history"
  // A visit to catch up, released when WhatsApp has handed over what it held.
  | "visit"
  // Someone using the account: an assistant, a REST client.
  | "use"

export interface TideOptions {
  /** How often a linked account visits WhatsApp. 0 keeps the socket open. */
  readonly visitEveryMs: number
  /** How often to check an open socket, and rebuild it if it dropped. */
  readonly heartbeatMs: number
  /** How long a visit may take before it gives up until the next one. */
  readonly visitMaxMs: number
}

export interface AccountState {
  /** A device is paired, so there is something to visit. */
  readonly linked: boolean
  /** A webhook wants events as they happen. */
  readonly live: boolean
  /**
   * When the last visit started, or null before the first. Kept by the caller in
   * storage: a sleeping object hibernates and loses its memory, and one that forgot
   * would visit on every wake.
   */
  readonly lastVisitAt: number | null
}

export interface Plan {
  readonly open: boolean
  /** A visit starts now; the caller stores `now` as the new `lastVisitAt`. */
  readonly visit: boolean
  /** When to plan again, or null when nothing is due. */
  readonly wakeAt: number | null
}

export class Tide {
  private readonly leases = new Map<Lease, number>()

  constructor(private readonly options: TideOptions) {}

  /** Keeps the socket open until `until`. A longer lease of the same kind wins. */
  hold(lease: Lease, until: number): void {
    this.leases.set(lease, Math.max(until, this.leases.get(lease) ?? until))
  }

  release(lease: Lease): void {
    this.leases.delete(lease)
  }

  /** Drops expired leases, starts a visit when one is due, and says what to do. */
  plan(now: number, account: AccountState): Plan {
    for (const [lease, until] of this.leases) {
      if (until <= now) this.leases.delete(lease)
    }
    const { visitEveryMs, heartbeatMs, visitMaxMs } = this.options
    const live = account.linked && (account.live || visitEveryMs === 0)
    // Counted from the start, so a visit that never catches up waits its turn too.
    const lastVisitAt = account.lastVisitAt ?? Number.NEGATIVE_INFINITY
    const visit = account.linked && !live && now - lastVisitAt >= visitEveryMs
    if (visit) this.hold("visit", now + visitMaxMs)
    if (live || this.leases.size > 0) return { open: true, visit, wakeAt: now + heartbeatMs }
    const wakeAt = account.linked ? lastVisitAt + visitEveryMs : null
    return { open: false, visit, wakeAt }
  }
}
