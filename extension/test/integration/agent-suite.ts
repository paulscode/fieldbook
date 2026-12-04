// What the contract tests of the daily-driver features share: a throwaway Fieldbook home with the pinned dsh, the
// gateway adapter over it, a client of the test's own, and sessions followed as the extension follows them (every
// frame, read through the projector). Needs FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE
// (test/README.md).
import { afterAll, beforeAll } from 'vitest'
import type { AssistantStreamFrame, FollowSnapshot, GatewayClient, SessionEvent } from '@fieldbook/shared'
import { readInstall } from '@fieldbook/shared'
import { eventually, makeHome, supervisorFor } from '../../../shared/test/integration/helpers.ts'
import type { IntegrationSettings, TestHome } from '../../../shared/test/integration/helpers.ts'
import type { NewSession, QuestionRequest, SessionHandle } from '../../src/host/backend/AgentBackend.ts'
import { openAgent } from '../../src/host/backend/connection.ts'
import { GatewayBackend } from '../../src/host/backend/gateway-backend.ts'
import { FieldbookHost } from '../../src/host/host.ts'
import type { HostEnvironment, HostSettings } from '../../src/host/host.ts'
import { emptyProjection, projectAll } from '../../src/host/sessions/projector.ts'
import type { Projection, ProjectorInput } from '../../src/host/sessions/projector.ts'
import type { Conversation, Item, PanelState } from '../../src/shared/model.ts'

export const of = <K extends Item['kind']>(conversation: Conversation, kind: K): Extract<Item, { kind: K }>[] =>
  conversation.items.filter((item): item is Extract<Item, { kind: K }> => item.kind === kind)

/** A session followed: every frame it got, as the projector's input. */
export interface Followed {
  readonly handle: SessionHandle
  readonly inputs: ProjectorInput[]
  projection(): Projection
}

/** The agent of a suite: started before its tests, stopped and its home removed after them. */
export interface Agent {
  readonly home: TestHome
  readonly backend: GatewayBackend
  /** A client of the test's own, for what the adapter does not read (session state). */
  readonly raw: GatewayClient
  /** Every request for answers this window got, in order. */
  readonly questions: QuestionRequest[]
  newSession(options?: Partial<NewSession>): Promise<Followed>
  open(sessionId: string): Promise<Followed>
  /** The dev stack's fake engine answers one request at a time, other worktrees' tests' too: a turn may wait long. */
  turnEnds(session: Followed, count?: number, timeoutMs?: number): Promise<Conversation>
  /** The first request for answers for a session after the `after`th. */
  asked(sessionId: string, after?: number): Promise<QuestionRequest>
}

/** Start an agent for the suite this is called in (with `beforeAll` and `afterAll`). */
export function useAgent(settings: IntegrationSettings | undefined): Agent {
  let home: TestHome | undefined
  let backend: GatewayBackend | undefined
  let raw: GatewayClient | undefined
  const questions: QuestionRequest[] = []
  beforeAll(async () => {
    if (settings === undefined) return
    const made = await makeHome(settings)
    home = made
    backend = new GatewayBackend({
      paths: made.paths,
      env: made.env,
      open: async (signal) => {
        const opened = await openAgent(made.paths, supervisorFor(made), signal)
        raw = opened.client
        return opened
      },
    })
    backend.onQuestion((request) => questions.push(request))
    await backend.connect()
  })
  afterAll(async () => {
    await backend?.dispose()
    await home?.remove()
  })
  const need = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('The agent is not started.')
    return value
  }
  const handlers = (inputs: ProjectorInput[]): Parameters<GatewayBackend['openSession']>[1] => ({
    onSnapshot: (snapshot: FollowSnapshot) => inputs.push({ kind: 'snapshot', snapshot }),
    onEvent: (event: SessionEvent) => inputs.push({ kind: 'event', event }),
    onStream: (frame: AssistantStreamFrame) => inputs.push({ kind: 'stream', frame }),
  })
  const followed = (handle: SessionHandle, inputs: ProjectorInput[]): Followed => ({
    handle,
    inputs,
    projection: () => projectAll(emptyProjection({ sessionId: handle.sessionId, cwd: need(home).project }), inputs),
  })
  return {
    get home() {
      return need(home)
    },
    get backend() {
      return need(backend)
    },
    get raw() {
      return need(raw)
    },
    questions,
    async newSession(options = {}) {
      const inputs: ProjectorInput[] = []
      const handle = await need(backend).createSession({ cwd: need(home).project, mode: 'edit', preset: 'fieldbook', thinking: false, ...options }, handlers(inputs))
      await eventually(() => inputs.length > 0, 10_000, 'the snapshot')
      return followed(handle, inputs)
    },
    async open(sessionId) {
      const inputs: ProjectorInput[] = []
      const handle = await need(backend).openSession(sessionId, handlers(inputs))
      await eventually(() => inputs.length > 0, 10_000, 'the snapshot')
      return followed(handle, inputs)
    },
    async turnEnds(session, count = 1, timeoutMs = 120_000) {
      await eventually(() => of(session.projection().conversation, 'summary').length >= count, timeoutMs, `turn ${count} to end`)
      return session.projection().conversation
    },
    async asked(sessionId, after = 0) {
      await eventually(() => questions.slice(after).some((request) => request.interaction.sessionId === sessionId), 60_000, 'the request for an answer')
      return questions.slice(after).find((request) => request.interaction.sessionId === sessionId) as QuestionRequest
    },
  }
}

