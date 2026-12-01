# OpenCode Mobile push plugin

An opencode server plugin that sends push notifications to the OpenCode Mobile apps for Android and iOS. Your phone
gets a notification when a session asks for permission, asks a question, or finishes a turn, and the notification
goes away once you answer on any client.

opencode has push notifications built in (`/api/experimental/push`). This plugin does the same job for servers whose
built-in push doesn't accept the OpenCode Mobile notification relay yet. It sends the same messages, with the same
encryption, so the apps read both the same way. When the server's built-in push accepts the relay, the apps use it
and stop using this plugin. See [Relation to built-in push](#relation-to-built-in-push).

## Install

You need an opencode v2 server (tested with 2.4.3) with a server password, which the apps need anyway.

```sh
opencode plugin add 'github:opencode-mobile/push-plugin#semver:^1'
opencode plugin list
```

`plugin list` should show `opencode-mobile-push`. Then turn on notifications for this server in the app. The app finds
the plugin by calling its `info` method.

The OpenCode Mobile apps can also do this for you. When a server has neither built-in push nor the plugin, the
notification settings offer **Set up**, which starts a session that asks the agent to run the two commands above. You
approve the shell command in the app.

`#semver:^1` follows the release tags. opencode checks for a newer `v1.x.y` tag on startup and every 24 hours, installs
it and reloads the plugin. It never moves to `v2`.

## Options

The plugin works without options. To set them, use the object form of the entry in your global
`~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "github:opencode-mobile/push-plugin#semver:^1",
      "options": { "relays": ["https://opencode-mobile-release.web.app"], "allowLocalRelays": false },
    },
  ],
}
```

| Option             | Default                                       | Meaning                                                                                              |
| ------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `relays`           | `["https://opencode-mobile-release.web.app"]` | The https origins a phone's callback URL may use. The list replaces the default.                     |
| `allowLocalRelays` | `false`                                       | Also accept `http://127.0.0.1:<port>` and `http://localhost:<port>`. For development and tests only. |

An option with the wrong type is ignored with a warning in the server log, and its default applies. A typo never
widens what the plugin accepts.

opencode starts the plugin once per directory, and a repository's `.opencode/opencode.jsonc` can give the plugin
different options in that directory. The plugin API doesn't say which config options came from, so the plugin uses
the options of the first instance that loads and ignores the rest until the server restarts or the plugin version
changes. The first instance is the directory that gets the first request after the server starts, usually the
server's default directory. Set the options in your global config only, and don't start the server in a repository
whose `.opencode` config you don't trust.

## How it works

1. The app creates a P-256 key pair for this server, gets a callback URL from the relay, and calls the plugin's
   `register` method with the URL and its public key.
2. The plugin makes its own key pair for that phone, derives a shared AES-256 key, keeps that key, and returns its
   public key.
3. The plugin watches the server's events. For a permission request, a question, or a finished or failed turn, it
   builds the message, encrypts it for each phone that wants it, and POSTs `{"box": "..."}` to the phone's callback
   URL.
4. The relay forwards the box to the phone through Firebase Cloud Messaging. The app decrypts it and shows the
   notification.
5. When the request is answered, the form is replied to, the user sends a new prompt, or the session is archived or
   deleted, the plugin sends a silent `clear` to the phones that got the notification.

The messages follow opencode's push format ([`specs/v2/push.md`](https://github.com/anomalyco/opencode/blob/dev/specs/v2/push.md)
on `dev`): types `permission`, `form`, `turn` and `clear`, the same envelope keys, the same 2,600-byte limit and the same
order of cuts when a message is too big.

Delivery follows core too. A relay answer of 5xx or a network error is retried up to 3 times, a second apart. 404 or 410
means the phone is gone, and the plugin deletes it. Other 4xx answers are logged and dropped.

opencode starts a global plugin once for each directory (location) it opens, and every instance receives the events
of every location. The instances in one server process share one watcher and device list, and handle each event once,
so a phone never gets the same notification twice.

## Privacy and security

- The relay and Firebase only see an encrypted box. The message inside, with the session title, the command asking for
  permission or the end of the agent's reply, is readable only by the phone.
