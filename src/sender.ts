// Seals messages and posts them to the phones' relays. Adapted from opencode packages/core/src/push/sender.ts (MIT).
import { seal } from "./crypto.ts"
import { clearMessage, message, type Notification } from "./message.ts"
import type { Device, Level, Store } from "./store.ts"

/** Logs identifiers and status codes only: never URLs, keys, boxes or message text. */
export interface Log {
  warn(message: string, extra?: Record<string, string | number>): void
}

export interface SenderOptions {
  readonly store: Store
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: Log
  readonly timeoutMs?: number
  readonly retryDelayMs?: number
}

const attempts = 3

/** The level a phone wants for a session. The plugin has no per-session bells, so this is the phone's default. */
export const level = (device: Device): Level => device.settings.default

export function wants(device: Device, notification: Pick<Notification, "attention">): boolean {
  if (device.paused) return false
  const wanted = level(device)
  if (wanted === "none") return false
  if (wanted === "attention" && !notification.attention) return false
  return true
}

export class Sender {
  private readonly store: Store
  private readonly fetch: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly log: Log | undefined
  private readonly timeoutMs: number
  private readonly retryDelayMs: number
  private readonly pending = new Set<Promise<void>>()

  constructor(options: SenderOptions) {
    this.store = options.store
    this.fetch = options.fetch ?? fetch
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.log = options.log
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.retryDelayMs = options.retryDelayMs ?? 1_000
  }

  /** Sends to every phone that wants it, in the background. */
  send(notification: Notification): void {
    this.track(this.deliver(notification), "Failed to send a push notification")
  }

  /** Removes the notifications sent under these ids from the phones that got them, in the background. */
  clear(ids: ReadonlyArray<string>, time: number): void {
    if (ids.length === 0) return
    this.track(this.clearNow(ids, time), "Failed to clear a push notification")
  }

  /** Removes every notification sent for this top-level session, for when it is archived or deleted. */
  clearSession(sessionID: string, time: number): void {
    this.track(
      this.store.sentForSession(sessionID).then((ids) => this.clearNow(ids, time)),
      "Failed to clear a push notification",
    )
  }

  /** Resolves once every send and clear started so far has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled(Array.from(this.pending))
  }

  private track(work: Promise<void>, failure: string) {
    const tracked = work.catch((error: unknown) => {
      this.log?.warn(failure, { error: error instanceof Error ? error.name : "unknown" })
    })
    this.pending.add(tracked)
    void tracked.finally(() => this.pending.delete(tracked))
  }

  // The relay delivers a silent box without an alert: it only wakes the app.
  private async post(url: string, box: string, silent: boolean): Promise<number | undefined> {
    try {
      const response = await this.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(silent ? { box, silent } : { box }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      await response.text().catch(() => undefined)
      return response.status
    } catch {
      return undefined
    }
  }

  private async push(device: Device, text: string, silent: boolean) {
    const box = seal(device.secret, device.id, text)
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const status = await this.post(device.callbackURL, box, silent)
      if (status === 404 || status === 410) {
        this.log?.warn("relay says the phone is gone; removing it", { deviceID: device.id, status })
        return this.store.removeGone(device.id, device.callbackURL)
      }
      if (status !== undefined && status < 300) return
      if (status !== undefined && status < 500) {
        this.log?.warn("relay rejected a push notification", { deviceID: device.id, status })
        return
      }
      if (attempt < attempts) await this.sleep(this.retryDelayMs)
    }
    this.log?.warn("gave up sending a push notification", { deviceID: device.id, attempts })
  }

  private async deliver(notification: Notification) {
    const devices = (await this.store.devices()).filter((device) => wants(device, notification))
    if (devices.length === 0) return
    const previous = await this.store.getSent(notification.id)
    // Recorded before pushing, so a clear that comes while the pushes are in flight still reaches these phones.
    await this.store.setSent(notification.id, {
      sessionID: notification.sessionID,
      devices: Array.from(new Set([...(previous?.devices ?? []), ...devices.map((device) => device.id)])),
    })
    const text = message(notification)
    await Promise.all(devices.map((device) => this.push(device, text, false)))
  }

  private async clearNow(ids: ReadonlyArray<string>, time: number) {
    const cleared: { id: string; devices: ReadonlyArray<string> }[] = []
    for (const id of ids) {
      const sent = await this.store.getSent(id)
      await this.store.removeSent(id)
      if (sent) cleared.push({ id, devices: sent.devices })
    }
    if (cleared.length === 0) return
    const devices = await this.store.devices()
    await Promise.all(
      cleared.flatMap((item) =>
        devices
          .filter((device) => item.devices.includes(device.id))
          .map((device) => this.push(device, clearMessage([item.id], time), true)),
      ),
    )
  }
}
