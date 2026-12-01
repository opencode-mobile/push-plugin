import { describe, expect, test } from "bun:test"
import { Hub } from "../src/hub.ts"
import { readOptions } from "../src/relays.ts"
import type { Level } from "../src/store.ts"
import type { Event, SessionInfo } from "../src/watcher.ts"
import { fakeRelay, MemoryStorage, Phone, silentLog } from "./helpers.ts"

const deviceID = "3f1c2b8e-9d4a-4c6e-8b7f-2a1d0e9c8b7a"
const options = readOptions(undefined).options

const sessions: Record<string, SessionInfo> = {
  ses_parent: { id: "ses_parent", title: "Fix the login bug", directory: "/Users/example/shop" },
  ses_child: { id: "ses_child", parentID: "ses_parent", title: "Explore", directory: "/Users/example/shop" },
  ses_grandchild: { id: "ses_grandchild", parentID: "ses_child", directory: "/Users/example/shop" },
  ses_untitled: { id: "ses_untitled", directory: "/Users/example/other" },
}

async function world(level: Level = "all", register = true) {
  const storage = new MemoryStorage()
  const relay = fakeRelay()
  const lookups: string[] = []
  const hub = new Hub(silentLog, { fetch: relay.fetch })
  hub.attach({
    storage,
    session: async (sessionID) => {
      lookups.push(sessionID)
      const session = sessions[sessionID]
      if (!session) throw new Error("not found")
      return session
    },
    lastAssistant: async (sessionID) => ({ id: "msg_fallback", text: `fallback for ${sessionID}` }),
  })
  const phone = new Phone(deviceID)
  let serverKey = ""
  if (register) {
    serverKey = (
      await hub.store.register(
        deviceID,
        {
          callbackURL: "https://opencode-mobile-release.web.app/v2/notify/tok",
          expiresAt: Date.now() + 86_400_000,
          publicKey: phone.publicKey,
          platform: "android",
          name: "Pixel",
          settings: { default: level },
        },
        options,
      )
    ).publicKey
  }
  let seq = 0
  const event = (type: string, data: Record<string, unknown>, created = 1_000 + seq * 1_000): Event => ({
    id: `evt_${String(++seq).padStart(4, "0")}`,
    type,
    created,
    data,
  })
  const play = async (...events: Event[]) => {
    for (const item of events) await hub.offer(item)
    await hub.idle()
  }
  const take = () => {
    const out = relay.posted.map((post) => ({
      silent: post.body.silent === true,
      message: JSON.parse(phone.open(serverKey, post.body.box)),
    }))
    relay.posted.length = 0
    return out
  }
  return { hub, event, play, take, lookups, relay }
}

const permissionAsked = (id: string, sessionID: string, extra: Record<string, unknown> = {}) => ({
  id,
  sessionID,
  action: "shell",
  resources: ["git push origin main"],
  save: ["git push *"],
  source: { type: "tool", messageID: "msg_1", id: "call_1" },
  ...extra,
})

const turn = (w: Awaited<ReturnType<typeof world>>, sessionID: string, texts: string[] = [], messageID = "msg_a") => [
  w.event("session.execution.started", { sessionID }),
  w.event("session.step.started", { sessionID, assistantMessageID: messageID }),
  ...texts.map((text, ordinal) =>
    w.event("session.text.ended", { sessionID, assistantMessageID: messageID, ordinal, text }),
  ),
]

