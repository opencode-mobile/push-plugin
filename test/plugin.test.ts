import { describe, expect, test } from "bun:test"
import { handlers } from "../src/handlers.ts"
import { isCurrent, processHub } from "../src/hub.ts"
import plugin from "../src/index.ts"
import { readOptions } from "../src/relays.ts"
import { PushRpc } from "../src/rpc.ts"
import { Store } from "../src/store.ts"
import { version } from "../src/version.ts"
import pkg from "../package.json"
import { MemoryStorage, Phone, silentLog } from "./helpers.ts"

const deviceID = "3f1c2b8e-9d4a-4c6e-8b7f-2a1d0e9c8b7a"

// What `context.error` returns, so a test can see which declared error a handler chose.
const fail = (type: string, message: string, data: Record<string, string>) => ({ failed: { type, message, data } })

function setup(env?: Record<string, string>) {
  const storage = new MemoryStorage()
  const store = new Store({ storage: () => storage })
  const { options } = readOptions(env)
  return handlers(store, () => options)
}

const register = (phone: Phone, extra: Record<string, unknown> = {}) => ({
  deviceID,
  callbackURL: "https://opencode-mobile-release.web.app/v2/notify/tok",
  expiresAt: Date.now() + 60_000,
  publicKey: phone.publicKey,
  platform: "ios",
  name: "iPhone",
  ...extra,
})

describe("package", () => {
  test("info reports the package version and protocol 1", async () => {
    expect(version).toBe(pkg.version)
    expect(await setup().info()).toEqual({ version: pkg.version, protocol: 1 })
  })

  test("exports only a server part and the RPC contract", () => {
    expect(Object.keys(pkg.exports)).toEqual([".", "./rpc"])
    expect(plugin.id).toBe("opencode-mobile-push")
    expect(typeof plugin.setup).toBe("function")
  })

  test("has no runtime dependencies", () => {
    expect((pkg as Record<string, unknown>).dependencies).toBeUndefined()
  })

  test("the RPC declares no reserved error names", () => {
    expect(PushRpc.id).toBe("opencode-mobile-push")
    expect(Object.keys(PushRpc.methods)).toEqual(["info", "register", "remove", "update"])
    for (const method of Object.values(PushRpc.methods))
      for (const name of Object.keys("errors" in method ? method.errors : {}))
        expect(name.startsWith("rpc.")).toBe(false)
  })
})

describe("RPC handlers", () => {
  test("register returns a server key the phone can use", async () => {
    const methods = setup()
    const phone = new Phone(deviceID)
    const result = (await methods.register(register(phone), fail)) as { publicKey: string }
    expect(Buffer.from(result.publicKey, "base64")).toHaveLength(65)
    expect(phone.sharedKey(result.publicKey)).toHaveLength(32)
  })

  test("register reports a bad callback as invalid with its reason", async () => {
    const methods = setup()
    const result = await methods.register(
      register(new Phone(deviceID), { callbackURL: "http://127.0.0.1:9/v2/notify/tok" }),
      fail,
    )
    const reason = "callbackURL must be a /v2/notify/ URL on a notification relay"
    expect(result).toEqual({ failed: { type: "invalid", message: reason, data: { reason } } })
  })

  test("local relays pass with OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS=1", async () => {
    const methods = setup({ OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS: "1" })
    const result = await methods.register(
      register(new Phone(deviceID), { callbackURL: "http://127.0.0.1:9/v2/notify/tok" }),
      fail,
    )
    expect(result).toHaveProperty("publicKey")
  })

  test("register reports a bad device ID, key and expiry as invalid", async () => {
    const methods = setup()
    const phone = new Phone(deviceID)
    const reasons = await Promise.all([
      methods.register(register(phone, { deviceID: "phone-1" }), fail),
      methods.register(register(phone, { publicKey: "nope" }), fail),
      methods.register(register(phone, { expiresAt: 1 }), fail),
    ])
    expect(reasons.map((result) => (result as ReturnType<typeof fail>).failed.data.reason)).toEqual([
      "deviceID must be a lowercase canonical UUID",
      "publicKey must be a base64 uncompressed P-256 public key",
      "expiresAt must be in the future",
    ])
  })

  test("remove and update return {}", async () => {
    const methods = setup()
    await methods.register(register(new Phone(deviceID)), fail)
    expect(await methods.update({ deviceID, paused: true, settings: { default: "attention" } }, fail)).toEqual({})
    expect(await methods.remove({ deviceID }, fail)).toEqual({})
    expect(await methods.remove({ deviceID }, fail)).toEqual({})
  })

  test("update of an unknown phone is not_found", async () => {
    const result = await setup().update({ deviceID, paused: true }, fail)
    expect(result).toEqual({
      failed: { type: "not_found", message: `No phone registered with ID ${deviceID}.`, data: { deviceID } },
    })
  })

  test("recognises errors from another evaluation of the module", async () => {
    // opencode evaluates a local plugin once per location, so the shared store's error classes can differ from the
    // handler's. Fake a store whose errors are plain Errors with the same tag.
    const foreign = (tag: string, fields: Record<string, string>) => Object.assign(new Error("x"), { tag, ...fields })
    const store = {
      register: async () => {
        throw foreign("invalid", { reason: "expiresAt must be in the future" })
      },
      update: async () => {
        throw foreign("not_found", { deviceID })
      },
    } as unknown as Store
    const methods = handlers(store, () => readOptions(undefined).options)
    expect(await methods.register(register(new Phone(deviceID)), fail)).toMatchObject({ failed: { type: "invalid" } })
    expect(await methods.update({ deviceID }, fail)).toMatchObject({ failed: { type: "not_found" } })
  })

  test("remove with a malformed ID is invalid", async () => {
    const result = (await setup().remove({ deviceID: "x" }, fail)) as ReturnType<typeof fail>
    expect(result.failed.type).toBe("invalid")
  })
})

describe("process hub", () => {
  test("instances of one version share a hub; a new version takes over", () => {
    const first = processHub("test-1", silentLog)
    expect(processHub("test-1", silentLog)).toBe(first)
    expect(isCurrent(first)).toBe(true)
    const second = processHub("test-2", silentLog)
    expect(second).not.toBe(first)
    expect(isCurrent(first)).toBe(false)
    expect(isCurrent(second)).toBe(true)
  })
})
