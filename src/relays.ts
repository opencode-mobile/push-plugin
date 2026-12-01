/** The OpenCode Mobile notification relay, the only origin a callback URL may be on unless options say otherwise. */
export const defaultRelays: ReadonlyArray<string> = ["https://opencode-mobile-release.web.app"]

export interface Options {
  /** Origins a phone's callback URL may be on. */
  readonly relays: ReadonlyArray<string>
  /** Also accepts `http://127.0.0.1:<port>` and `http://localhost:<port>`, for development and tests. */
  readonly allowLocalRelays: boolean
}

// The token is base64url, the only characters the relay routes.
const notifyPath = /^\/v2\/notify\/[A-Za-z0-9_-]+$/
const localHosts = new Set(["127.0.0.1", "localhost"])

const isOrigin = (value: unknown): value is string => {
  if (typeof value !== "string") return false
  const url = URL.parse(value)
  return url !== null && url.protocol === "https:" && url.origin === value
}

/**
 * Reads the plugin's options. An option of the wrong type falls back to its default and is reported, so a typo never
 * widens what is allowed.
 */
export function readOptions(raw: Readonly<Record<string, unknown>> | undefined): {
  options: Options
  problems: string[]
} {
  const problems: string[] = []
  let relays = defaultRelays
  if (raw?.relays !== undefined) {
    if (Array.isArray(raw.relays) && raw.relays.every(isOrigin)) relays = raw.relays
    else problems.push("relays must be a list of https origins such as https://relay.example.com; using the default")
  }
  let allowLocalRelays = false
  if (raw?.allowLocalRelays !== undefined) {
    if (typeof raw.allowLocalRelays === "boolean") allowLocalRelays = raw.allowLocalRelays
    else problems.push("allowLocalRelays must be true or false; using false")
  }
  return { options: { relays, allowLocalRelays }, problems }
}

/**
 * The same check core runs on a callback URL: https, `href` round-trips, no userinfo, query or fragment, a
 * `/v2/notify/<token>` path, on an allowed relay. With `allowLocalRelays`, plain http on 127.0.0.1 or localhost passes
 * too.
 */
export function validCallbackURL(callbackURL: string, options: Options): boolean {
  const url = URL.parse(callbackURL)
  if (!url || url.href !== callbackURL) return false
  if (url.username || url.password || url.search || url.hash) return false
  if (!notifyPath.test(url.pathname)) return false
  if (url.protocol === "https:" && options.relays.includes(url.origin)) return true
  return options.allowLocalRelays && url.protocol === "http:" && localHosts.has(url.hostname)
}