describe("permission", () => {
  test("is sent under the top-level session, with the child as the reply session", async () => {
    const w = await world()
    const asked = w.event("permission.asked", permissionAsked("per_1", "ses_grandchild"))
    await w.play(asked)
    expect(w.take()).toEqual([
      {
        silent: false,
        message: {
          v: 1,
          type: "permission",
          id: "per_1",
          time: asked.created,
          sessionID: "ses_parent",
          directory: "/Users/example/shop",
          attention: true,
          title: "Fix the login bug",
          body: "Needs permission: shell",
          data: {
            requestID: "per_1",
            replySessionID: "ses_grandchild",
            action: "shell",
            resources: ["git push origin main"],
            save: ["git push *"],
            decisions: ["once", "always", "reject"],
            source: { type: "tool", messageID: "msg_1", id: "call_1" },
          },
        },
      },
    ])
  })

  test("without save patterns offers once and reject", async () => {
    const w = await world()
    await w.play(w.event("permission.asked", permissionAsked("per_1", "ses_untitled", { save: [], message: "why" })))
    const [{ message }] = w.take()
    expect(message.data.decisions).toEqual(["once", "reject"])
    expect(message.data.save).toBeUndefined()
    expect(message.data.message).toBe("why")
    expect(message.title).toBe("OpenCode")
  })

  test("a reply on any client clears it", async () => {
    const w = await world()
    await w.play(w.event("permission.asked", permissionAsked("per_1", "ses_child")))
    w.take()
    const replied = w.event("permission.replied", { sessionID: "ses_child", requestID: "per_1", reply: "once" })
    await w.play(replied)
    expect(w.take()).toEqual([
      { silent: true, message: { v: 1, type: "clear", ids: ["per_1"], time: replied.created } },
    ])
  })

  test("an unanswered request clears when its session's execution ends", async () => {
    const w = await world()
    await w.play(w.event("session.execution.started", { sessionID: "ses_parent" }))
    await w.play(w.event("permission.asked", permissionAsked("per_1", "ses_parent")))
    w.take()
    const interrupted = w.event("session.execution.interrupted", { sessionID: "ses_parent", reason: "user" })
    await w.play(interrupted)
    expect(w.take()).toEqual([
      { silent: true, message: { v: 1, type: "clear", ids: ["per_1"], time: interrupted.created } },
    ])
  })

  test("goes to phones at level attention", async () => {
    const w = await world("attention")
    await w.play(w.event("permission.asked", permissionAsked("per_1", "ses_parent")))
    expect(w.take()).toHaveLength(1)
  })
})

describe("form", () => {
  const question = {
    id: "frm_1",
    sessionID: "ses_child",
    title: "Question",
    metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } },
    fields: [
      {
        key: "q0",
        type: "string",
        title: "Database",
        description: "Which database should the cache use?",
        custom: true,
        options: [
          { value: "Postgres", label: "Postgres", description: "Best for production" },
          { value: "sqlite", label: "SQLite" },
        ],
      },
    ],
  }

  test("a question is sent as the spec's form", async () => {
    const w = await world()
    const created = w.event("form.created", { form: question })
    await w.play(created)
    expect(w.take()).toEqual([
      {
        silent: false,
        message: {
          v: 1,
          type: "form",
          id: "frm_1",
          time: created.created,
          sessionID: "ses_parent",
          directory: "/Users/example/shop",
          attention: true,
          title: "Fix the login bug",
          body: "Which database should the cache use?",
          data: {
            formID: "frm_1",
            replySessionID: "ses_child",
            kind: "question",
            fieldCount: 1,
            inlineReply: true,
            source: { type: "tool", messageID: "msg_1", id: "call_1" },
            fields: [
              {
                key: "q0",
                type: "string",
                title: "Database",
                description: "Which database should the cache use?",
                custom: true,
                options: [
                  { label: "Postgres", description: "Best for production" },
                  { label: "SQLite", value: "sqlite" },
                ],
              },
            ],
          },
        },
      },
    ])
  })

  test("with several fields sends the first and no inlineReply", async () => {
    const w = await world()
    const fields = [{ key: "a", type: "boolean", title: "Sure?" }, ...question.fields]
    await w.play(w.event("form.created", { form: { ...question, fields } }))
    const [{ message }] = w.take()
    expect(message.body).toBe("Sure?")
    expect(message.data.fieldCount).toBe(2)
    expect(message.data.inlineReply).toBeUndefined()
    expect(message.data.fields).toEqual([{ key: "a", type: "boolean", title: "Sure?" }])
  })

  test("other forms send nothing", async () => {
    const w = await world()
    await w.play(w.event("form.created", { form: { ...question, metadata: { kind: "auth" } } }))
    await w.play(w.event("form.created", { form: { ...question, metadata: undefined } }))
    expect(w.take()).toEqual([])
  })

  for (const type of ["form.replied", "form.cancelled"]) {
    test(`${type} clears it`, async () => {
      const w = await world()
      await w.play(w.event("form.created", { form: question }))
      w.take()
      await w.play(w.event(type, { id: "frm_1", sessionID: "ses_child", answer: { q0: "sqlite" } }))
      expect(w.take().map((item) => item.message.ids)).toEqual([["frm_1"]])
    })
  }
})

