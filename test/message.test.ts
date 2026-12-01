import { describe, expect, test } from "bun:test"
import { clearMessage, maxMessageBytes, message, shorten, type Notification } from "../src/message.ts"

const bytes = (text: string) => Buffer.byteLength(text, "utf8")
const parse = (notification: Notification) => JSON.parse(message(notification))

// The examples in opencode's specs/v2/push.md, built as the watcher builds them.
const permission: Notification = {
  id: "per_1",
  type: "permission",
  sessionID: "ses_parent",
  directory: "/home/me/shop",
  time: 1795644290720,
  title: "Fix the login bug",
  body: "Needs permission: shell",
  data: {
    requestID: "per_1",
    replySessionID: "ses_child",
    action: "shell",
    resources: ["git add .", "git push origin main"],
    save: ["git add *", "git push *"],
    decisions: ["once", "always", "reject"],
    source: { type: "tool", messageID: "msg_1", id: "call_1" },
  },
  attention: true,
}

const form: Notification = {
  id: "frm_1",
  type: "form",
  sessionID: "ses_parent",
  directory: "/home/me/shop",
  time: 1795644290720,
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
  attention: true,
}

const failed: Notification = {
  id: "ses_parent",
  type: "turn",
  sessionID: "ses_parent",
  directory: "/home/me/shop",
  time: 1795644290720,
  title: "Fix the login bug",
  body: "Failed",
  data: {
    outcome: "failed",
    messageID: "msg_9",
    idleMessageID: "msg_10",
    text: "Running the tests now.",
    error: { type: "provider.rate-limit", message: "Rate limit exceeded", status: 429, retryAfterMs: 30000 },
  },
  attention: false,
}

describe("spec examples", () => {
  test("permission", () => {
    expect(parse(permission)).toEqual({
      v: 1,
      type: "permission",
      id: "per_1",
      time: 1795644290720,
      sessionID: "ses_parent",
      directory: "/home/me/shop",
      attention: true,
      title: "Fix the login bug",
      body: "Needs permission: shell",
      data: {
        requestID: "per_1",
        replySessionID: "ses_child",
        action: "shell",
        resources: ["git add .", "git push origin main"],
        save: ["git add *", "git push *"],
        decisions: ["once", "always", "reject"],
        source: { type: "tool", messageID: "msg_1", id: "call_1" },
      },
    })
  })

  test("form", () => {
    expect(parse(form)).toEqual({
      v: 1,
      type: "form",
      id: "frm_1",
      time: 1795644290720,
      sessionID: "ses_parent",
      directory: "/home/me/shop",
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
    })
  })

  test("failed turn has no attention key", () => {
    const sent = parse(failed)
    expect(sent).toEqual({
      v: 1,
      type: "turn",
      id: "ses_parent",
      time: 1795644290720,
      sessionID: "ses_parent",
      directory: "/home/me/shop",
      title: "Fix the login bug",
      body: "Failed",
      data: {
        outcome: "failed",
        messageID: "msg_9",
        idleMessageID: "msg_10",
        text: "Running the tests now.",
        error: { type: "provider.rate-limit", message: "Rate limit exceeded", status: 429, retryAfterMs: 30000 },
      },
    })
    expect("attention" in sent).toBe(false)
    expect("truncated" in sent.data).toBe(false)
  })

  test("clear", () => {
    expect(JSON.parse(clearMessage(["per_1", "per_2"], 1795644290725))).toEqual({
      v: 1,
      type: "clear",
      ids: ["per_1", "per_2"],
      time: 1795644290725,
    })
  })

  test("keeps the envelope keys in core's order", () => {
    expect(Object.keys(parse(permission))).toEqual([
      "v",
      "type",
      "id",
      "time",
      "sessionID",
      "directory",
      "attention",
      "title",
      "body",
      "data",
    ])
  })
})

describe("body", () => {
  test("is cut to 200 code points ending in …", () => {
    const body = "é".repeat(150) + "😀".repeat(100)
    const sent = parse({ ...form, body })
    expect(Array.from(sent.body).length).toBe(200)
    expect(sent.body.endsWith("…")).toBe(true)
    expect(sent.body.startsWith("é".repeat(150))).toBe(true)
  })

  test("of exactly 200 code points is kept", () => {
    const body = "😀".repeat(200)
    expect(parse({ ...form, body }).body).toBe(body)
  })
})

