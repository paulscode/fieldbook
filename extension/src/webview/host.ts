// The panel's end of the bridge: it keeps the state the host sent, applies the patches in order, asks for the whole
// state again when it misses one or gets a message it cannot read, and sends the person's intents. Nothing here reaches the network: the page has no
// connection of any kind (its content security policy allows none).
import { applyPatches, parseHostMessage } from '../shared/bridge.ts'
import type { Intent, PanelMessage } from '../shared/bridge.ts'
import type { PanelState } from '../shared/model.ts'

interface VsCodeApi {
  postMessage(message: unknown): void
}

declare function acquireVsCodeApi(): VsCodeApi

export interface PanelHost {
  /** The state, once the host has sent it. */
  readonly state: PanelState | undefined
  subscribe(listener: () => void): () => void
  /** Put the focus in the message box: asked by the host ("Fieldbook: Focus Message Box"). */
  onFocus(listener: () => void): () => void
  send(intent: Intent): void
}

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
  const changed = (): void => {
    for (const listener of [...listeners]) listener()
  }
  // Asked for the whole state, and not had it yet: asked once, however many messages it cannot use arrive meanwhile.
  let resyncing = false
  const resync = (): void => {
    if (resyncing) return
    resyncing = true
    post({ type: 'resync' })
  }
  listen((data) => {
    const message = parseHostMessage(data)
    if (message === undefined) {
      // A message of the host's that does not have the model's shape is not applied, nor anything after it.
      const type = typeof data === 'object' && data !== null ? (data as { type?: unknown }).type : undefined
      if (type === 'state' || type === 'patch') resync()
      return
    }
    if (message.type === 'state') {
      state = message.state
      seq = message.seq
      resyncing = false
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
    } else {
      for (const listener of [...focusListeners]) listener()
    }
  })
  post({ type: 'ready' })
  return {
    get state() {
      return state
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onFocus(listener) {
      focusListeners.add(listener)
      return () => focusListeners.delete(listener)
    },
    send(intent) {
      post({ type: 'intent', intent })
    },
  }
}
