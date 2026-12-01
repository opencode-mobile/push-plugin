/** The OpenCode Mobile notification relay, the only origin a callback URL may be on unless options say otherwise. */
export const defaultRelays: ReadonlyArray<string> = ["https://opencode-mobile-release.web.app"]

export interface Options {
  /** Origins a phone's callback URL may be on. */
  readonly relays: ReadonlyArray<string>
  /** Also accepts `http://127.0.0.1:<port>` and `http://localhost:<port>`, for development and tests. */
  readonly allowLocalRelays: boolean
}

/** Extra relay origins, comma-separated. Added to the default list. */
export const relaysEnv = "OPENCODE_MOBILE_PUSH_RELAYS"
/** `1` accepts local relays. */
export const allowLocalRelaysEnv = "OPENCODE_MOBILE_PUSH_ALLOW_LOCAL_RELAYS"

/**
 * Plugin options that decide where the server may post. They come only from the server's environment, never from
 * `ctx.options`: opencode passes each location the options of its own config, and a repository's `.opencode` config
 * is one of them.
 */
export const securityOptionKeys: ReadonlyArray<string> = ["relays", "allowLocalRelays"]

// The token is base64url, the only characters the relay routes.
const notifyPath = /^\/v2\/notify\/[A-Za-z0-9_-]+$/
const localHosts = new Set(["127.0.0.1", "localhost"])

const isOrigin = (value: string) => {
  const url = URL.parse(value)
  return url !== null && url.protocol === "https:" && url.origin === value
}

/**
 * Reads the relay options from the server's environment. An invalid origin is left out and reported, so a typo never
 * widens what is allowed.
 */
export function readOptions(env: Readonly<Record<string, string | undefined>> = {}): {
  options: Options
  problems: string[]
} {
  const problems: string[] = []
  const relays = [...defaultRelays]
  for (const item of (env[relaysEnv] ?? "").split(",")) {
    const origin = item.trim()
    if (!origin) continue
    if (!isOrigin(origin)) {
      problems.push(`${relaysEnv}: an entry is not an https origin such as https://notify.example.org; left out`)
      continue
    }
    if (!relays.includes(origin)) relays.push(origin)
  }
  const local = env[allowLocalRelaysEnv]
  if (local !== undefined && local !== "" && local !== "0" && local !== "1")
    problems.push(`${allowLocalRelaysEnv} must be 1 or 0; local relays stay off`)
  return { options: { relays, allowLocalRelays: local === "1" }, problems }
}

/** The security options present in a config entry's options, which the plugin ignores. */
export function ignoredOptionKeys(raw: Readonly<Record<string, unknown>> | undefined): string[] {
  return securityOptionKeys.filter((key) => raw !== undefined && Object.hasOwn(raw, key))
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