describe("size", () => {
  test("a message within the limit is not touched", () => {
    expect(bytes(message(permission))).toBeLessThan(maxMessageBytes)
    expect(parse(permission).data.truncated).toBeUndefined()
  })

  test("1. inlineReply goes first", () => {
    // Just big enough that dropping inlineReply fits.
    const base = message({ ...form, data: { ...form.data, inlineReply: undefined, truncated: true, message: "" } })
    const room = maxMessageBytes - bytes(base)
    const sent = parse({ ...form, data: { ...form.data, message: "x".repeat(room) } })
    expect(sent.data.inlineReply).toBeUndefined()
    expect(sent.data.truncated).toBe(true)
    expect(sent.data.fields[0].options[0].description).toBe("Best for production")
    expect(sent.data.message).toBe("x".repeat(room))
  })

  test("2. text is left out", () => {
    const sent = parse({ ...failed, data: { ...failed.data, text: "t".repeat(3000) } })
    expect(sent.data.text).toBeUndefined()
    expect(sent.data.truncated).toBe(true)
    expect(sent.data.error.message).toBe("Rate limit exceeded")
  })

  test("3. error.message is cut from its end", () => {
    const long = "e".repeat(4000)
    const text = message({ ...failed, data: { ...failed.data, error: { type: "provider.auth", message: long } } })
    const sent = JSON.parse(text)
    expect(bytes(text)).toBeLessThanOrEqual(maxMessageBytes)
    expect(sent.data.text).toBeUndefined()
    expect(sent.data.error.message.endsWith("…")).toBe(true)
    expect(long.startsWith(sent.data.error.message.slice(0, -1))).toBe(true)
    expect(sent.data.error.type).toBe("provider.auth")
    expect(sent.data.truncated).toBe(true)
  })

  test("4. resources are kept in order while they fit, the next is shortened, the rest dropped", () => {
    const resources = Array.from({ length: 30 }, (_, index) => `${index}:`.padEnd(150, "r"))
    const text = message({ ...permission, data: { ...permission.data, resources } })
    const sent = JSON.parse(text)
    expect(bytes(text)).toBeLessThanOrEqual(maxMessageBytes)
    expect(sent.data.resourceCount).toBe(30)
    expect(sent.data.truncated).toBe(true)
    const kept: string[] = sent.data.resources
    expect(kept.length).toBeLessThan(30)
    expect(kept.slice(0, -1)).toEqual(resources.slice(0, kept.length - 1))
    const last = kept.at(-1)!
    expect(last.endsWith("…")).toBe(true)
    expect(resources[kept.length - 1].startsWith(last.slice(0, -1))).toBe(true)
  })

  test("4. a shortened resource that is the last one sends no resourceCount", () => {
    const resources = ["a".repeat(1000), "b".repeat(2000)]
    const sent = parse({ ...permission, data: { ...permission.data, resources } })
    expect(sent.data.resources[0]).toBe(resources[0])
    expect(sent.data.resources[1].endsWith("…")).toBe(true)
    expect(sent.data.resourceCount).toBeUndefined()
    expect(sent.data.truncated).toBe(true)
  })

  test("4. a resource with no room left is dropped, never sent as a bare …", () => {
    // The first resource fills the message to two bytes under the limit.
    const sized = (n: number) => message({ ...permission, data: { ...permission.data, resources: ["a".repeat(n)] } })
    let n = 1
    while (bytes(sized(n + 1)) <= maxMessageBytes - 2) n++
    const resources = ["a".repeat(n), "bbbbbb"]
    const sent = parse({ ...permission, data: { ...permission.data, resources } })
    // Marking it truncated costs bytes too, so the first is shortened and the second dropped.
    expect(sent.data.resources).toHaveLength(1)
    expect(sent.data.resources[0]).not.toBe("…")
    expect(sent.data.resourceCount).toBe(2)
    expect(sent.data.truncated).toBe(true)
  })

  test("5. option descriptions are left out", () => {
    const options = Array.from({ length: 12 }, (_, index) => ({
      label: `Option ${index}`,
      description: "d".repeat(200),
    }))
    const field = { ...form.data.fields![0], options }
    const text = message({ ...form, data: { ...form.data, fields: [field] } })
    const sent = JSON.parse(text)
    expect(bytes(text)).toBeLessThanOrEqual(maxMessageBytes)
    expect(sent.data.inlineReply).toBeUndefined()
    expect(sent.data.fields[0].options).toEqual(options.map((option) => ({ label: option.label })))
    expect(sent.data.fields[0].description).toBe("Which database should the cache use?")
    expect(sent.data.truncated).toBe(true)
  })

  test("6. the field's description is cut from its end", () => {
    const description = "q".repeat(5000)
    const field = { ...form.data.fields![0], description }
    const text = message({ ...form, data: { ...form.data, fields: [field] } })
    const sent = JSON.parse(text)
    expect(bytes(text)).toBeLessThanOrEqual(maxMessageBytes)
    expect(sent.data.fields[0].description.endsWith("…")).toBe(true)
    expect(sent.data.fields[0].options).toEqual([{ label: "Postgres" }, { label: "SQLite", value: "sqlite" }])
  })

  test("7. data keeps only its ids and small facts, and directory goes", () => {
    const save = Array.from({ length: 40 }, (_, index) => `pattern ${index} `.padEnd(100, "s"))
    const text = message({ ...permission, data: { ...permission.data, save } })
    const sent = JSON.parse(text)
    expect(bytes(text)).toBeLessThanOrEqual(maxMessageBytes)
    expect(sent.directory).toBeUndefined()
    expect(sent.data).toEqual({
      requestID: "per_1",
      replySessionID: "ses_child",
      decisions: ["once", "always", "reject"],
      truncated: true,
    })
    expect(sent.title).toBe("Fix the login bug")
    expect(sent.sessionID).toBe("ses_parent")
  })

  test("counts multi-byte characters in bytes", () => {
    const resources = ["😀".repeat(1000)]
    const text = message({ ...permission, data: { ...permission.data, resources } })
    expect(bytes(text)).toBeLessThanOrEqual(maxMessageBytes)
    const kept = JSON.parse(text).data.resources[0]
    expect(kept.endsWith("…")).toBe(true)
    expect(Array.from(kept.slice(0, -1)).every((char) => char === "😀")).toBe(true)
  })
})

describe("shorten", () => {
  test("drops at least the bytes asked for, plus room for …", () => {
    expect(shorten("abcdefghij", 2)).toBe("abcde…")
    expect(shorten("abc", 5)).toBeUndefined()
  })

  test("counts JSON escapes", () => {
    // A quote is two bytes in JSON.
    expect(shorten('ab""', 1)).toBe("ab…")
  })
})