/** A host for the panel, over the gateway adapter and its own throwaway home: end to end, without VS Code. */
export interface HostSuite {
  readonly host: FieldbookHost
  /** The throwaway Fieldbook home the host's agent runs in. */
  readonly home: TestHome
  /** What was opened in an editor of its own (exports, plans). */
  readonly documents: string[]
  /**
   * What the person's settings say, changed by a test as it goes; how they answer VS Code's dialogs (yes, unless a
   * test says otherwise); each dialog shown; and what the host remembers in VS Code's global storage.
   */
  readonly person: { settings: Partial<HostSettings>; answer: boolean; choice: number; readonly dialogs: string[]; readonly details: string[]; readonly memory: Map<string, string | undefined> }
  /** Another window's host, on the same home, folder and remembered values: disposed by the caller. */
  makeHost(): FieldbookHost
}

/** Start a host for the suite this is called in (with `beforeAll` and `afterAll`): it connects as the panel shows. */
export function useHost(settings: IntegrationSettings | undefined, hostSettings: Partial<HostSettings> = {}): HostSuite {
  let home: TestHome | undefined
  let host: FieldbookHost | undefined
  const documents: string[] = []
  const memory = new Map<string, string | undefined>()
  const person: HostSuite['person'] = { settings: {}, answer: true, choice: 0, dialogs: [], details: [], memory }
  const environment = (folder: string): HostEnvironment => ({
    folder: () => ({ kind: 'ok', path: folder }),
    chooseFolder: async () => false,
    pickFile: async () => undefined,
    proxy: () => undefined,
    settings: () => ({ defaultMode: 'edit', allowFullAccess: false, thinking: false, attachOpenFile: true, attachSelection: true, saveBeforeTurn: true, sendWithEnter: true, showThinking: 'folded', home: '', goals: false, subagents: 'auto', workflows: false, notify: 'whenHidden', sessionBudgetTokens: 60_000, ...hostSettings, ...person.settings }),
    offeredChips: () => [],
    selection: async () => undefined,
    activeSelection: () => undefined,
    storagePath: () => undefined,
    remember: async (key, value) => void memory.set(key, value),
    recall: (key) => memory.get(key),
    openFile: async () => undefined,
    openLink: async () => undefined,
    openDocument: async (content) => void documents.push(content),
    openFolderWindow: async () => undefined,
    // The person confirms in VS Code's own dialog: here, by answering as the test says (yes, unless it says otherwise).
    confirm: async (message, detail) => {
      person.dialogs.push(message)
      person.details.push(detail)
      return person.answer
    },
    choose: async (message) => {
      person.dialogs.push(message)
      return person.answer ? person.choice : undefined
    },
    terminal: () => undefined,
    command: async () => undefined,
    showLog: () => undefined,
    saveAll: async () => undefined,
    showChanges: async () => undefined,
    showDiff: async () => undefined,
    pickMany: async () => [],
    useFolder: async () => undefined,
    pickPicture: async () => undefined,
    problems: () => [],
    changes: async () => undefined,
    notify: async () => false,
    badge: () => undefined,
    statusBar: () => undefined,
    setContext: () => undefined,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  })
  const makeHost = (): FieldbookHost => {
    const made = home
    if (made === undefined) throw new Error('The home is not made.')
    return new FieldbookHost({
      environment: environment(made.project),
      paths: () => ({ paths: made.paths, env: made.env }),
      findInstall: async () => {
        const record = await readInstall(made.paths.installJson)
        if (record === undefined) throw new Error('The test home has no install.json.')
        return { kind: 'ok', record, supervisor: supervisorFor(made) }
      },
      backend: (install, paths, env) => new GatewayBackend({ paths, env, open: (signal) => openAgent(paths, install.supervisor, signal) }),
    })
  }
  beforeAll(async () => {
    if (settings === undefined) return
    home = await makeHome(settings)
    host = makeHost()
    host.setVisible(true)
    const started = host
    await eventually(() => started.state.agent.state === 'ready', 120_000, 'the agent')
  })
  afterAll(async () => {
    await host?.dispose()
    await home?.remove()
  })
  return {
    get host() {
      if (host === undefined) throw new Error('The host is not started.')
      return host
    },
    get home() {
      if (home === undefined) throw new Error('The home is not made.')
      return home
    },
    documents,
    person,
    makeHost,
  }
}

export const items = (state: PanelState): readonly Item[] => state.conversation?.items ?? []
