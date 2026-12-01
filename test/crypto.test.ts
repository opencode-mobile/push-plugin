import { describe, expect, test } from "bun:test"
import { createECDH } from "node:crypto"
import { agree, context, newServerKey, seal } from "../src/crypto.ts"
import vectors from "./fixtures/crypto-vectors.json"
import { open } from "./helpers.ts"

describe("crypto vectors", () => {
  test("use the core context string", () => {
    expect(vectors.context).toBe(context)
    expect(vectors.vectors.length).toBeGreaterThan(0)
  })

  for (const vector of vectors.vectors) {
    describe(vector.name, () => {
      const phone = createECDH("prime256v1")
      phone.setPrivateKey(Buffer.from(vector.phonePrivateKeyRawBase64, "base64"))

      test("derives the phone's public key", () => {
        expect(phone.getPublicKey("base64")).toBe(vector.phonePublicKeyX963Base64)
      })

      test("agrees on the shared key", () => {
        // ECDH is symmetric, so the phone's side of agree() derives the server's secret.
        const agreement = agree(phone, vector.serverPublicKeyX963Base64, vector.ref)
        expect(agreement?.secret).toBe(vector.sharedKeyBase64)
        expect(agreement?.serverKey).toBe(vector.phonePublicKeyX963Base64)
      })

      test("seals the exact box", () => {
        const nonce = Buffer.from(vector.box, "base64").subarray(0, 12)
        expect(seal(vector.sharedKeyBase64, vector.ref, vector.plaintext, nonce)).toBe(vector.box)
      })

      test("opens the box", () => {
        expect(open(Buffer.from(vector.sharedKeyBase64, "base64"), vector.ref, vector.box)).toBe(vector.plaintext)
      })
    })
  }
})

describe("agree", () => {
  const id = "3f1c2b8e-9d4a-4c6e-8b7f-2a1d0e9c8b7a"

  test("matches what the phone derives", () => {
    const server = newServerKey()
    const phone = newServerKey()
    const ours = agree(server, phone.getPublicKey("base64"), id)
    const theirs = agree(phone, server.getPublicKey("base64"), id)
    expect(ours?.secret).toBe(theirs!.secret)
    expect(ours?.serverKey).toBe(server.getPublicKey("base64"))
  })

  test("rejects keys that are not uncompressed P-256 points", () => {
    const server = newServerKey()
    const phone = newServerKey().getPublicKey()
    expect(agree(server, phone.toString("base64url"), id)).toBeUndefined()
    expect(agree(server, phone.toString("base64").replace(/=+$/, ""), id)).toBeUndefined()
    expect(agree(server, newServerKey().getPublicKey(undefined, "compressed").toString("base64"), id)).toBeUndefined()
    const offCurve = Buffer.from(phone)
    offCurve[64] ^= 1
    expect(agree(server, offCurve.toString("base64"), id)).toBeUndefined()
    expect(agree(server, "", id)).toBeUndefined()
  })

  test("binds the box to the device ID", () => {
    const secret = agree(newServerKey(), newServerKey().getPublicKey("base64"), id)!.secret
    const box = seal(secret, id, "{}")
    expect(() => open(Buffer.from(secret, "base64"), "another-id", box)).toThrow()
  })
})
