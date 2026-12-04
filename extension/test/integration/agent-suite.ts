// What the contract tests of the daily-driver features share: a throwaway Fieldbook home with the pinned dsh, the
// gateway adapter over it, a client of the test's own, and sessions followed as the extension follows them (every
// frame, read through the projector). Needs FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE
// (test/README.md).
import { afterAll, beforeAll } from 'vitest'
import type { AssistantStreamFrame, FollowSnapshot, GatewayClient, SessionEvent } from '@fieldbook/shared'
import { eventually, makeHome, supervisorFor } from '../../../shared/test/integration/helpers.ts'
import type { IntegrationSettings, TestHome } from '../../../shared/test/integration/helpers.ts'
import type { NewSession, QuestionRequest, SessionHandle } from '../../src/host/backend/AgentBackend.ts'
import { openAgent } from '../../src/host/backend/connection.ts'
import { GatewayBackend } from '../../src/host/backend/gateway-backend.ts'
import { emptyProjection, projectAll } from '../../src/host/sessions/projector.ts'
import type { Projection, ProjectorInput } from '../../src/host/sessions/projector.ts'
import type { Conversation, Item } from '../../src/shared/model.ts'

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
