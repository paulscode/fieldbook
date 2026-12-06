// The host's end of the bridge: it keeps what the panel was last sent, and sends what changed, batched, so that a
// model writing 40 tokens a second costs the panel 20 to 30 small messages a second rather than 40 whole states.
import { diffState, parsePanelMessage } from '../../shared/bridge.ts'
import type { HostMessage, Intent } from '../../shared/bridge.ts'
import type { PanelState } from '../../shared/model.ts'

/** How long changes are collected before they are sent: between 30 and 50 ms, as the design asks. */
export const BATCH_MS = 40

/** How long a view shown again is given for its new page to say ready before it is sent the whole state anyway. */
export const SHOWN_WAIT_MS = 5000

export interface BridgeOptions {
  /** Where the panel's messages go; `false` (or a rejection) when the page has gone. */
  readonly post: (message: HostMessage) => PromiseLike<boolean>
  /** What the panel asks for. */
  readonly onIntent: (intent: Intent) => void
  /** A message from the panel that is not one Fieldbook sends: logged, never acted on. */
  readonly onRejected?: (message: unknown) => void
  readonly batchMs?: number
  readonly shownWaitMs?: number
}

export class PanelBridge {
  readonly #options: BridgeOptions
  /** What the panel has, as far as the host knows; `undefined` until it has said `ready`. */
  #sent: PanelState | undefined
  #current: PanelState
  #seq = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #shownTimer: ReturnType<typeof setTimeout> | undefined

  constructor(initial: PanelState, options: BridgeOptions) {
    this.#current = initial
    this.#options = options
  }

  /** The state the host has now. */
  get state(): PanelState {
    return this.#current
  }

  /** The panel's page is there and says it is ready: it gets the whole state. */
  get attached(): boolean {
    return this.#sent !== undefined
  }

  /** The state changed. The panel hears of it within one batch. */
  update(state: PanelState): void {
    this.#current = state
    if (this.#sent === undefined || this.#timer !== undefined) return
    this.#timer = setTimeout(() => this.flush(), this.#options.batchMs ?? BATCH_MS)
  }

  /** Send what changed now, rather than at the end of the batch. */
  flush(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const sent = this.#sent
    if (sent === undefined) return
    const patches = diffState(sent, this.#current)
    if (patches.length === 0) return
    this.#sent = this.#current
    this.#seq += 1
    this.#send({ type: 'patch', seq: this.#seq, patches })
  }

  /** A message from the panel's page. */
  receive(message: unknown): void {
    const parsed = parsePanelMessage(message)
    if (parsed === undefined) {
      this.#options.onRejected?.(message)
      return
    }
    if (parsed.type === 'ready' || parsed.type === 'resync') {
      this.#sendState()
      return
    }
    this.#options.onIntent(parsed.intent)
  }

  /** Ask the panel to put the focus in the message box. */
  focus(): void {
    if (this.#sent !== undefined) this.#send({ type: 'focus' })
  }

  /** Give the panel's message box back words that were not sent. */
  draft(text: string): void {
    if (this.#sent !== undefined) this.#send({ type: 'draft', text })
  }

  /** Ask the panel to steer what its message box holds into the running turn. */
  steer(): void {
    if (this.#sent !== undefined) this.#send({ type: 'steer' })
  }

  /** The page went away; the next one starts with the whole state. */
  detach(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    clearTimeout(this.#shownTimer)
    this.#shownTimer = undefined
    this.#sent = undefined
  }

  /**
   * The view was hidden: VS Code destroys a page it does not keep (this one is not kept), so nothing is sent until a
   * page says ready. Patches sent meanwhile would reach the new page, when it loads, before its whole state.
   */
  hidden(): void {
    this.detach()
  }

  /**
   * The view was shown again. Its new page asks for the whole state when it loads (`ready`); in case VS Code kept the
   * old page after all and no `ready` comes, the whole state is sent after SHOWN_WAIT_MS.
   */
  shown(): void {
    if (this.attached || this.#shownTimer !== undefined) return
    this.#shownTimer = setTimeout(() => {
      this.#shownTimer = undefined
      if (!this.attached) this.#sendState()
    }, this.#options.shownWaitMs ?? SHOWN_WAIT_MS)
  }

  #sendState(): void {
    clearTimeout(this.#shownTimer)
    this.#shownTimer = undefined
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#sent = this.#current
    this.#seq += 1
    this.#send({ type: 'state', seq: this.#seq, state: this.#current })
  }

  #send(message: HostMessage): void {
    const failed = (): void => {
      // The page is gone (or going): it starts again from the whole state when it says ready.
      this.detach()
    }
    try {
      void Promise.resolve(this.#options.post(message)).then((delivered) => {
        if (!delivered) failed()
      }, failed)
    } catch {
      failed()
    }
  }
}

/**
 * A message the host did not act on, for the log: at most 200 characters, and never a token the first run's paste field
 * sent (a field named `token` is left out, whatever its value), since a page can send one that is not one.
 */
export function rejectedForLog(message: unknown): string {
  let text: string | undefined
  try {
    text = JSON.stringify(message, (key, value: unknown) => (key === 'token' ? '(left out)' : value))
  } catch {
    text = undefined
  }
  return (text ?? String(typeof message)).slice(0, 200)
}
