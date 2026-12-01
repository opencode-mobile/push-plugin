import { describe, expect, test } from "bun:test"
import { readOptions } from "../src/relays.ts"
import { InvalidError, NotFoundError, Store, type Register } from "../src/store.ts"
import { MemoryStorage, Phone } from "./helpers.ts"

const id = "3f1c2b8e-9d4a-4c6e-8b7f-2a1d0e9c8b7a"
const options = readOptions(undefined).options
const callbackURL = "https://opencode-mobile-release.web.app/v2/notify/token1"

function setup(start = 1_000_000) {
  const storage = new MemoryStorage()
  let now = start
  const store = new Store({ storage: () => storage, now: () => now })
  return { storage, store, advance: (ms: number) => (now += ms), now: () => now }
}

const input = (phone: Phone, extra: Partial<Register> = {}): Register => ({
  callbackURL,
  expiresAt: 2_000_000,
  publicKey: phone.publicKey,
  platform: "android",
  name: "Pixel",
  ...extra,
})

const reason = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof InvalidError) return error.reason
    throw error
  }
  throw new Error("expected InvalidError")
}

describe("register", () => {
  test("stores the phone and returns the server key the phone can agree with", async () => {
    const { store, storage } = setup()
    const phone = new Phone(id)
    const { publicKey } = await store.register(id, input(phone), options)
    const [device] = await store.devices()
    expect(device).toMatchObject({
      id,
      name: "Pixel",
      platform: "android",
      callbackURL,
      expiresAt: 2_000_000,
      phoneKey: phone.publicKey,
      serverKey: publicKey,
      settings: { default: "all" },
      paused: false,
      createdAt: 1_000_000,
      updatedAt: 1_000_000,
    })
    expect(phone.sharedKey(publicKey).toString("base64")).toBe(device.secret)
    expect(Array.from(storage.map.keys())).toEqual([`device:${id}`])
  })

  test("again with the same phone key keeps the server key and secret", async () => {
    const { store, advance } = setup()
    const phone = new Phone(id)
    const first = await store.register(id, input(phone), options)
    const before = (await store.devices())[0]
    advance(10)
    const second = await store.register(
      id,
      input(phone, { name: "Pixel 2", callbackURL: callbackURL + "x", expiresAt: 3_000_000, platform: "ios" }),
      options,
    )
    const after = (await store.devices())[0]
    expect(second.publicKey).toBe(first.publicKey)
    expect(after.secret).toBe(before.secret)
    expect(after).toMatchObject({
      name: "Pixel 2",
      platform: "ios",
      callbackURL: callbackURL + "x",
      expiresAt: 3_000_000,
      createdAt: 1_000_000,
      updatedAt: 1_000_010,
    })
  })

  test("with a new phone key makes a new server key and keeps paused and created", async () => {
    const { store, advance } = setup()
    const first = await store.register(id, input(new Phone(id), { settings: { default: "attention" } }), options)
    await store.update(id, { paused: true })
    advance(10)
    const phone = new Phone(id)
    const second = await store.register(id, input(phone), options)
    const device = (await store.devices())[0]
    expect(second.publicKey).not.toBe(first.publicKey)
    expect(phone.sharedKey(second.publicKey).toString("base64")).toBe(device.secret)
    // Settings carry over when the phone does not send them, as in core.
    expect(device).toMatchObject({ paused: true, createdAt: 1_000_000, settings: { default: "attention" } })
  })

  test("settings in the request win", async () => {
    const { store } = setup()
    const phone = new Phone(id)
    await store.register(id, input(phone, { settings: { default: "attention" } }), options)
    await store.register(id, input(phone, { settings: { default: "none" } }), options)
    expect((await store.devices())[0].settings).toEqual({ default: "none" })
  })

  test("rejects bad input with core's reasons", async () => {
    const { store, storage } = setup()
    const phone = new Phone(id)
    expect(await reason(store.register("NOT-A-UUID", input(phone), options))).toBe(
      "deviceID must be a lowercase canonical UUID",
    )
    expect(await reason(store.register(id.toUpperCase(), input(phone), options))).toBe(
      "deviceID must be a lowercase canonical UUID",
    )
    expect(
      await reason(store.register(id, input(phone, { callbackURL: "https://relay.example.com/v2/notify/a" }), options)),
    ).toBe("callbackURL must be a /v2/notify/ URL on a notification relay")
    expect(await reason(store.register(id, input(phone, { expiresAt: 1_000_000 }), options))).toBe(
      "expiresAt must be in the future",
    )
    expect(await reason(store.register(id, input(phone, { publicKey: "AAAA" }), options))).toBe(
      "publicKey must be a base64 uncompressed P-256 public key",
    )
    expect(storage.map.size).toBe(0)
  })
})

