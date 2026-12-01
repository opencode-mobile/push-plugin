// The registered phones, kept in plugin storage. Adapted from opencode packages/core/src/push/list.ts (MIT), without
// the per-session bells and the server-wide pause, which the plugin's RPC does not offer.
import { agree, newServerKey } from "./crypto.ts"
import { validCallbackURL, type Options } from "./relays.ts"

export type Level = "all" | "attention" | "none"
export type Platform = "android" | "ios"

/** The JSON values plugin storage keeps. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** The part of `ctx.storage` the store uses. Keys are already scoped to the plugin by opencode. */
export interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: Json): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    readonly entries: ReadonlyArray<{ readonly key: string; readonly value: unknown }>
    readonly next?: string
  }>
}

export interface Device {
  readonly id: string
  readonly name: string
  readonly platform: Platform
  readonly callbackURL: string
  readonly expiresAt: number
  /** The phone's public key, base64 X9.63. */
  readonly phoneKey: string
  /** The server's public key for this phone, base64 X9.63. */
  readonly serverKey: string
  /** The AES key both sides derived, base64. Never leaves the server. */
  readonly secret: string
  readonly settings: { readonly default: Level }
  readonly paused: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface Register {
  readonly callbackURL: string
  readonly expiresAt: number
  readonly publicKey: string
  readonly platform: Platform
  readonly name: string
  readonly settings?: { readonly default: Level }
}

export interface Patch {
  readonly paused?: boolean
  readonly settings?: { readonly default: Level }
}

// opencode may evaluate this module once per location while every instance shares one store, so callers recognise
// these errors by `tag`, never with `instanceof`.
export class InvalidError extends Error {
  readonly tag = "invalid"
  constructor(readonly reason: string) {
    super(reason)
  }
}

export class NotFoundError extends Error {
  readonly tag = "not_found"
  constructor(readonly deviceID: string) {
    super(`No phone registered with ID ${deviceID}.`)
  }
}

export const isInvalid = (error: unknown): error is InvalidError =>
  error instanceof Error &&
  (error as Partial<InvalidError>).tag === "invalid" &&
  typeof (error as InvalidError).reason === "string"

export const isNotFound = (error: unknown): error is NotFoundError =>
  error instanceof Error &&
  (error as Partial<NotFoundError>).tag === "not_found" &&
  typeof (error as NotFoundError).deviceID === "string"

/** Which phones were sent a notification, so a clear goes only to them. */
export interface Sent {
  readonly sessionID: string
  readonly devices: ReadonlyArray<string>
}

export const deviceIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const devicePrefix = "device:"
const sentPrefix = "sent:"
const deviceKey = (id: string) => devicePrefix + id
const sentKey = (id: string) => sentPrefix + id

const levels: ReadonlyArray<unknown> = ["all", "attention", "none"]
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isString = (value: unknown): value is string => typeof value === "string"

export function decodeDevice(value: unknown): Device | undefined {
  if (!isRecord(value)) return undefined
  const settings = value.settings
  if (
    !isString(value.id) ||
    !deviceIDPattern.test(value.id) ||
    !isString(value.name) ||
    (value.platform !== "android" && value.platform !== "ios") ||
    !isString(value.callbackURL) ||
    !isTime(value.expiresAt) ||
    !isString(value.phoneKey) ||
    !isString(value.serverKey) ||
    !isString(value.secret) ||
    !isRecord(settings) ||
    !levels.includes(settings.default) ||
    typeof value.paused !== "boolean" ||
    !isTime(value.createdAt) ||
    !isTime(value.updatedAt)
  )
    return undefined
  return value as unknown as Device
}

function decodeSent(value: unknown): Sent | undefined {
  if (!isRecord(value) || !isString(value.sessionID) || !Array.isArray(value.devices)) return undefined
  if (!value.devices.every(isString)) return undefined
  return { sessionID: value.sessionID, devices: value.devices }
}

const toJson = (device: Device): Json => ({ ...device, settings: { ...device.settings } })

/** Runs one task at a time, in order. */
export class Lock {
  private tail: Promise<unknown> = Promise.resolve()
  run<A>(task: () => Promise<A>): Promise<A> {
    const result = this.tail.then(task, task)
    this.tail = result.catch(() => undefined)
    return result
  }
}

export interface StoreOptions {
  readonly storage: () => Storage
  readonly now?: () => number
}

export class Store {
  private readonly lock = new Lock()
  private readonly now: () => number

  constructor(private readonly options: StoreOptions) {
    this.now = options.now ?? Date.now
  }

  private get storage() {
    return this.options.storage()
  }