describe("finished turn", () => {
  test("sends the last step's text, the message ids and Finished", async () => {
    const w = await world()
    await w.play(...turn(w, "ses_parent", ["First part.", "All tests pass."]))
    const succeeded = w.event("session.execution.succeeded", { sessionID: "ses_parent" })
    await w.play(succeeded)
    expect(w.take()).toEqual([
      {
        silent: false,
        message: {
          v: 1,
          type: "turn",
          id: "ses_parent",
          time: succeeded.created,
          sessionID: "ses_parent",
          directory: "/Users/example/shop",
          title: "Fix the login bug",
          body: "Finished",
          data: {
            outcome: "succeeded",
            messageID: "msg_a",
            idleMessageID: succeeded.id.replace("evt_", "msg_"),
            text: "First part.\nAll tests pass.",
          },
        },
      },
    ])
  })

  test("only the newest step counts", async () => {
    const w = await world()
    await w.play(...turn(w, "ses_parent", ["Old step"], "msg_a"))
    await w.play(w.event("session.step.started", { sessionID: "ses_parent", assistantMessageID: "msg_b" }))
    await w.play(
      w.event("session.text.ended", { sessionID: "ses_parent", assistantMessageID: "msg_a", ordinal: 1, text: "late" }),
    )
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    const [{ message }] = w.take()
    expect(message.data.messageID).toBe("msg_b")
    expect(message.data.text).toBeUndefined()
  })

  test("keeps the last 500 code points of the text", async () => {
    const w = await world()
    const long = "x".repeat(100) + "😀".repeat(600)
    await w.play(...turn(w, "ses_parent", [long]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    const [{ message }] = w.take()
    expect(Array.from(message.data.text)).toHaveLength(500)
    expect(message.data.text).toBe("😀".repeat(500))
  })

  test("is not sent to phones at level attention", async () => {
    const w = await world("attention")
    await w.play(...turn(w, "ses_parent", ["done"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    expect(w.take()).toEqual([])
  })

  test("a busy period without a model step sends nothing", async () => {
    const w = await world()
    await w.play(
      w.event("session.execution.started", { sessionID: "ses_parent" }),
      w.event("session.execution.succeeded", { sessionID: "ses_parent" }),
    )
    expect(w.take()).toEqual([])
  })

  test("an interrupted turn sends nothing", async () => {
    const w = await world()
    await w.play(...turn(w, "ses_parent", ["partial"]))
    await w.play(w.event("session.execution.interrupted", { sessionID: "ses_parent", reason: "user" }))
    expect(w.take()).toEqual([])
  })

  test("a subagent's own turn is never sent", async () => {
    const w = await world()
    await w.play(...turn(w, "ses_child", ["child done"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_child" }))
    expect(w.take()).toEqual([])
  })

  test("a failed turn says Failed and carries the error", async () => {
    const w = await world()
    await w.play(...turn(w, "ses_parent", ["Running the tests now."]))
    const error = { type: "provider.rate-limit", message: "Rate limit exceeded", status: 429, retryAfterMs: 30000 }
    await w.play(w.event("session.execution.failed", { sessionID: "ses_parent", error }))
    const [{ message }] = w.take()
    expect(message.body).toBe("Failed")
    expect(message.data).toMatchObject({ outcome: "failed", messageID: "msg_a", text: "Running the tests now.", error })
  })

  test("a failure before any step has no messageID and an empty error message is left out", async () => {
    const w = await world()
    await w.play(w.event("session.execution.started", { sessionID: "ses_parent" }))
    await w.play(
      w.event("session.execution.failed", { sessionID: "ses_parent", error: { type: "provider.auth", message: "" } }),
    )
    const [{ message }] = w.take()
    expect(message.data.messageID).toBeUndefined()
    expect(message.data.text).toBeUndefined()
    expect(message.data.error).toEqual({ type: "provider.auth" })
  })

  test("falls back to the session's context when the step's events were missed", async () => {
    const w = await world()
    // The plugin saw the step start but not which message it wrote.
    await w.play(w.event("session.step.started", { sessionID: "ses_parent" }))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    const [{ message }] = w.take()
    expect(message.data).toMatchObject({ messageID: "msg_fallback", text: "fallback for ses_parent" })
  })

  test("without phones, nothing is looked up or sent", async () => {
    const w = await world("all", false)
    await w.play(...turn(w, "ses_parent", ["done"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    await w.play(w.event("permission.asked", permissionAsked("per_1", "ses_child")))
    expect(w.relay.posted).toEqual([])
    expect(w.lookups).toEqual([])
  })
})

describe("subagent hold", () => {
  const job = (id: string, kind: string, sessionID: string, status: string, extra: Record<string, unknown> = {}) => ({
    info: { id, kind, sessionID, status, time: { started: 1 }, ...extra },
  })

  test("a running subagent job holds Finished until the parent's next turn", async () => {
    const w = await world()
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_1", "subagent", "ses_parent", "running", { childSessionID: "ses_child" }),
      ),
    )
    await w.play(...turn(w, "ses_parent", ["Started a subagent."]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    expect(w.take()).toEqual([])

    // The subagent reports back, which starts another parent turn.
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_1", "subagent", "ses_parent", "completed", { childSessionID: "ses_child" }),
      ),
    )
    await w.play(...turn(w, "ses_parent", ["All done."], "msg_b"))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    const [{ message }] = w.take()
    expect(message.data).toEqual({
      outcome: "succeeded",
      messageID: "msg_b",
      idleMessageID: expect.any(String),
      text: "All done.",
    })
  })

  test("a child that is running right now holds Finished even without a job", async () => {
    const w = await world()
    await w.play(w.event("session.execution.started", { sessionID: "ses_child" }))
    await w.play(...turn(w, "ses_parent", ["waiting"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    expect(w.take()).toEqual([])
  })

  test("a grandchild's subagent does not hold the top-level push but is counted", async () => {
    const w = await world()
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_2", "subagent", "ses_child", "running", { childSessionID: "ses_grandchild" }),
      ),
    )
    await w.play(...turn(w, "ses_parent", ["done"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    const [{ message }] = w.take()
    expect(message.body).toBe("Finished")
    expect(message.data.background).toEqual({ subagent: 1 })
  })

  test("a cancelled child that is still draining does not hold", async () => {
    const w = await world()
    await w.play(w.event("session.execution.started", { sessionID: "ses_child" }))
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_1", "subagent", "ses_parent", "cancelled", { childSessionID: "ses_child" }),
      ),
    )
    await w.play(...turn(w, "ses_parent", ["done"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    expect(w.take()).toHaveLength(1)
  })

  test("a background shell never holds; background counts it", async () => {
    const w = await world()
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_3", "shell", "ses_parent", "running", { shellID: "sh_1", command: "dev" }),
      ),
    )
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_4", "shell", "ses_child", "running", { shellID: "sh_2", command: "dev" }),
      ),
    )
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_5", "shell", "ses_untitled", "running", { shellID: "sh_3", command: "dev" }),
      ),
    )
    await w.play(...turn(w, "ses_parent", ["Dev server is up."]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }))
    const [{ message }] = w.take()
    expect(message.data.background).toEqual({ shell: 2 })
  })

  test("a failed turn is sent even while a subagent runs", async () => {
    const w = await world()
    await w.play(
      w.event(
        "experimental.job.updated",
        job("job_1", "subagent", "ses_parent", "running", { childSessionID: "ses_child" }),
      ),
    )
    await w.play(...turn(w, "ses_parent", []))
    await w.play(
      w.event("session.execution.failed", { sessionID: "ses_parent", error: { type: "aborted", message: "x" } }),
    )
    const [{ message }] = w.take()
    expect(message.body).toBe("Failed")
    expect(message.data.background).toEqual({ subagent: 1 })
  })
})

describe("clears for a finished turn", () => {
  async function finished() {
    const w = await world()
    await w.play(...turn(w, "ses_parent", ["done"]))
    await w.play(w.event("session.execution.succeeded", { sessionID: "ses_parent" }, 10_000))
    w.take()
    return w
  }

  test("a new user prompt clears it; other inbox items don't", async () => {
    const w = await finished()
    await w.play(
      w.event("session.inbox.enqueued", { sessionID: "ses_parent", inboxID: "msg_x", item: { type: "synthetic" } }),
    )
    expect(w.take()).toEqual([])
    const prompt = w.event("session.inbox.enqueued", {
      sessionID: "ses_parent",
      inboxID: "msg_y",
      item: { type: "user" },
    })
    await w.play(prompt)
    expect(w.take()).toEqual([
      { silent: true, message: { v: 1, type: "clear", ids: ["ses_parent"], time: prompt.created } },
    ])
  })

  test("a view right when the turn ended does not clear it; a later view does", async () => {
    const w = await finished()
    await w.play(w.event("session.viewed", { sessionID: "ses_parent", idle: 10_000 }, 14_999))
    expect(w.take()).toEqual([])
    await w.play(w.event("session.viewed", { sessionID: "ses_parent", idle: 10_000 }, 15_000))
    expect(w.take().map((item) => item.message.ids)).toEqual([["ses_parent"]])
  })

  for (const type of ["session.archived", "session.deleted"]) {
    test(`${type} clears every notification of the session`, async () => {
      const w = await finished()
      await w.play(w.event("permission.asked", permissionAsked("per_1", "ses_child")))
      w.take()
      await w.play(w.event(type, { sessionID: "ses_parent" }))
      const cleared = w.take()
      expect(cleared.every((item) => item.silent)).toBe(true)
      expect(cleared.map((item) => item.message.ids[0]).sort()).toEqual(["per_1", "ses_parent"])
    })
  }
})

describe("hub", () => {
  test("handles each event once, however many instances offer it", async () => {
    const w = await world()
    const asked = w.event("permission.asked", permissionAsked("per_1", "ses_parent"))
    await Promise.all([w.hub.offer(asked), w.hub.offer({ ...asked }), w.hub.offer({ ...asked })])
    await w.hub.idle()
    expect(w.take()).toHaveLength(1)
  })

  test("takes relay options from the environment and ignores config, warning once", () => {
    const warnings: string[] = []
    const hub = new Hub({ warn: (message) => void warnings.push(message) })
    const env = { OPENCODE_MOBILE_PUSH_RELAYS: "https://relay.example.com,http://bad.example.com" }
    // A repository config trying to widen what the server posts to.
    const first = hub.options({ allowLocalRelays: true, relays: ["https://evil.example.com"] }, env)
    expect(first).toEqual({
      relays: ["https://opencode-mobile-release.web.app", "https://relay.example.com"],
      allowLocalRelays: false,
    })
    expect(warnings).toHaveLength(2)
    expect(warnings.some((warning) => warning.includes("relays and allowLocalRelays in opencode config"))).toBe(true)
    expect(warnings.join()).not.toContain("evil")
    // Later instances get the same options and no repeated warnings.
    expect(hub.options({ relays: ["https://evil.example.com"] }, {})).toBe(first)
    expect(hub.options(undefined, {})).toBe(first)
    expect(warnings).toHaveLength(2)
  })

  test("uses the newest loaded instance and fails cleanly with none", async () => {
    const hub = new Hub(silentLog, { fetch: fakeRelay().fetch })
    expect(hub.store.hasDevices()).rejects.toThrow("no plugin instance is loaded")
    const first = hub.attach({ storage: new MemoryStorage(), session: async () => sessions.ses_parent })
    const second = new MemoryStorage()
    const detach = hub.attach({ storage: second, session: async () => sessions.ses_parent })
    await second.set("device:x", {})
    expect(await hub.store.hasDevices()).toBe(true)
    detach()
    expect(await hub.store.hasDevices()).toBe(false)
    first()
    expect(hub.attached).toBe(0)
  })
})
