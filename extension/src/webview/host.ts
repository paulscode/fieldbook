// The panel's end of the bridge: it keeps the state the host sent, applies the patches in order, asks for the whole
// state again when it misses one or gets a message it cannot read, and sends the person's intents. Nothing here reaches the network: the page has no
// connection of any kind (its content security policy allows none).
import { applyPatches, readHostMessage } from '../shared/bridge.ts'
import type { Intent, PanelMessage } from '../shared/bridge.ts'
import type { PanelState } from '../shared/model.ts'

interface VsCodeApi {
  postMessage(message: unknown): void
}

declare function acquireVsCodeApi(): VsCodeApi

export interface PanelHost {
  /** The state, once the host has sent it. */
  readonly state: PanelState | undefined
  /** The last message of the host's could not be read, and no whole state has been since: the panel says so. */
  readonly unreadable: boolean
  subscribe(listener: () => void): () => void
  /** Put the focus in the message box: asked by the host ("Fieldbook: Focus Message Box"). */
  onFocus(listener: () => void): () => void
  /** Steer what the message box holds into the running turn: asked by the host ("Fieldbook: Steer"). */
  onSteer(listener: () => void): () => void
  /** Words that were not sent, given back by the host for the message box. */
  onDraft(listener: (text: string) => void): () => void
  send(intent: Intent): void
}

/** How long the page waits for the whole state it asked for before it asks again; twice as long each time, up to the most. */
export const RESYNC_RETRY_MS = 5000
const RESYNC_RETRY_MAX_MS = 60_000

/** VS Code's own channel to the host. It can be had only once per page. */
function vsCodePost(): (message: PanelMessage) => void {
  const api = acquireVsCodeApi()
  return (message) => api.postMessage(message)
}

/** The bridge for a page in VS Code; `post` and `listen` stand in for VS Code in a browser harness. */
export function connectPanel(
  post: (message: PanelMessage) => void = vsCodePost(),
  listen: (handler: (data: unknown) => void) => void = (handler) => window.addEventListener('message', (event: MessageEvent) => handler(event.data)),
): PanelHost {
  let state: PanelState | undefined
  let seq = 0
  const listeners = new Set<() => void>()
  const focusListeners = new Set<() => void>()
  const steerListeners = new Set<() => void>()
  const draftListeners = new Set<(text: string) => void>()
  const changed = (): void => {
    for (const listener of [...listeners]) listener()
  }
  // Asked for the whole state, and not had it yet: asked once, however many messages it cannot use arrive meanwhile,
  // and asked again after a while (longer each time) if what comes still cannot be read, or nothing comes.
  let resyncing = false
  let unreadable = false
  let reported = false
  let wait = RESYNC_RETRY_MS
  let retry: ReturnType<typeof setTimeout> | undefined
  const resync = (): void => {
    if (resyncing) return
    resyncing = true
    post({ type: 'resync' })
    retry = setTimeout(() => {
      retry = undefined
      if (!resyncing) return
      resyncing = false
      reported = false
      wait = Math.min(wait * 2, RESYNC_RETRY_MAX_MS)
      resync()
    }, wait)
  }
  listen((data) => {
    const read = readHostMessage(data)
    if ('problem' in read) {
      // A message of the host's that does not have the model's shape is not applied, nor anything after it. The host
      // is told where (a field's name, never its value), for its log; the page says it could not read it.
      const type = typeof data === 'object' && data !== null ? (data as { type?: unknown }).type : undefined
      if (type !== 'state' && type !== 'patch') return
      if (!reported) {
        reported = true
        post({ type: 'intent', intent: { type: 'unreadable', where: read.problem.slice(0, 300) } })
      }
      if (!unreadable) {
        unreadable = true
        changed()
      }
      resync()
      return
    }
    const message = read.message
    if (message.type === 'state') {
      state = message.state
      seq = message.seq
      resyncing = false
      unreadable = false
      reported = false
      wait = RESYNC_RETRY_MS
      if (retry !== undefined) clearTimeout(retry)
      retry = undefined
      changed()
    } else if (message.type === 'patch') {
      if (state === undefined || resyncing || message.seq !== seq + 1) {
        // A patch was missed: what this page has can no longer be patched.
        resync()
        return
      }
      state = applyPatches(state, message.patches)
      seq = message.seq
      changed()
    } else if (message.type === 'draft') {
      for (const listener of [...draftListeners]) listener(message.text)
    } else if (message.type === 'steer') {
      for (const listener of [...steerListeners]) listener()
    } else {
      for (const listener of [...focusListeners]) listener()
    }
  })
  post({ type: 'ready' })
  return {
    get state() {
      return state
    },
    get unreadable() {
      return unreadable
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onFocus(listener) {
      focusListeners.add(listener)
      return () => focusListeners.delete(listener)
    },
    onDraft(listener) {
      draftListeners.add(listener)
      return () => draftListeners.delete(listener)
    },
    onSteer(listener) {
      steerListeners.add(listener)
      return () => steerListeners.delete(listener)
    },
    send(intent) {
      post({ type: 'intent', intent })
    },
  }
}