describe("remove", () => {
  test("forgets the phone, and a missing phone is fine", async () => {
    const { store } = setup()
    await store.register(id, input(new Phone(id)), options)
    await store.remove(id)
    await store.remove(id)
    expect(await store.devices()).toEqual([])
    expect(await store.hasDevices()).toBe(false)
  })

  test("removeGone keeps a phone that registered a new callback since", async () => {
    const { store } = setup()
    const phone = new Phone(id)
    await store.register(id, input(phone), options)
    await store.register(id, input(phone, { callbackURL: callbackURL + "new" }), options)
    await store.removeGone(id, callbackURL)
    expect(await store.devices()).toHaveLength(1)
    await store.removeGone(id, callbackURL + "new")
    expect(await store.devices()).toHaveLength(0)
  })
})

describe("update", () => {
  test("changes paused and settings", async () => {
    const { store, advance } = setup()
    await store.register(id, input(new Phone(id)), options)
    advance(5)
    const updated = await store.update(id, { paused: true })
    expect(updated).toMatchObject({ paused: true, settings: { default: "all" }, updatedAt: 1_000_005 })
    await store.update(id, { settings: { default: "attention" } })
    expect((await store.devices())[0]).toMatchObject({ paused: true, settings: { default: "attention" } })
  })

  test("a missing or expired phone is not found", async () => {
    const { store, advance } = setup()
    expect(store.update(id, { paused: true })).rejects.toBeInstanceOf(NotFoundError)
    await store.register(id, input(new Phone(id)), options)
    advance(1_000_000)
    expect(store.update(id, { paused: true })).rejects.toBeInstanceOf(NotFoundError)
  })
})

describe("devices", () => {
  test("drops expired and unreadable records", async () => {
    const { store, storage, advance } = setup()
    const other = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d"
    await store.register(id, input(new Phone(id)), options)
    await store.register(other, input(new Phone(other), { expiresAt: 5_000_000 }), options)
    await storage.set("device:broken", { id: "broken" })
    expect((await store.devices()).map((device) => device.id)).toEqual([id, other])
    expect(storage.map.has("device:broken")).toBe(false)
    advance(1_500_000)
    expect((await store.devices()).map((device) => device.id)).toEqual([other])
    expect(storage.map.has(`device:${id}`)).toBe(false)
  })

  test("survives a new store over the same storage, as after a restart", async () => {
    const { store, storage } = setup()
    const phone = new Phone(id)
    const { publicKey } = await store.register(id, input(phone), options)
    const restarted = new Store({ storage: () => storage, now: () => 1_000_001 })
    const [device] = await restarted.devices()
    expect(device.serverKey).toBe(publicKey)
    expect((await restarted.register(id, input(phone), options)).publicKey).toBe(publicKey)
  })

  test("reads every page of a long list", async () => {
    const { store } = setup()
    const ids = Array.from({ length: 1205 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`)
    const phone = new Phone(ids[0])
    for (const deviceID of ids) await store.register(deviceID, input(phone), options)
    expect(await store.devices()).toHaveLength(1205)
  })
})

describe("sent records", () => {
  test("are found by session", async () => {
    const { store } = setup()
    await store.setSent("per_1", { sessionID: "ses_a", devices: [id] })
    await store.setSent("frm_1", { sessionID: "ses_a", devices: [id] })
    await store.setSent("per_2", { sessionID: "ses_b", devices: [id] })
    expect((await store.sentForSession("ses_a")).sort()).toEqual(["frm_1", "per_1"])
    await store.removeSent("per_1")
    expect(await store.getSent("per_1")).toBeUndefined()
    expect(await store.getSent("frm_1")).toEqual({ sessionID: "ses_a", devices: [id] })
  })
})
