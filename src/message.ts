// The message a phone decrypts, as specs/v2/push.md in opencode describes it. Adapted from opencode
// packages/core/src/push/sender.ts (MIT): the same keys, the same order of cuts and the same limits.

/** A reply sends `value`, or `label` when there is no value. */
export interface Choice {
  readonly label: string
  readonly value?: string
  readonly description?: string
}

/** One field of a form, under the form's own key names. */
export interface Field {
  readonly key: string
  readonly type: string
  readonly title?: string
  readonly description?: string
  /** True when a typed answer is accepted. */
  readonly custom?: true
  readonly options?: ReadonlyArray<Choice>
}

export interface Data {
  readonly requestID?: string
  readonly formID?: string
  /** The session that asked, which replies name; it may be a subagent's. */
  readonly replySessionID?: string
  readonly action?: string
  readonly resources?: ReadonlyArray<string>
  /** How many resources the request has, when some were left out. */
  readonly resourceCount?: number
  readonly save?: ReadonlyArray<string>
  readonly decisions?: ReadonlyArray<string>
  readonly message?: string
  readonly source?: { readonly type: "tool"; readonly messageID: string; readonly id: string }
  readonly kind?: string
  readonly fieldCount?: number
  /** A reply can be built from the message alone. Left out as soon as the message is too big. */
  readonly inlineReply?: true
  /** The form's first field. */
  readonly fields?: ReadonlyArray<Field>
  readonly outcome?: "succeeded" | "failed"
  readonly messageID?: string
  readonly idleMessageID?: string
  readonly text?: string
  readonly error?: {
    readonly type: string
    readonly message?: string
    readonly status?: number
    readonly retryAfterMs?: number
  }
  /** How many background jobs are still running under the session, by kind. */
  readonly background?: Readonly<Record<string, number>>
  /** Something in `data` was cut or left out; the full version can be read by id. */
  readonly truncated?: true
}

export interface Notification {
  /** What a later `clear` names: the permission request, the form, or the session for a finished turn. */
  readonly id: string
  readonly type: "turn" | "form" | "permission"
  /** The top-level session, and the folder it works in. */
  readonly sessionID: string
  readonly directory: string
  /** When the event happened, in ms since the epoch. */
  readonly time: number
  readonly title: string
  readonly body: string
  readonly data: Data
  /** True when the session waits on the person, so phones at level `attention` get it. */
  readonly attention: boolean
}

export const maxMessageBytes = 2600
const maxBodyChars = 200

const bytes = (text: string) => Buffer.byteLength(text, "utf8")

/**
 * Drops characters from the end of `text` until its JSON is at least `over` bytes shorter, then adds "…". Undefined
 * when nothing is left.
 */
export function shorten(text: string, over: number): string | undefined {
  const chars = Array.from(text)
  let dropped = 0
  while (chars.length > 0 && dropped < over + 3) {
    dropped += bytes(JSON.stringify(chars.pop())) - 2
  }
  if (chars.length === 0) return undefined
  return chars.join("") + "…"
}

type Over = (data: Data) => number
/** One cut, applied while the message is still too big. */
type Step = (data: Data, over: Over) => Data

/** Keeps resources in order while they fit. The first that doesn't is shortened if that fits, and the rest are dropped. */
const cutResources: Step = (data, over) => {
  const all = data.resources
  if (!all) return data
  const cut = (kept: ReadonlyArray<string>): Data => ({
    ...data,
    resources: kept,
    ...(kept.length < all.length && { resourceCount: all.length }),
    truncated: true,
  })
  const kept: string[] = []
  for (const item of all) {
    const by = over(cut([...kept, item]))
    if (by > 0) {
      const short = shorten(item, by)
      return cut(short === undefined ? kept : [...kept, short])
    }
    kept.push(item)
  }
  return cut(kept)
}

/** A cut to the form's field. `change` returns undefined when it has nothing to cut. */
const cutField =
  (change: (field: Field, over: (field: Field) => number) => Field | undefined): Step =>
  (data, over) => {
    const [field] = data.fields ?? []
    const cut = (field: Field): Data => ({ ...data, fields: [field], truncated: true })
    const next = field && change(field, (field) => over(cut(field)))
    return next ? cut(next) : data
  }

// In the order of specs/v2/push.md: bulk goes before small facts.
const steps: ReadonlyArray<Step> = [
  (data) => (data.inlineReply ? { ...data, inlineReply: undefined, truncated: true } : data),
  (data) => (data.text === undefined ? data : { ...data, text: undefined, truncated: true }),
  (data, over) => {
    if (data.error?.message === undefined) return data
    const marked: Data = { ...data, truncated: true }
    return { ...marked, error: { ...data.error, message: shorten(data.error.message, over(marked)) } }
  },
  cutResources,
  cutField((field) =>
    field.options?.some((option) => option.description !== undefined)
      ? { ...field, options: field.options.map((option) => ({ label: option.label, value: option.value })) }
      : undefined,
  ),
  cutField((field, over) =>
    field.description === undefined ? undefined : { ...field, description: shorten(field.description, over(field)) },
  ),
]

/**
 * The JSON the phone decrypts, cut so the box stays within the relay's limit. Anything cut or left out of `data` sets
 * `truncated: true`. Ids, the title and the body are never cut.
 */
export function message(notification: Notification): string {
  const chars = Array.from(notification.body)
  const body = chars.length > maxBodyChars ? chars.slice(0, maxBodyChars - 1).join("") + "…" : notification.body
  const make = (data: Data, directory?: string) =>
    JSON.stringify({
      v: 1,
      type: notification.type,
      id: notification.id,
      time: notification.time,
      sessionID: notification.sessionID,
      directory,
      ...(notification.attention && { attention: true }),
      title: notification.title,
      body,
      data,
    })
  const over: Over = (data) => bytes(make(data, notification.directory)) - maxMessageBytes
  const data = steps.reduce((data, step) => (over(data) > 0 ? step(data, over) : data), notification.data)
  if (over(data) <= 0) return make(data, notification.directory)
  return make({
    requestID: data.requestID,
    formID: data.formID,
    replySessionID: data.replySessionID,
    kind: data.kind,
    fieldCount: data.fieldCount,
    decisions: data.decisions,
    outcome: data.outcome,
    messageID: data.messageID,
    idleMessageID: data.idleMessageID,
    background: data.background,
    truncated: true,
  })
}

/** The silent message that removes notifications from the phones that got them. */
export function clearMessage(ids: ReadonlyArray<string>, time: number): string {
  return JSON.stringify({ v: 1, type: "clear", ids, time })
}
