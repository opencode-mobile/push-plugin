// Turns server events into push messages. Adapted from opencode packages/core/src/push/watcher.ts (MIT).
//
// Core reads its own services; a plugin only has the public event stream and the plugin context. What replaces each:
// - the parent session chain: `session.get` (`parentID`), cached, since a session never changes its parent;
// - the last assistant text: the `session.step.started` and `session.text.ended` events of the turn's last step, with
//   `session.context` as a fallback;
// - `SessionBackground.outstanding`: running jobs from `experimental.job.updated`, and running sessions from
//   `session.execution.*`. Both are only known from when the plugin started.
import type { Data, Field, Notification } from "./message.ts"
import type { Log, Sender } from "./sender.ts"

// A client with the session already open reports the view the moment the turn ends, whether or not anyone is
// looking. Only a later view counts as the user having seen it.
const viewedAfter = 5_000

const bodies = {
  succeeded: "Finished",
  failed: "Failed",
} as const

/** An event as the plugin's `ctx.event.subscribe` delivers it. */
export interface Event {
  readonly id: string
  readonly type: string
  readonly created: number
  readonly data: any
}

export interface SessionInfo {
  readonly id: string
  readonly parentID?: string
  readonly title?: string
  readonly directory: string
}

export interface LastAssistant {
  readonly id: string
  readonly text: string
}

export interface WatcherOptions {
  readonly sender: Pick<Sender, "send" | "clear" | "clearSession">
  readonly hasDevices: () => Promise<boolean>
  readonly session: (sessionID: string) => Promise<SessionInfo>
  /** The session's newest assistant message, for when the plugin missed the turn's step events. */
  readonly lastAssistant?: (sessionID: string) => Promise<LastAssistant | undefined>
  readonly log?: Log
}

interface Job {
  readonly id: string
  readonly kind: string
  /** The session that owns the job; for a subagent, the parent. */
  readonly sessionID: string
  readonly childSessionID?: string
}

interface Item {
  readonly kind: string
  readonly sessionID: string
}

/** The event types the watcher reads. */
export const eventTypes = [
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.created",
  "session.inbox.enqueued",
  "session.viewed",
  "session.deleted",
  "session.archived",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.text.ended",
  "experimental.job.updated",
] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === "string"

export const messageIDFromEvent = (eventID: string) => eventID.replace(/^evt_/, "msg_")

/** The last 500 code points of a message's text, the excerpt core sends. */
export const excerpt = (text: string) => Array.from(text.trim()).slice(-500).join("")

export class Watcher {
  private readonly stepped = new Set<string>()
  // Permission requests each session is waiting on. An interrupted request gets no reply, so the end of the
  // session's execution clears its notification instead.
  private readonly asking = new Map<string, Set<string>>()
  // The assistant message of each session's latest step, and its text by ordinal.
  private readonly steps = new Map<string, { messageID: string; texts: Map<number, string> }>()
  private readonly active = new Set<string>()
  private readonly jobs = new Map<string, Job>()
  private readonly cancelled = new Set<string>()
  private readonly parents = new Map<string, string | null>()

  constructor(private readonly options: WatcherOptions) {}

  private get sender() {
    return this.options.sender
  }

  /** Handles one event. Never throws: a failure is logged by event type only. */
  async handle(event: Event): Promise<void> {
    try {
      await this.dispatch(event)
    } catch (error) {
      this.options.log?.warn("Failed to notify phones", {
        event: event.type,
        error: error instanceof Error ? error.name : "unknown",
      })
    }
  }

  private async dispatch(event: Event) {
    const data = isRecord(event.data) ? event.data : {}
    const sessionID = isString(data.sessionID) ? data.sessionID : undefined
    switch (event.type) {
      case "form.created":
        return this.question(data.form, event.created)
      case "permission.asked":
        return this.permission(data, event.created)
      case "permission.replied":
        if (sessionID && isString(data.requestID)) this.asking.get(sessionID)?.delete(data.requestID)
        if (isString(data.requestID)) this.sender.clear([data.requestID], event.created)
        return
      case "form.replied":
      case "form.cancelled":
        if (isString(data.id)) this.sender.clear([data.id], event.created)
        return
      case "session.inbox.enqueued":
        if (sessionID && isRecord(data.item) && data.item.type === "user") this.sender.clear([sessionID], event.created)
        return
      case "session.viewed":
        if (!sessionID || typeof data.idle !== "number") return
        if (event.created - data.idle < viewedAfter) return
        this.sender.clear([sessionID], event.created)
        return
      case "session.archived":
        if (sessionID) this.sender.clearSession(sessionID, event.created)
        return
      case "session.deleted":
        if (!sessionID) return
        this.stepped.delete(sessionID)
        this.asking.delete(sessionID)
        this.steps.delete(sessionID)
        this.active.delete(sessionID)
        this.parents.delete(sessionID)
        this.sender.clearSession(sessionID, event.created)
        return
      case "session.created":
        if (sessionID) this.parents.set(sessionID, isString(data.parentID) ? data.parentID : null)
        return
      case "session.execution.started":
        if (sessionID) this.active.add(sessionID)
        return
      case "session.step.started":
        if (!sessionID) return
        this.stepped.add(sessionID)
        if (isString(data.assistantMessageID))
          this.steps.set(sessionID, { messageID: data.assistantMessageID, texts: new Map() })
        return
      case "session.text.ended": {
        if (!sessionID || !isString(data.text) || typeof data.ordinal !== "number") return
        const step = this.steps.get(sessionID)
        if (step && step.messageID === data.assistantMessageID) step.texts.set(data.ordinal, data.text)
        return
      }
      case "experimental.job.updated":
        return this.job(data.info)
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        if (sessionID) return this.ended(event, sessionID, data)
        return
    }
  }

