// opencode starts a global plugin once for every location (directory) it opens, in the same process, and each
// instance's event stream may carry the events of every location. The hub is the one watcher, sender and device
// store per process that all instances feed, so each event is handled once and each phone gets one push for it.
import { readOptions, type Options } from "./relays.ts"
import { Sender, type Log } from "./sender.ts"
import { Store, type Storage } from "./store.ts"
import { Watcher, type Event, type LastAssistant, type SessionInfo } from "./watcher.ts"

/** What one plugin instance lends the hub while it is loaded. */
export interface Attachment {
  readonly storage: Storage
  readonly session: (sessionID: string) => Promise<SessionInfo>
  readonly lastAssistant?: (sessionID: string) => Promise<LastAssistant | undefined>
}

// Event ids already handled. Instances see the same event at nearly the same time, so a short memory is enough.
const remembered = 4096

export class Hub {
  readonly store: Store
  readonly sender: Sender
  readonly watcher: Watcher
  private readonly attachments: Attachment[] = []
  private readonly seen = new Set<string>()
  private chain: Promise<void> = Promise.resolve()
  private frozen: Options | undefined

  constructor(
    readonly log: Log,
    options?: { fetch?: typeof fetch; now?: () => number },
  ) {
    this.store = new Store({ storage: () => this.current().storage, now: options?.now })
    this.sender = new Sender({ store: this.store, log, fetch: options?.fetch })
    this.watcher = new Watcher({
      sender: this.sender,
      hasDevices: () => this.store.hasDevices(),
      session: (sessionID) => this.current().session(sessionID),
      lastAssistant: (sessionID) => this.current().lastAssistant?.(sessionID) ?? Promise.resolve(undefined),
      log,
    })
  }

  /** The newest loaded instance. Every instance reaches the same server storage and sessions. */
  private current(): Attachment {
    const attachment = this.attachments.at(-1)
    if (!attachment) throw new Error("no plugin instance is loaded")
    return attachment
  }

  /**
   * The options every instance uses: those of the first instance that loaded. opencode gives each location its own
   * plugin options, and a repository's `.opencode` config can set them for its location, but the plugin API doesn't
   * say which config they came from. Freezing the first instance's options keeps a later location from changing the
   * relays the shared device list accepts. Problems are reported only when the options are first read.
   */
  options(raw: Readonly<Record<string, unknown>> | undefined): Options {
    if (this.frozen) return this.frozen
    const { options, problems } = readOptions(raw)
    for (const problem of problems) this.log.warn(`option ignored: ${problem}`)
    this.frozen = options
    return options
  }

  get attached() {
    return this.attachments.length
  }

  attach(attachment: Attachment): () => void {
    this.attachments.push(attachment)
    return () => {
      const index = this.attachments.indexOf(attachment)
      if (index >= 0) this.attachments.splice(index, 1)
    }
  }

  /** Takes an event from any instance. The first copy of each event is handled, in arrival order. */
  offer(event: Event): Promise<void> {
    if (typeof event.id !== "string" || this.seen.has(event.id)) return this.chain
    this.seen.add(event.id)
    if (this.seen.size > remembered) this.seen.delete(this.seen.values().next().value as string)
    this.chain = this.chain.then(() => this.watcher.handle(event))
    return this.chain
  }

  /** Resolves once every offered event and every push started for them has finished. */
  async idle(): Promise<void> {
    await this.chain
    await this.sender.idle()
  }
}

const key = Symbol.for("opencode-mobile-push-plugin.hub")

interface Slot {
  readonly version: string
  readonly hub: Hub
}

const slot = () => globalThis as unknown as Record<symbol, Slot | undefined>

/**
 * The process's hub for this plugin version, made on first use. opencode may evaluate the plugin module again for
 * each location or reload, so the hub lives on `globalThis`, keyed by version: instances of the same version share
 * it, and a newly loaded version replaces it. An instance of an older version then stops feeding events (see
 * `isCurrent`), so an upgrade never sends twice.
 */
export function processHub(version: string, log: Log): Hub {
  const holder = slot()
  const current = holder[key]
  if (current?.version === version) return current.hub
  const hub = new Hub(log)
  holder[key] = { version, hub }
  return hub
}

/** False once another plugin version has taken over the process. */
export function isCurrent(hub: Hub): boolean {
  return slot()[key]?.hub === hub
}
