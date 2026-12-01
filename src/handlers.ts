// The RPC methods, apart from opencode's plumbing so they can be tested on their own.
import type { Options } from "./relays.ts"
import { protocol } from "./rpc.ts"
import { InvalidError, NotFoundError, type Level, type Platform, type Store } from "./store.ts"
import { version } from "./version.ts"

/** Builds a declared RPC error, as `context.error` does. */
export type Fail<Type extends string> = (type: Type, message: string, data: Record<string, string>) => unknown

type Input = Record<string, unknown>

const settingsOf = (value: unknown): { default: Level } | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const level = (value as Input).default
  return level === "all" || level === "attention" || level === "none" ? { default: level } : undefined
}

// The RPC's JSON Schemas have already checked types and required keys; these only narrow them for TypeScript.
const text = (input: Input, key: string) => String(input[key])

export function handlers(store: Store, options: () => Options) {
  const invalid = (error: unknown, fail: Fail<"invalid">) => {
    if (error instanceof InvalidError) return fail("invalid", error.reason, { reason: error.reason })
    throw error
  }
  return {
    info: async () => ({ version, protocol }),
    register: async (input: Input, fail: Fail<"invalid">) => {
      try {
        return await store.register(
          text(input, "deviceID"),
          {
            callbackURL: text(input, "callbackURL"),
            expiresAt: Number(input.expiresAt),
            publicKey: text(input, "publicKey"),
            platform: input.platform as Platform,
            name: text(input, "name"),
            settings: settingsOf(input.settings),
          },
          options(),
        )
      } catch (error) {
        return invalid(error, fail)
      }
    },
    remove: async (input: Input, fail: Fail<"invalid">) => {
      try {
        await store.remove(text(input, "deviceID"))
        return {}
      } catch (error) {
        return invalid(error, fail)
      }
    },
    update: async (input: Input, fail: Fail<"invalid" | "not_found">) => {
      try {
        await store.update(text(input, "deviceID"), {
          paused: typeof input.paused === "boolean" ? input.paused : undefined,
          settings: settingsOf(input.settings),
        })
        return {}
      } catch (error) {
        if (error instanceof NotFoundError) return fail("not_found", error.message, { deviceID: error.deviceID })
        return invalid(error, fail)
      }
    },
  }
}
