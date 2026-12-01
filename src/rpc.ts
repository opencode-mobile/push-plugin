// The RPC the OpenCode Mobile apps call: `POST /api/rpc/opencode-mobile-push/<method>` with `{"input": {...}}`.
// Inputs mirror core's `/api/experimental/push/device/:deviceID` endpoints, so the apps share code between the two.
//
// This module is plain data with no imports, so clients can read the contract without loading the plugin.

const level = { type: "string", enum: ["all", "attention", "none"] } as const
const settings = {
  type: "object",
  properties: { default: level },
  required: ["default"],
} as const
const empty = { type: "object", properties: {} } as const
const invalid = {
  type: "object",
  properties: { reason: { type: "string" } },
  required: ["reason"],
  additionalProperties: false,
} as const
const notFound = {
  type: "object",
  properties: { deviceID: { type: "string" } },
  required: ["deviceID"],
  additionalProperties: false,
} as const

/** Bumped only when the RPC changes in a way the apps must know about. */
export const protocol = 1

export const PushRpc = {
  id: "opencode-mobile-push",
  methods: {
    info: {
      input: empty,
      output: {
        type: "object",
        properties: { version: { type: "string" }, protocol: { type: "integer" } },
        required: ["version", "protocol"],
      },
    },
    register: {
      // Unknown keys are accepted and ignored, so a later app can send more.
      input: {
        type: "object",
        properties: {
          deviceID: { type: "string" },
          callbackURL: { type: "string" },
          expiresAt: { type: "integer", minimum: 0 },
          publicKey: { type: "string" },
          platform: { type: "string", enum: ["android", "ios"] },
          name: { type: "string" },
          settings,
        },
        required: ["deviceID", "callbackURL", "expiresAt", "publicKey", "platform", "name"],
      },
      output: {
        type: "object",
        properties: { publicKey: { type: "string" } },
        required: ["publicKey"],
      },
      errors: { invalid },
    },
    remove: {
      input: {
        type: "object",
        properties: { deviceID: { type: "string" } },
        required: ["deviceID"],
      },
      output: empty,
      errors: { invalid },
    },
    update: {
      input: {
        type: "object",
        properties: {
          deviceID: { type: "string" },
          paused: { type: "boolean" },
          settings,
        },
        required: ["deviceID"],
      },
      output: empty,
      errors: { invalid, not_found: notFound },
    },
  },
  events: {},
} as const

export type PushRpc = typeof PushRpc