- Each box is AES-256-GCM with a fresh nonce, keyed by ECDH (P-256) and HKDF-SHA256, and bound to the phone's device ID.
  This is the same construction as opencode's built-in push.
- The plugin only posts to callback URLs on an allowed relay origin, over https, with a `/v2/notify/<token>` path and no
  user info, query or fragment. That stops a registration from turning the server into a client for arbitrary URLs.
- Registering needs the server password, like every other API call.
- Phones are stored in opencode's plugin storage, the `kv` table of opencode's database. opencode creates that file
  readable and writable by the server's user only (mode 0600). A record holds the device ID, name, platform, callback
  URL, expiry, both public keys, the shared key, the notification level, the paused flag and timestamps. The phone's
  private key never leaves the phone.
- Expired phones are deleted the next time the plugin reads the list.
- The plugin logs device IDs, event types and HTTP status codes only. It never logs callback URLs, keys, boxes or
  message text.

## RPC reference

The apps call the plugin over opencode's plugin RPC route. Every call is
`POST /api/rpc/opencode-mobile-push/<method>` with Basic auth and a JSON body `{"input": {...}}`. A success is
`200 {"output": {...}}`. No location query is needed; the plugin answers the same in every location.

The TypeScript definition is exported as `opencode-mobile-push-plugin/rpc`.

### `info`

Input `{}`. Output `{"version": "1.0.0", "protocol": 1}`. `version` is the plugin's version. `protocol` changes
only when the RPC changes in a way the apps must know about.

### `register`

Input, the same fields as core's `PUT /api/experimental/push/device/:deviceID` plus the device ID:

```json
{
  "deviceID": "3f1c2b8e-9d4a-4c6e-8b7f-2a1d0e9c8b7a",
  "callbackURL": "https://opencode-mobile-release.web.app/v2/notify/<token>",
  "expiresAt": 1798236290720,
  "publicKey": "<base64 X9.63, 65 bytes>",
  "platform": "android",
  "name": "Pixel 9",
  "settings": { "default": "all" }
}
```

Output `{"publicKey": "<the server's base64 X9.63 public key for this phone>"}`.

- `deviceID` is a lowercase canonical UUID. `expiresAt` is ms since the epoch. `settings.default` is `all`,
  `attention` (permissions and questions only) or `none`.
- Registering again with the same phone public key keeps the server key and the shared key, and updates the rest.
- A new phone public key makes a new server key. `paused` and the creation time carry over.
- Without `settings`, a new phone gets `all` and an existing one keeps its level.
- Unknown input keys are ignored.

### `remove`

Input `{"deviceID": "..."}`. Output `{}`. Removing a phone that isn't registered succeeds.

### `update`

Input `{"deviceID": "...", "paused"?: boolean, "settings"?: {"default": "all" | "attention" | "none"}}`. Output `{}`.

### Errors

Every error is an HTTP status with a JSON body whose `_tag` names the error class and whose `type` names the error.

Errors the plugin declares answer `400` with `_tag` `RpcError`:

```json
{
  "_tag": "RpcError",
  "type": "invalid",
  "message": "callbackURL must be a /v2/notify/ URL on a notification relay",
  "data": { "reason": "callbackURL must be a /v2/notify/ URL on a notification relay" }
}
```

| Method                         | `type`      | `data`       | When                                                              |
| ------------------------------ | ----------- | ------------ | ----------------------------------------------------------------- |
| `register`, `remove`, `update` | `invalid`   | `{reason}`   | Bad device ID, callback URL, public key or expiry. Reasons below. |
| `update`                       | `not_found` | `{deviceID}` | No live phone has that ID. Register again.                        |

The `reason` strings are the same as core's:

- `deviceID must be a lowercase canonical UUID`
- `callbackURL must be a /v2/notify/ URL on a notification relay`
- `expiresAt must be in the future`
- `publicKey must be a base64 uncompressed P-256 public key`

Errors from opencode itself, seen on opencode 2.4.3:

