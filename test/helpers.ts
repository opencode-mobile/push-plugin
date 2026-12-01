import { createDecipheriv, createECDH, hkdfSync, type ECDH } from "node:crypto"
import { context } from "../src/crypto.ts"
import type { Json, Storage } from "../src/store.ts"

/** Plugin storage in memory, with the same prefix scan and paging as opencode's. */
export class MemoryStorage implements Storage {
  readonly map = new Map<string, Json>()

  async get(key: string) {
    const value = this.map.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }
  async set(key: string, value: Json) {
    this.map.set(key, structuredClone(value))
  }
  async remove(key: string) {
    this.map.delete(key)
  }
  async scan(options: { prefix: string; after?: string; limit?: number }) {
    const keys = Array.from(this.map.keys())
      .filter((key) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort()
    const limit = options.limit ?? 1000
    const page = keys.slice(0, limit)
    const entries = page.map((key) => ({ key, value: structuredClone(this.map.get(key)) }))
    return keys.length > limit ? { entries, next: page.at(-1) } : { entries }
  }
}

/** A phone: its key pair and the device ID it registers with. */
export class Phone {
  readonly ecdh: ECDH
  constructor(readonly id: string) {
    this.ecdh = createECDH("prime256v1")
    this.ecdh.generateKeys()
  }
  get publicKey() {
    return this.ecdh.getPublicKey("base64")
  }
  /** The key the phone derives from the server's public key, as the apps do. */
  sharedKey(serverKey: string) {
    const shared = this.ecdh.computeSecret(Buffer.from(serverKey, "base64"))
    return Buffer.from(hkdfSync("sha256", shared, Buffer.from(this.id, "utf8"), context, 32))
  }
  open(serverKey: string, box: string) {
    return open(this.sharedKey(serverKey), this.id, box)
  }
}

/** Opens a box the way the apps do. Throws when it does not authenticate. */
export function open(key: Buffer, id: string, box: string): string {
  const bytes = Buffer.from(box, "base64")
  const nonce = bytes.subarray(0, 12)
  const tag = bytes.subarray(bytes.length - 16)
  const ciphertext = bytes.subarray(12, bytes.length - 16)
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAAD(Buffer.from(`${context}:${id}`, "utf8"))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

export interface Posted {
  readonly url: string
  readonly body: { box: string; silent?: boolean }
}

/** A relay that records each POST and answers with the next status in `statuses` (200 once they run out). */
export function fakeRelay(statuses: Array<number | "error"> = []) {
  const posted: Posted[] = []
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    posted.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    const status = statuses.shift() ?? 200
    if (status === "error") throw new TypeError("network down")
    return new Response("{}", { status })
  }) as typeof globalThis.fetch
  return { posted, fetch }
}

export const silentLog = { warn: () => {} }
