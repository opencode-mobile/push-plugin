import { describe, expect, test } from "bun:test"
import { defaultRelays, ignoredOptionKeys, readOptions, validCallbackURL } from "../src/relays.ts"

const defaults = readOptions(undefined).options
const local = readOptions({ OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS: "1" }).options
const relay = "https://opencode-mobile-release.web.app"

describe("callback URL", () => {
  test("accepts a notify URL on the default relay", () => {
    expect(defaultRelays).toEqual([relay])
    expect(validCallbackURL(`${relay}/v2/notify/AbC_-123`, defaults)).toBe(true)
  })

  test.each([
    ["another origin", "https://relay.example.com/v2/notify/abc"],
    ["http", "http://opencode-mobile-release.web.app/v2/notify/abc"],
    ["a port", `${relay}:8443/v2/notify/abc`],
    ["userinfo", "https://user:pass@opencode-mobile-release.web.app/v2/notify/abc"],
    ["a query", `${relay}/v2/notify/abc?x=1`],
    ["a fragment", `${relay}/v2/notify/abc#x`],
    ["a trailing slash", `${relay}/v2/notify/abc/`],
    ["no token", `${relay}/v2/notify/`],
    ["a dot in the token", `${relay}/v2/notify/a.b`],
    ["padding in the token", `${relay}/v2/notify/abc=`],
    ["another path", `${relay}/v1/notify/abc`],
    ["a dot segment", `${relay}/v2/x/../notify/abc`],
    ["upper-case host", "https://OPENCODE-MOBILE-RELEASE.web.app/v2/notify/abc"],
    ["not a URL", "not a url"],
    ["empty", ""],
  ])("rejects %s", (_, url) => {
    expect(validCallbackURL(url, defaults)).toBe(false)
    expect(validCallbackURL(url, local)).toBe(false)
  })

  test("an empty query passes, as in core, since URL.search is empty", () => {
    expect(validCallbackURL(`${relay}/v2/notify/abc?`, defaults)).toBe(true)
  })

  test("local relays need allowLocalRelays", () => {
    for (const url of [
      "http://127.0.0.1:8787/v2/notify/abc",
      "http://localhost:8787/v2/notify/abc",
      "http://127.0.0.1/v2/notify/abc",
    ]) {
      expect(validCallbackURL(url, defaults)).toBe(false)
      expect(validCallbackURL(url, local)).toBe(true)
    }
  })

  test("allowLocalRelays opens only loopback names", () => {
    expect(validCallbackURL("http://192.168.1.2:8787/v2/notify/abc", local)).toBe(false)
    expect(validCallbackURL("http://[::1]:8787/v2/notify/abc", local)).toBe(false)
    expect(validCallbackURL("http://localhost.example.com/v2/notify/abc", local)).toBe(false)
    expect(validCallbackURL("http://127.0.0.1:8787/v2/notify/abc?x", local)).toBe(false)
    expect(validCallbackURL("http://127.0.0.1:8787/other", local)).toBe(false)
    // The default relay still works.
    expect(validCallbackURL(`${relay}/v2/notify/abc`, local)).toBe(true)
  })
})

describe("options from the environment", () => {
  test("default to the built-in relay and no local relays", () => {
    expect(readOptions({})).toEqual({ options: { relays: defaultRelays, allowLocalRelays: false }, problems: [] })
    expect(readOptions(undefined).options).toEqual(defaults)
  })

  test("OPENCODE_MOBILE_PUSH_RELAYS adds origins to the default list", () => {
    const { options, problems } = readOptions({
      OPENCODE_MOBILE_PUSH_RELAYS: " https://relay.example.com, https://relay2.example.com ,,https://relay.example.com",
    })
    expect(problems).toEqual([])
    expect(options.relays).toEqual([relay, "https://relay.example.com", "https://relay2.example.com"])
    expect(validCallbackURL("https://relay2.example.com/v2/notify/abc", options)).toBe(true)
    expect(validCallbackURL(`${relay}/v2/notify/abc`, options)).toBe(true)
  })

  test.each([
    ["http", "http://relay.example.com"],
    ["a path", "https://relay.example.com/v2"],
    ["a trailing slash", "https://relay.example.com/"],
    ["userinfo", "https://user@relay.example.com"],
    ["not a URL", "relay.example.com"],
  ])("leaves out an entry with %s and reports it", (_, entry) => {
    const { options, problems } = readOptions({ OPENCODE_MOBILE_PUSH_RELAYS: `${entry},https://ok.example.com` })
    expect(options.relays).toEqual([relay, "https://ok.example.com"])
    expect(problems).toHaveLength(1)
    expect(problems[0]).not.toContain(entry)
  })

  test("OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS=1 is the only way to allow local relays", () => {
    expect(readOptions({ OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS: "1" }).options.allowLocalRelays).toBe(true)
    expect(readOptions({ OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS: "0" })).toMatchObject({
      options: { allowLocalRelays: false },
      problems: [],
    })
    for (const value of ["true", "yes", " 1"]) {
      const { options, problems } = readOptions({ OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS: value })
      expect(options.allowLocalRelays).toBe(false)
      expect(problems).toHaveLength(1)
    }
  })

  test("config options for relays are recognised so they can be ignored", () => {
    expect(ignoredOptionKeys(undefined)).toEqual([])
    expect(ignoredOptionKeys({ other: 1 })).toEqual([])
    expect(ignoredOptionKeys({ relays: [], allowLocalRelays: false })).toEqual(["relays", "allowLocalRelays"])
  })
})
