import { describe, expect, test } from "bun:test"
import type { Notification } from "../src/message.ts"
import { readOptions } from "../src/relays.ts"
import { Sender } from "../src/sender.ts"
import { Store, type Level } from "../src/store.ts"
import { fakeRelay, MemoryStorage, Phone } from "./helpers.ts"

const options = readOptions(undefined).options
const relay = "https://opencode-mobile-release.web.app/v2/notify/"

function setup(statuses: Array<number | "error"> = []) {
  const storage = new MemoryStorage()
  const store = new Store({ storage: () => storage })
  const { posted, fetch } = fakeRelay(statuses)
  const sleeps: number[] = []
  const warnings: Array<[string, Record<string, string | number> | undefined]> = []
  const sender = new Sender({
    store,
    fetch,
    sleep: async (ms) => void sleeps.push(ms),
    log: { warn: (message, extra) => warnings.push([message, extra]) },
  })
  const phones = new Map<string, { phone: Phone; serverKey: string }>()
  const add = async (deviceID: string, level: Level = "all") => {
    const phone = new Phone(deviceID)
    const { publicKey } = await store.register(
      deviceID,
      {
        callbackURL: relay + deviceID.slice(-8),
        expiresAt: Date.now() + 60_000,
        publicKey: phone.publicKey,
        platform: "ios",
        name: "Phone",
        settings: { default: level },
      },
      options,
    )
    phones.set(deviceID, { phone, serverKey: publicKey })
  }
  // Which phone each post went to, and what it read.
  const read = () =>
    posted.map((post) => {
      const entry = Array.from(phones.entries()).find(([deviceID]) => post.url === relay + deviceID.slice(-8))!
      const [deviceID, { phone, serverKey }] = entry
      return { deviceID, silent: post.body.silent, message: JSON.parse(phone.open(serverKey, post.body.box)) }
    })
  return { storage, store, sender, posted, sleeps, warnings, add, read }
}

const a = "00000000-0000-4000-8000-00000000000a"
const b = "00000000-0000-4000-8000-00000000000b"
const c = "00000000-0000-4000-8000-00000000000c"

const permission: Notification = {
  id: "per_1",
  type: "permission",
  sessionID: "ses_1",
  directory: "/Users/example/project",
  time: 100,
  title: "Title",
  body: "Needs permission: shell",
  data: {
    requestID: "per_1",
    replySessionID: "ses_1",
    action: "shell",
    resources: ["ls"],
    decisions: ["once", "reject"],
  },
  attention: true,
}
const turn: Notification = {
  id: "ses_1",
  type: "turn",
  sessionID: "ses_1",
  directory: "/Users/example/project",
  time: 200,
  title: "Title",
  body: "Finished",
  data: { outcome: "succeeded", idleMessageID: "msg_2" },
  attention: false,
}