  private job(info: unknown) {
    if (!isRecord(info) || !isString(info.id) || !isString(info.kind) || !isString(info.sessionID)) return
    const childSessionID = isString(info.childSessionID) ? info.childSessionID : undefined
    if (info.status === "running") {
      this.jobs.set(info.id, { id: info.id, kind: info.kind, sessionID: info.sessionID, childSessionID })
      return
    }
    this.jobs.delete(info.id)
    // A cancelled child may still be draining while it cleans up; it no longer holds its parent's push.
    if (info.status === "cancelled" && childSessionID) this.cancelled.add(childSessionID)
  }

  // A busy period without a model step (a move, a revert, a manual compaction) is not a finished turn.
  private async ended(event: Event, sessionID: string, data: Record<string, unknown>) {
    this.active.delete(sessionID)
    this.cancelled.delete(sessionID)
    const ran = this.stepped.delete(sessionID)
    const step = this.steps.get(sessionID)
    this.steps.delete(sessionID)
    const unanswered = Array.from(this.asking.get(sessionID) ?? [])
    this.asking.delete(sessionID)
    this.sender.clear(unanswered, event.created)
    if (event.type === "session.execution.interrupted") return
    if (event.type === "session.execution.succeeded" && !ran) return
    const outcome = event.type === "session.execution.succeeded" ? "succeeded" : "failed"
    const error = event.type === "session.execution.failed" && isRecord(data.error) ? data.error : undefined
    await this.finished(
      sessionID,
      outcome,
      ran ? step : undefined,
      ran,
      event.created,
      messageIDFromEvent(event.id),
      error,
    )
  }

  private async parentOf(sessionID: string) {
    const cached = this.parents.get(sessionID)
    if (cached !== undefined) return cached ?? undefined
    const session = await this.options.session(sessionID)
    this.parents.set(sessionID, session.parentID ?? null)
    return session.parentID
  }

  private async topLevel(sessionID: string) {
    let session = await this.options.session(sessionID)
    const seen = new Set<string>()
    while (session.parentID && !seen.has(session.id)) {
      seen.add(session.id)
      this.parents.set(session.id, session.parentID)
      session = await this.options.session(session.parentID)
    }
    return session
  }

  private async descends(from: string, ancestor: string) {
    const seen = new Set<string>()
    let current: string | undefined = from
    while (current !== undefined && !seen.has(current)) {
      if (current === ancestor) return true
      seen.add(current)
      current = await this.parentOf(current).catch(() => undefined)
    }
    return false
  }

  /** Background work still running under a session or its descendants, as core's `SessionBackground.outstanding`. */
  async outstanding(sessionID: string): Promise<Item[]> {
    const items: Item[] = []
    const children = new Set<string>()
    for (const job of this.jobs.values()) {
      if (!(await this.descends(job.sessionID, sessionID))) continue
      items.push({ kind: job.kind, sessionID: job.sessionID })
      if (job.kind === "subagent" && job.childSessionID) children.add(job.childSessionID)
    }
    for (const activeID of this.active) {
      if (activeID === sessionID || children.has(activeID) || this.cancelled.has(activeID)) continue
      if (!(await this.descends(activeID, sessionID))) continue
      const parentID = await this.parentOf(activeID).catch(() => undefined)
      if (!parentID) continue
      items.push({ kind: "subagent", sessionID: parentID })
    }
    return items
  }

