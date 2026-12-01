// The opencode server plugin. It has no runtime dependencies: opencode provides the plugin API through `ctx`, and the
// default export is the plain `{ id, setup }` object that `Plugin.define` returns.
import type { Plugin } from "@opencode/plugin"
import { handlers } from "./handlers.ts"
import { isCurrent, processHub } from "./hub.ts"
import { readOptions } from "./relays.ts"
import { PushRpc } from "./rpc.ts"
import type { Log } from "./sender.ts"
import type { Json } from "./store.ts"
import { version } from "./version.ts"
import { eventTypes, type Event, type LastAssistant, type SessionInfo } from "./watcher.ts"

type Context = Plugin.Context

// Identifiers and status codes only. opencode writes plugin console output to its server log.
const log: Log = {
  warn: (message, extra) => console.warn(`[opencode-mobile-push] ${message}`, extra ? JSON.stringify(extra) : ""),
}

function sessionInfo(session: Awaited<ReturnType<Context["session"]["get"]>>): SessionInfo {
  return {
    id: session.id,
    parentID: session.parentID,
    title: session.title,
    directory: session.location.directory,
  }
}

async function lastAssistant(ctx: Context, sessionID: string): Promise<LastAssistant | undefined> {
  const messages = await ctx.session.context({ sessionID })
  const last = messages.findLast((message) => message.type === "assistant")
  if (!last || last.type !== "assistant") return undefined
  const text = last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  return { id: last.id, text }
}

async function follow(ctx: Context, offer: (event: Event) => void, signal: AbortSignal) {
  // Restart the subscription if it ever ends while the plugin is loaded.
  while (!signal.aborted) {
    try {
      for await (const event of ctx.event.subscribe({ types: [...eventTypes], signal })) offer(event as Event)
    } catch (error) {
      if (signal.aborted) return
      log.warn("event stream failed; resubscribing", { error: error instanceof Error ? error.name : "unknown" })
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

export default {
  id: "opencode-mobile-push",
  async setup(ctx: Context) {
    const { options, problems } = readOptions(ctx.options)
    for (const problem of problems) log.warn(`option ignored: ${problem}`)

    const hub = processHub(version, log)
    const detach = hub.attach({
      storage: {
        get: (key) => ctx.storage.get(key),
        set: (key, value: Json) => ctx.storage.set(key, value),
        remove: (key) => ctx.storage.remove(key),
        scan: (scan) => ctx.storage.scan(scan),
      },
      session: async (sessionID) => sessionInfo(await ctx.session.get({ sessionID })),
      lastAssistant: (sessionID) => lastAssistant(ctx, sessionID),
    })

    const methods = handlers(hub.store, () => options)
    const registration = await ctx.rpc.register(PushRpc, {
      info: () => methods.info(),
      register: (input, context) => methods.register(input as Record<string, unknown>, context.error),
      remove: (input, context) => methods.remove(input as Record<string, unknown>, context.error),
      update: (input, context) => methods.update(input as Record<string, unknown>, context.error),
    })

    const controller = new AbortController()
    void follow(
      ctx,
      (event) => {
        // A newer plugin version that loaded since owns the process's events.
        if (isCurrent(hub)) void hub.offer(event)
      },
      controller.signal,
    )

    return async () => {
      controller.abort()
      detach()
      await registration.dispose()
    }
  },
}
