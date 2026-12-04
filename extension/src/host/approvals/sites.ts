// The questions of the agent's network proxy for its commands (PLAN §4.5, "Ask per site"): the first time a session's
// command reaches a site, the agent asks "Allow registry.npmjs.org for this session?", and nothing goes through until
// someone answers. A window shows a card for each question of a session in its own folder, and a notice for those of
// sessions in other folders; "Allow for this session" is confirmed in a dialog of VS Code's own, made here from the
// host's copy of the question, never from the page's words.
import type { NetworkQuestion } from '@fieldbook/shared'
import type { PanelNotice, SiteQuestionView } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'
import type { Confirmation } from './confirm.ts'
import { inline } from './confirm.ts'

/** Whether a session's folder is `folder` or inside it, comparing whole names. */
export function folderHolds(folder: string, sessionFolder: string | undefined): boolean {
  if (sessionFolder === undefined) return false
  return sessionFolder === folder || sessionFolder.startsWith(folder.endsWith('/') ? folder : `${folder}/`)
}

/**
 * The cards for the questions of sessions in this window's folder (`here`), oldest first.
 * @param openSession - the session the panel shows: its questions, and its subagents', are marked as its.
 */
export function siteViews(questions: readonly NetworkQuestion[], here: (folder: string | undefined) => boolean, openSession: string | undefined, sessionName: (sessionId: string) => string = shortSession): SiteQuestionView[] {
  return questions
    .filter((question) => here(question.folder))
    .sort((one, other) => one.askedAt.localeCompare(other.askedAt))
    .map((question) => ({
      id: question.id,
      label: showControls(question.label),
      host: showControls(question.host),
      port: question.port,
      lan: question.lan,
      addresses: question.addresses.map((address) => showControls(address)),
      subagent: question.askingSessionId !== question.sessionId,
      openSession: question.sessionId === openSession,
      session: showControls(sessionName(question.sessionId)),
      lookedUp: question.lookedUp,
      allowedAsInternet: question.allowedAsInternet,
    }))
}

/** A session as the person can tell it from another when it has no title: the start of its ID. */
export function shortSession(sessionId: string): string {
  return sessionId.replace(/^session-/, '').slice(0, 8)
}

/** A notice for each session in another folder whose command waits for a site's answer. */
export function siteNotices(questions: readonly NetworkQuestion[], here: (folder: string | undefined) => boolean): PanelNotice[] {
  const bySession = new Map<string, NetworkQuestion>()
  for (const question of questions) if (!here(question.folder) && !bySession.has(question.sessionId)) bySession.set(question.sessionId, question)
  return [...bySession.values()].map((question) => ({
    id: `site-elsewhere:${question.sessionId}`,
    tone: 'info',
    text: `A session in ${question.folder === undefined ? 'another folder' : showControls(question.folder)} wants to reach ${showControls(question.label)}; open that folder to answer.`,
    actions: [],
  }))
}

/**
 * VS Code's dialog for "Allow for this session", from the host's own copy of the question: what is allowed, for which
 * session's commands, and what that lets them do. Every character outside printable ASCII as its code point.
 */
export function siteConfirmation(question: NetworkQuestion, sessionName: string = shortSession(question.sessionId)): Confirmation {
  const label = inline(question.label)
  const folder = question.folder === undefined ? 'another folder' : inline(question.folder)
  const lines = [
    `Commands of the session "${inline(sessionName)}" in ${folder} can then send ${label} anything they can read, your files included, until the session ends. Tools that ignore proxy settings still ask to run outside the sandbox.`,
    ...(question.lan
      ? [
          question.allowedAsInternet
            ? `You allowed ${label} as a site on the internet; its name now leads into your local network (${question.addresses.map((address) => inline(address)).join(', ')}). Allow only if ${label} is a host of yours.`
            : `${label} is on your local network (${question.addresses.map((address) => inline(address)).join(', ')}).`,
        ]
      : []),
    ...(question.lookedUp ? [] : ['Fieldbook looks the name up only once you allow it, and checks where it leads then.']),
  ]
  return { message: `Allow ${label} for the session "${inline(sessionName)}"?`, detail: lines.join('\n\n'), action: 'Allow for this session' }
}
