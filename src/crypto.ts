// Adapted from opencode packages/core/src/push/crypto.ts (MIT). The same calls, so a phone that reads core's boxes
// reads these.
import { createCipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from "node:crypto"

export const context = "OpenCode mobile notifications v2"

export interface Agreement {
  readonly serverKey: string
  readonly secret: string
}

/** Works out the key shared with a phone, or undefined when its public key is not a P-256 point. */
export function agree(server: ECDH, phoneKey: string, id: string): Agreement | undefined {
  const phone = Buffer.from(phoneKey, "base64")
  if (phone.toString("base64") !== phoneKey) return undefined
  if (phone.length !== 65 || phone[0] !== 4) return undefined
  let shared: Buffer
  try {
    // Throws when the bytes are not a point on the curve.
    shared = server.computeSecret(phone)
  } catch {
    return undefined
  }
  return {
    serverKey: server.getPublicKey("base64"),
    secret: Buffer.from(hkdfSync("sha256", shared, Buffer.from(id, "utf8"), context, 32)).toString("base64"),
  }
}

export function newServerKey(): ECDH {
  const server = createECDH("prime256v1")
  server.generateKeys()
  return server
}

/** Encrypts a message for one phone: base64 of nonce, ciphertext and tag. */
export function seal(secret: string, id: string, plaintext: string, nonce: Buffer = randomBytes(12)): string {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret, "base64"), nonce)
  cipher.setAAD(Buffer.from(`${context}:${id}`, "utf8"))
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64")
}
