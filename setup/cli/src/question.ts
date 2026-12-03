// The first question (PLAN §3.6 step 6): one short question through the shared agent, in exactly the form a new
// session has (Fieldbook's default preset, thinking off), so that the server reads a session's beginning once now and
// the first real session finds it ready. It is asked in a folder of Fieldbook's own cache, and anything the model asks
// a person for is declined: nobody is there to answer.
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { assistantTextOf, cancelTurn, createSession, DEFAULT_PRESET_ID, followSession, GatewayClient, promptSession, turnEndOf } from '@fieldbook/shared'
import type { AgentConnection, EventChannel, FieldbookPaths, GatewayStream, TurnEnd } from '@fieldbook/shared'

/** What the question asks. Short, so that the answer is short; the server's time goes into reading the beginning. */
export const FIRST_QUESTION = "This is Fieldbook's setup, checking that the server answers. Reply with one short sentence, and do not use any tools."

/** The folder the question's session is in: one of Fieldbook's own, which holds nothing. */
export function questionFolder(paths: FieldbookPaths): string {
  return join(paths.cacheDir, 'first-question')
}

/**
 * The folder in dsh's sessions/ that holds the sessions of a project folder, as the pinned dsh names it
 * (dsh-session-persistence-jsonl, projectKey): separators become one "-", other characters than letters, digits and
 * ".", "_", "-" become "~" and four hex digits, between "--" and "--". uninstall removes the questions' sessions by it,
 * when it keeps the person's; were a later dsh to name them otherwise, it would find nothing to remove.
 */
export function dshProjectKey(cwd: string): string {
  let readable = ''
  let separators = false
  for (let index = 0; index < cwd.length; index += 1) {
    const ch = cwd.charAt(index)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separators) readable += '-'
      separators = true
    } else {
      readable += /^[A-Za-z0-9._-]$/.test(ch) ? ch : `~${cwd.charCodeAt(index).toString(16).toUpperCase().padStart(4, '0')}`
      separators = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

export interface Answered {
  /** From the question sent to the answer's end. */
  readonly seconds: number
  /** The answer's text. */
  readonly text: string
}

/** The question was not answered: the turn ended otherwise, or the time ran out. */
export class QuestionFailed extends Error {
  override name = 'QuestionFailed'
}

/**
 * Ask the question through a running agent.
 * @throws QuestionFailed when the turn ended without an answer or the time ran out (the turn is stopped then);
 * GatewayError when the agent could not be talked to.
 */
export async function askFirstQuestion(agent: AgentConnection, paths: FieldbookPaths, { timeoutMs = 15 * 60_000 }: { timeoutMs?: number } = {}): Promise<Answered> {
  const folder = questionFolder(paths)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const gw = await GatewayClient.signIn(agent.launchUrl)
  let events: EventChannel | undefined
  let follow: GatewayStream | undefined
  let timer: NodeJS.Timeout | undefined
  try {
    // The session's ID, once it is made: interactions of other sessions are not this question's.
    const ours: { sessionId?: string } = {}
    events = await gw.openEvents({
      onInteraction: (interaction, channel) => {
        if (interaction.sessionId !== ours.sessionId) return
        if (interaction.kind === 'approval') void channel.answerApproval(interaction.eventId, 'rejected').catch(() => undefined)
        else void channel.decline(interaction.eventId, 'Nobody is there to answer: this is a check of the server. Answer in one sentence without it.').catch(() => undefined)
      },
    })
    const { sessionId } = await createSession(gw, { cwd: folder, agentPreset: DEFAULT_PRESET_ID })
    ours.sessionId = sessionId
    let text = ''
    let settle: (outcome: TurnEnd | Error) => void = () => undefined
    const ended = new Promise<TurnEnd | Error>((resolve) => {
      settle = resolve
    })
    let opened: () => void = () => undefined
    const snapshot = new Promise<void>((resolve) => {
      opened = resolve
    })
    follow = await followSession(gw, sessionId, {
      onFrame: (frame) => {
        if (frame.type === 'snapshot') opened()
        if (frame.type !== 'event') return
        const said = assistantTextOf(frame.event)
        if (said !== undefined && said.trim() !== '') text = said
        const end = turnEndOf(frame.event)
        if (end !== undefined) settle(end)
      },
      onError: (error) => settle(error),
    })
    await Promise.race([snapshot, ended])
    const started = Date.now()
    timer = setTimeout(() => settle(new QuestionFailed(`The server did not answer within ${Math.round(timeoutMs / 60_000)} minutes.`)), timeoutMs)
    await promptSession(gw, { sessionId, content: FIRST_QUESTION })
    const outcome = await ended
    const seconds = Math.max(1, Math.round((Date.now() - started) / 1000))
    if (outcome instanceof Error) {
      await cancelTurn(gw, sessionId).catch(() => undefined)
      throw outcome instanceof QuestionFailed ? outcome : new QuestionFailed(`The connection to the agent was lost: ${outcome.message}`)
    }
    if (outcome.kind !== 'completed' && outcome.kind !== 'max-tokens') {
      throw new QuestionFailed(`The question's turn ended without an answer (${outcome.kind}${outcome.message === undefined ? '' : `: ${outcome.message}`}).`)
    }
    return { seconds, text: text.trim() }
  } finally {
    clearTimeout(timer)
    follow?.close()
    events?.close()
    gw.close()
  }
}