  private async scanAll(prefix: string) {
    const entries: { key: string; value: unknown }[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.storage.scan({ prefix, after, limit: 1000 })
      entries.push(...page.entries)
      if (page.next === undefined || page.entries.length === 0) return entries
      after = page.next
    }
  }

  private async read(id: string) {
    return decodeDevice(await this.storage.get(deviceKey(id)))
  }

  /** Every live phone. Expired or unreadable records are removed on the way. */
  private async readAll() {
    const now = this.now()
    const devices: Device[] = []
    for (const entry of await this.scanAll(devicePrefix)) {
      const device = decodeDevice(entry.value)
      if (!device || device.expiresAt <= now) {
        await this.storage.remove(entry.key)
        continue
      }
      devices.push(device)
    }
    return devices
  }

  register(id: string, input: Register, options: Options): Promise<{ publicKey: string }> {
    return this.lock.run(async () => {
      const now = this.now()
      if (!deviceIDPattern.test(id)) throw new InvalidError("deviceID must be a lowercase canonical UUID")
      if (!validCallbackURL(input.callbackURL, options))
        throw new InvalidError("callbackURL must be a /v2/notify/ URL on a notification relay")
      if (!isTime(input.expiresAt) || input.expiresAt <= now) throw new InvalidError("expiresAt must be in the future")

      const found = await this.read(id)
      const existing = found && found.expiresAt > now ? found : undefined
      const settings = input.settings ?? existing?.settings ?? { default: "all" as const }
      if (existing && existing.phoneKey === input.publicKey) {
        await this.storage.set(
          deviceKey(id),
          toJson({
            ...existing,
            name: input.name,
            platform: input.platform,
            callbackURL: input.callbackURL,
            expiresAt: input.expiresAt,
            settings,
            updatedAt: now,
          }),
        )
        return { publicKey: existing.serverKey }
      }

      const agreement = agree(newServerKey(), input.publicKey, id)
      if (!agreement) throw new InvalidError("publicKey must be a base64 uncompressed P-256 public key")
      const device: Device = {
        id,
        name: input.name,
        platform: input.platform,
        callbackURL: input.callbackURL,
        expiresAt: input.expiresAt,
        phoneKey: input.publicKey,
        serverKey: agreement.serverKey,
        secret: agreement.secret,
        settings,
        paused: existing?.paused ?? false,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      await this.storage.set(deviceKey(id), toJson(device))
      return { publicKey: device.serverKey }
    })
  }

  remove(id: string): Promise<void> {
    return this.lock.run(async () => {
      if (!deviceIDPattern.test(id)) throw new InvalidError("deviceID must be a lowercase canonical UUID")
      await this.storage.remove(deviceKey(id))
    })
  }

  /** Removes the phone after its relay answered gone, unless it has registered a new callback URL since. */
  removeGone(id: string, callbackURL: string): Promise<void> {
    return this.lock.run(async () => {
      const device = await this.read(id)
      if (!device || device.callbackURL !== callbackURL) return
      await this.storage.remove(deviceKey(id))
    })
  }

  update(id: string, patch: Patch): Promise<Device> {
    return this.lock.run(async () => {
      if (!deviceIDPattern.test(id)) throw new InvalidError("deviceID must be a lowercase canonical UUID")
      const device = await this.read(id)
      if (!device || device.expiresAt <= this.now()) throw new NotFoundError(id)
      const updated: Device = {
        ...device,
        paused: patch.paused ?? device.paused,
        settings: patch.settings ?? device.settings,
        updatedAt: this.now(),
      }
      await this.storage.set(deviceKey(id), toJson(updated))
      return updated
    })
  }

  async hasDevices(): Promise<boolean> {
    const page = await this.storage.scan({ prefix: devicePrefix, limit: 1 })
    return page.entries.length > 0
  }

  devices(): Promise<Device[]> {
    return this.lock.run(() => this.readAll())
  }

  async getSent(id: string): Promise<Sent | undefined> {
    return decodeSent(await this.storage.get(sentKey(id)))
  }

  async setSent(id: string, sent: Sent): Promise<void> {
    await this.storage.set(sentKey(id), { sessionID: sent.sessionID, devices: [...sent.devices] })
  }

  async removeSent(id: string): Promise<void> {
    await this.storage.remove(sentKey(id))
  }

  /** The notification ids sent for this top-level session. */
  async sentForSession(sessionID: string): Promise<string[]> {
    return (await this.scanAll(sentPrefix)).flatMap((entry) => {
      const sent = decodeSent(entry.value)
      return sent?.sessionID === sessionID ? [entry.key.slice(sentPrefix.length)] : []
    })
  }
}