  private async finished(
    sessionID: string,
    outcome: keyof typeof bodies,
    step: { messageID: string; texts: Map<number, string> } | undefined,
    ran: boolean,
    time: number,
    idleMessageID: string,
    error?: Record<string, unknown>,
  ) {
    if (!(await this.options.hasDevices())) return
    const session = await this.options.session(sessionID)
    if (session.parentID) return
    // A running subagent's report starts another turn, so this one isn't the last. Running shells don't hold the
    // push, or a session with a dev server running would never send one.
    const running = await this.outstanding(sessionID)
    if (outcome === "succeeded" && running.some((job) => job.kind === "subagent" && job.sessionID === sessionID)) return
    const background = running.reduce<Record<string, number>>(
      (counts, job) => ({ ...counts, [job.kind]: (counts[job.kind] ?? 0) + 1 }),
      {},
    )
    // The newest assistant message is the turn's last step, so only read it when this turn ran one.
    const last = ran ? await this.last(sessionID, step) : undefined
    const text = last ? excerpt(last.text) : ""
    this.sender.send({
      id: sessionID,
      type: "turn",
      sessionID,
      directory: session.directory,
      time,
      title: session.title || "OpenCode",
      body: bodies[outcome],
      data: {
        outcome,
        ...(last && { messageID: last.id }),
        idleMessageID,
        ...(text && { text }),
        ...(error && {
          error: {
            type: isString(error.type) ? error.type : "unknown",
            message: isString(error.message) && error.message ? error.message : undefined,
            status: typeof error.status === "number" ? error.status : undefined,
            retryAfterMs: typeof error.retryAfterMs === "number" ? error.retryAfterMs : undefined,
          },
        }),
        ...(running.length > 0 && { background }),
      },
      attention: false,
    })
  }

  private async last(sessionID: string, step: { messageID: string; texts: Map<number, string> } | undefined) {
    if (step) {
      const text = Array.from(step.texts.entries())
        .sort(([a], [b]) => a - b)
        .map(([, text]) => text)
        .join("\n")
      return { id: step.messageID, text }
    }
    return this.options.lastAssistant?.(sessionID).catch(() => undefined)
  }

  private async question(form: unknown, time: number) {
    if (!isRecord(form) || !isString(form.id) || !Array.isArray(form.fields) || form.fields.length === 0) return
    const metadata = isRecord(form.metadata) ? form.metadata : undefined
    const kind = metadata?.kind
    if (kind !== "question") return
    if (!isString(form.sessionID) || !form.sessionID.startsWith("ses")) return
    if (!(await this.options.hasDevices())) return
    const session = await this.topLevel(form.sessionID)
    const field = form.fields[0] as Record<string, any>
    const choices = field.type === "string" || field.type === "multiselect" ? field : undefined
    const options: Record<string, any>[] = Array.isArray(choices?.options) ? choices.options : []
    const tool = metadata?.tool
    const source =
      isRecord(tool) && isString(tool.messageID) && isString(tool.id)
        ? { type: "tool" as const, messageID: tool.messageID, id: tool.id }
        : undefined
    const pushed: Field = {
      key: field.key,
      type: field.type,
      ...(field.title && { title: field.title }),
      ...(field.description && { description: field.description }),
      ...(choices?.custom && { custom: true as const }),
      ...(options.length > 0 && {
        options: options.map((option) => ({
          label: option.label,
          ...(option.value !== option.label && { value: option.value }),
          ...(option.description && { description: option.description }),
        })),
      }),
    }
    const data: Data = {
      formID: form.id,
      replySessionID: form.sessionID,
      kind,
      fieldCount: form.fields.length,
      ...(choices && form.fields.length === 1 && { inlineReply: true as const }),
      ...(source && { source }),
      fields: [pushed],
    }
    this.sender.send({
      id: form.id,
      type: "form",
      sessionID: session.id,
      directory: session.directory,
      time,
      title: session.title || "OpenCode",
      body: field.description || field.title || (isString(form.title) ? form.title : ""),
      // The top-level session is the one to open and the one bells apply to; the form belongs to this one.
      data,
      attention: true,
    } satisfies Notification)
  }

  private async permission(request: Record<string, unknown>, time: number) {
    if (!isString(request.id) || !isString(request.sessionID) || !isString(request.action)) return
    if (!(await this.options.hasDevices())) return
    const session = await this.topLevel(request.sessionID)
    this.asking.set(request.sessionID, (this.asking.get(request.sessionID) ?? new Set()).add(request.id))
    const save = Array.isArray(request.save) ? (request.save as string[]) : undefined
    const source = request.source as Data["source"]
    this.sender.send({
      id: request.id,
      type: "permission",
      sessionID: session.id,
      directory: session.directory,
      time,
      title: session.title || "OpenCode",
      body: `Needs permission: ${request.action}`,
      // A reply has to name the session that asked, which may be a subagent's.
      data: {
        requestID: request.id,
        replySessionID: request.sessionID,
        action: request.action,
        resources: Array.isArray(request.resources) ? (request.resources as string[]) : [],
        ...(save?.length && { save }),
        decisions: save?.length ? ["once", "always", "reject"] : ["once", "reject"],
        message: isString(request.message) ? request.message : undefined,
        source,
      },
      attention: true,
    })
  }
}