| Status | Body                                                                                                       | When                                                                                                                                                                                       |
| ------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `{"_tag":"RpcError","type":"rpc.unavailable","message":"RPC is unavailable: opencode-mobile-push"}`        | The plugin isn't installed, or is still loading. opencode loads plugins when a location gets its first request, so the first call after a server start can see this. Retry after a second. |
| 400    | `{"_tag":"RpcError","type":"rpc.invalid_input","message":"Missing key\n  at [\"callbackURL\"]"}`           | The input doesn't match the method's schema. `message` varies.                                                                                                                             |
| 400    | `{"_tag":"RpcError","type":"rpc.method_not_found","message":"Unknown RPC method: opencode-mobile-push.x"}` | The method doesn't exist, for example an older plugin.                                                                                                                                     |
| 400    | `{"_tag":"InvalidRequestError","message":"Expected a valid JSON body","kind":"Payload"}`                   | The body isn't JSON.                                                                                                                                                                       |
| 401    | `{"_tag":"UnauthorizedError","message":"Authentication required"}`                                         | Missing or wrong password.                                                                                                                                                                 |
| 500    | `{"_tag":"RpcInternalError","type":"rpc.internal","message":"RPC call failed"}`                            | A bug in the plugin. The server log has the details.                                                                                                                                       |

## Where the plugin differs from built-in push

The plugin uses only the public plugin API, so a few things work differently:

- **No per-session bells and no server-wide pause.** Core's push API also sets a level per session and pauses every
  phone at once. The plugin's RPC has the per-phone level and `paused` only.
- **Background work is only known from when the plugin started.** Core holds "Finished" while one of the session's own
  subagents runs, and lists running background jobs in `data.background`. The plugin learns about jobs from
  `experimental.job.updated` events and about running sessions from `session.execution.*` events. A job or subagent
  that was already running when the server or plugin started is missing until it changes state, so one "Finished"
  can arrive early in that case. `experimental.job.updated` is marked experimental by opencode and may change.
- **The last assistant text comes from events.** The plugin collects the text of the turn's last step from
  `session.step.started` and `session.text.ended`. If it missed those, it reads the session's context instead.
- **No `experimental.push.updated` event** when the device list changes.

The parent session chain uses `session.get`, as core does, and the plugin caches each session's parent.

## Relation to built-in push

Built-in push is the better path when it accepts the OpenCode Mobile relay: it needs nothing installed and supports
bells and pausing. Until then (see anomalyco/opencode#67493), the apps pick a path per server:

1. If `GET /api/experimental/push` answers 200 and `PUT /api/experimental/push/device/:deviceID` accepts the callback
   URL, they use built-in push.
2. Otherwise, if this plugin's `info` answers, they register through the plugin.
3. Otherwise, they offer to install the plugin.

If a server later accepts the relay in built-in push, the apps register there and call the plugin's `remove`, so each
event reaches the phone once. After that, you can uninstall the plugin with
`opencode plugin remove 'github:opencode-mobile/push-plugin#semver:^1'`.

## Releasing

1. Bump `version` in `package.json` and `src/version.ts` (a test checks they match).
2. Commit, then tag the commit `v1.x.y` and push the tag.

Installs made with `#semver:^1` pick up the new tag by themselves within a day, or right away with
`opencode plugin update`. A breaking change to the RPC or the options needs `v2.0.0` and a new install command.

## Development

```sh
bun install
bun run typecheck
bun test
```

The package has no runtime dependencies. opencode loads `src/index.ts` directly; `@opencode/plugin` is a dev dependency
used only for types.

To try a local checkout, add its directory to `plugins` in an opencode config, with `allowLocalRelays` for a relay on
your machine:

```jsonc
{ "plugins": [{ "package": "/path/to/push-plugin", "options": { "allowLocalRelays": true } }] }
```

opencode reloads a local plugin when its files change. The shared watcher lives on `globalThis` per plugin version, so
after editing anything but `src/index.ts`, bump the version in `package.json` and `src/version.ts` or restart the
server to run the new code.

## License

MIT. See [LICENSE](LICENSE).

The encryption, message building, size cutting, delivery and watcher logic are adapted from opencode's built-in push
(`packages/core/src/push/` in [anomalyco/opencode](https://github.com/anomalyco/opencode), MIT, Copyright (c) 2025
opencode). Its license is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