describe("send", () => {
  test("posts {box} to each phone that wants it, sealed for that phone", async () => {
    const t = setup()
    await t.add(a, "all")
    await t.add(b, "attention")
    await t.add(c, "none")
    t.sender.send(permission)
    t.sender.send(turn)
    await t.sender.idle()
    const read = t.read()
    expect(
      read
        .filter((item) => item.message.type === "permission")
        .map((item) => item.deviceID)
        .sort(),
    ).toEqual([a, b])
    expect(read.filter((item) => item.message.type === "turn").map((item) => item.deviceID)).toEqual([a])
    for (const post of t.posted) expect(Object.keys(post.body)).toEqual(["box"])
    expect(read[0].message.data.requestID ?? read[0].message.data.outcome).toBeDefined()
  })

  test("skips paused phones", async () => {
    const t = setup()
    await t.add(a)
    await t.store.update(a, { paused: true })
    t.sender.send(permission)
    await t.sender.idle()
    expect(t.posted).toHaveLength(0)
  })

  test("does nothing without phones", async () => {
    const t = setup()
    t.sender.send(permission)
    await t.sender.idle()
    expect(t.posted).toHaveLength(0)
    expect(t.storage.map.size).toBe(0)
  })

  test("retries 5xx and network errors up to 3 times, a second apart", async () => {
    const t = setup([503, "error", 200])
    await t.add(a)
    t.sender.send(permission)
    await t.sender.idle()
    expect(t.posted).toHaveLength(3)
    expect(t.sleeps).toEqual([1000, 1000])
    // The same box each time.
    expect(new Set(t.posted.map((post) => post.body.box)).size).toBe(1)
  })

  test("gives up after 3 attempts and logs only ids", async () => {
    const t = setup([500, 502, 503, 200])
    await t.add(a)
    t.sender.send(permission)
    await t.sender.idle()
    expect(t.posted).toHaveLength(3)
    expect(t.warnings).toEqual([["gave up sending a push notification", { deviceID: a, attempts: 3 }]])
  })

  test("does not retry other 4xx", async () => {
    const t = setup([429])
    await t.add(a)
    t.sender.send(permission)
    await t.sender.idle()
    expect(t.posted).toHaveLength(1)
    expect(t.warnings).toEqual([["relay rejected a push notification", { deviceID: a, status: 429 }]])
    expect(await t.store.devices()).toHaveLength(1)
  })

  for (const status of [404, 410]) {
    test(`removes the phone on ${status}`, async () => {
      const t = setup([status])
      await t.add(a)
      t.sender.send(permission)
      await t.sender.idle()
      expect(t.posted).toHaveLength(1)
      expect(await t.store.devices()).toHaveLength(0)
    })
  }

  test("never logs URLs, keys or boxes", async () => {
    const t = setup([500, 500, 500, 404])
    await t.add(a)
    t.sender.send(permission)
    t.sender.send({ ...permission, id: "per_2" })
    await t.sender.idle()
    const logged = JSON.stringify(t.warnings)
    expect(logged).not.toContain("http")
    expect(logged).not.toContain(t.posted[0].body.box.slice(0, 16))
    expect(logged).not.toContain("Needs permission")
  })
})

describe("clear", () => {
  test("goes silently, only to the phones that got the notification", async () => {
    const t = setup()
    await t.add(a, "all")
    await t.add(b, "attention")
    t.sender.send(turn)
    await t.sender.idle()
    t.posted.length = 0
    t.sender.clear(["ses_1"], 300)
    await t.sender.idle()
    expect(t.read()).toEqual([
      { deviceID: a, silent: true, message: { v: 1, type: "clear", ids: ["ses_1"], time: 300 } },
    ])
    // Cleared once: a second clear sends nothing.
    t.posted.length = 0
    t.sender.clear(["ses_1"], 400)
    await t.sender.idle()
    expect(t.posted).toHaveLength(0)
  })

  test("of something never sent does nothing", async () => {
    const t = setup()
    await t.add(a)
    t.sender.clear(["per_9"], 1)
    await t.sender.idle()
    expect(t.posted).toHaveLength(0)
  })

  test("clearSession clears every notification of the session, one id each", async () => {
    const t = setup()
    await t.add(a)
    t.sender.send(permission)
    t.sender.send({ ...permission, id: "per_2", data: { ...permission.data, requestID: "per_2" } })
    t.sender.send({ ...permission, id: "per_3", sessionID: "ses_other" })
    await t.sender.idle()
    t.posted.length = 0
    t.sender.clearSession("ses_1", 500)
    await t.sender.idle()
    const ids = t.read().map((item) => item.message.ids)
    expect(ids.sort()).toEqual([["per_1"], ["per_2"]])
    expect(t.read().every((item) => item.silent === true)).toBe(true)
  })

  test("a phone that got the first push of an id still gets the clear after a resend", async () => {
    const t = setup()
    await t.add(a, "all")
    t.sender.send(turn)
    await t.sender.idle()
    await t.add(b, "all")
    t.sender.send({ ...turn, time: 250 })
    await t.sender.idle()
    t.posted.length = 0
    t.sender.clear(["ses_1"], 300)
    await t.sender.idle()
    expect(
      t
        .read()
        .map((item) => item.deviceID)
        .sort(),
    ).toEqual([a, b])
  })
})
