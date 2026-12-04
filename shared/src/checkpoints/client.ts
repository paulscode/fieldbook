// A client's side of the checkpoint requests on the supervisor's control socket (agent.ts lists them): a window asks
// for the snapshot before it sends, for a turn's changes, for a file as it was, and for an undo.
import { AgentUnreachableError, askControl } from '../agent/control.ts'
import type { ControlAnswer } from '../agent/control.ts'
import type { FieldbookPaths } from '../paths.ts'
import { locateAgent } from '../agent/where.ts'
import type { ChangedFile, CheckpointAvailability, CheckpointProblem, TurnCheckpoint, UndoEntry, UndoOutcome, UndoPlan } from './types.ts'

/** The supervisor refused, or could not be asked: `code` is its reason (`not-ready`, `running`, `changed`, ...). */
export class CheckpointRequestError extends Error {
  override name = 'CheckpointRequestError'
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

async function ask(paths: FieldbookPaths, request: Readonly<Record<string, unknown>> & { readonly type: string }, timeoutMs: number): Promise<ControlAnswer> {
  const files = await locateAgent(paths)
  let answer: ControlAnswer
  try {
    answer = await askControl(files.socket, request, { timeoutMs })
  } catch (error) {
    if (error instanceof AgentUnreachableError) throw new CheckpointRequestError('not-running', error.message)
    throw error
  }
  if (answer['ok'] !== true) {
    const refusal = answer['error'] as { code?: unknown; message?: unknown } | undefined
    throw new CheckpointRequestError(typeof refusal?.code === 'string' ? refusal.code : 'refused', typeof refusal?.message === 'string' ? refusal.message : 'The agent refused.')
  }
  return answer
}

/**
 * Have the snapshot a session's next turn begins from taken now, before the message is sent; waits at most
 * `timeoutMs` (the snapshot goes on, and is used, if it takes longer: the turn is then marked late).
 */
export async function checkpointBefore(paths: FieldbookPaths, sessionId: string, timeoutMs = 5000): Promise<{ state: string; problem: CheckpointProblem | undefined; message: string | undefined }> {
  const answer = await ask(paths, { type: 'checkpoint-before', sessionId }, timeoutMs)
  return { state: String(answer['state']), problem: problemOf(answer['problem']), message: typeof answer['message'] === 'string' ? answer['message'] : undefined }
}

/** Take a folder's first snapshot in the background, when it has none. */
export async function prepareCheckpoints(paths: FieldbookPaths, folder: string): Promise<CheckpointAvailability | { state: 'ready' | 'preparing' }> {
  const answer = await ask(paths, { type: 'checkpoint-prepare', folder }, 10_000)
  if (answer['state'] === 'ready' || answer['state'] === 'preparing') return { state: answer['state'] }
  return parseAvailability(answer)
}

/** A session's turns' checkpoints in a folder, and whether checkpoints work there. */
export async function turnCheckpoints(paths: FieldbookPaths, folder: string, sessionId: string): Promise<{ availability: CheckpointAvailability; turns: TurnCheckpoint[] }> {
  const answer = await ask(paths, { type: 'checkpoint-turns', folder, sessionId }, 15_000)
  const turns = Array.isArray(answer['turns']) ? answer['turns'].flatMap((turn) => parseTurnCheckpoint(turn) ?? []) : []
  return { availability: parseAvailability(answer['availability']), turns }
}

/** A file as it was when a turn began (or ended); `undefined` when it did not exist then. */
export async function checkpointFile(paths: FieldbookPaths, folder: string, sessionId: string, turn: number, which: 'before' | 'after', path: string): Promise<Buffer | undefined> {
  const answer = await ask(paths, { type: 'checkpoint-file', folder, sessionId, turn, which, path }, 30_000)
  if (answer['exists'] !== true) return undefined
  if (typeof answer['content'] !== 'string') throw new CheckpointRequestError('refused', 'The agent did not send the file.')
  return Buffer.from(answer['content'], 'base64')
}

/** What undoing a turn would do now. */
export async function undoPlan(paths: FieldbookPaths, folder: string, sessionId: string, turn: number): Promise<UndoPlan> {
  const answer = await ask(paths, { type: 'checkpoint-undo-plan', folder, sessionId, turn }, 120_000)
  const plan = parseUndoPlan(answer['plan'])
  if (plan === undefined) throw new CheckpointRequestError('refused', 'The agent did not send what the undo would do.')
  return plan
}

/** Undo a turn: the plan's own files, and `extra` (ticked files of another owner). */
export async function undoTurn(paths: FieldbookPaths, folder: string, sessionId: string, turn: number, token: string, extra: readonly string[]): Promise<UndoOutcome> {
  const answer = await ask(paths, { type: 'checkpoint-undo', folder, sessionId, turn, token, extra }, 300_000)
  const outcome = answer['outcome']
  if (typeof outcome !== 'object' || outcome === null) throw new CheckpointRequestError('refused', 'The agent did not say what it undid.')
  const fields = outcome as Record<string, unknown>
  return {
    restored: strings(fields['restored']),
    deleted: strings(fields['deleted']),
    failed: Array.isArray(fields['failed']) ? fields['failed'].flatMap((item) => (isRecord(item) && typeof item['path'] === 'string' && typeof item['why'] === 'string' ? [{ path: item['path'], why: item['why'] }] : [])) : [],
  }
}

/** Forget the checkpoints of sessions that were deleted. */
export async function forgetCheckpoints(paths: FieldbookPaths, sessionIds: readonly string[]): Promise<number> {
  const answer = await ask(paths, { type: 'checkpoint-forget', sessionIds }, 120_000)
  return typeof answer['forgotten'] === 'number' ? answer['forgotten'] : 0
}

// --- Reading what the supervisor sends ---

const PROBLEMS: readonly CheckpointProblem[] = ['no-git', 'off', 'folder-refused', 'too-many-files', 'failed', 'missed']

function problemOf(value: unknown): CheckpointProblem | undefined {
  return PROBLEMS.includes(value as CheckpointProblem) ? (value as CheckpointProblem) : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function optionalCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function parseAvailability(value: unknown): CheckpointAvailability {
  if (!isRecord(value)) return { available: false, problem: 'failed', message: 'The agent did not say whether checkpoints work.' }
  return { available: value['available'] === true, problem: problemOf(value['problem']) ?? null, message: typeof value['message'] === 'string' ? value['message'] : null }
}

const STATUSES: readonly ChangedFile['status'][] = ['added', 'modified', 'deleted', 'type']

function parseChangedFile(value: unknown): ChangedFile | undefined {
  if (!isRecord(value) || typeof value['path'] !== 'string' || !STATUSES.includes(value['status'] as ChangedFile['status'])) return undefined
  return { path: value['path'], status: value['status'] as ChangedFile['status'], added: optionalCount(value['added']), removed: optionalCount(value['removed']), protected: value['protected'] === true }
}

function parseOverlap(value: unknown): TurnCheckpoint['overlap'] {
  return isRecord(value) ? { sessions: count(value['sessions']), backgroundCommands: value['backgroundCommands'] === true } : null
}

export function parseTurnCheckpoint(value: unknown): TurnCheckpoint | undefined {
  if (!isRecord(value) || typeof value['sessionId'] !== 'string' || !Number.isSafeInteger(value['turn'])) return undefined
  const state = value['state'] === 'done' || value['state'] === 'running' ? value['state'] : 'unavailable'
  return {
    sessionId: value['sessionId'],
    turn: value['turn'] as number,
    state,
    problem: problemOf(value['problem']) ?? null,
    message: typeof value['message'] === 'string' ? value['message'] : null,
    startedAt: typeof value['startedAt'] === 'number' ? value['startedAt'] : 0,
    endedAt: typeof value['endedAt'] === 'number' ? value['endedAt'] : null,
    files: Array.isArray(value['files']) ? value['files'].flatMap((file) => parseChangedFile(file) ?? []) : [],
    filesTotal: count(value['filesTotal']),
    added: count(value['added']),
    removed: count(value['removed']),
    protectedFiles: strings(value['protectedFiles']),
    protectedGit: strings(value['protectedGit']),
    newRepos: strings(value['newRepos']),
    skipped: strings(value['skipped']),
    late: value['late'] === true,
    overlap: parseOverlap(value['overlap']),
    undoneAt: typeof value['undoneAt'] === 'number' ? value['undoneAt'] : null,
  }
}

const OWNERS: readonly UndoEntry['owner'][] = ['turn', 'uncertain', 'other']

export function parseUndoPlan(value: unknown): UndoPlan | undefined {
  if (!isRecord(value) || typeof value['sessionId'] !== 'string' || !Number.isSafeInteger(value['turn']) || typeof value['token'] !== 'string') return undefined
  const entries = Array.isArray(value['entries'])
    ? value['entries'].flatMap((entry): UndoEntry[] =>
        isRecord(entry) && typeof entry['path'] === 'string' && (entry['action'] === 'restore' || entry['action'] === 'delete') && OWNERS.includes(entry['owner'] as UndoEntry['owner'])
          ? [{ path: entry['path'], action: entry['action'], owner: entry['owner'] as UndoEntry['owner'], changedSince: entry['changedSince'] === true, protected: entry['protected'] === true }]
          : [],
      )
    : []
  return {
    sessionId: value['sessionId'],
    turn: value['turn'] as number,
    token: value['token'],
    entries,
    notRestorable: Array.isArray(value['notRestorable']) ? value['notRestorable'].flatMap((item) => (isRecord(item) && typeof item['path'] === 'string' && typeof item['why'] === 'string' ? [{ path: item['path'], why: item['why'] }] : [])) : [],
    protectedGit: strings(value['protectedGit']),
    newRepos: strings(value['newRepos']),
    late: value['late'] === true,
    overlap: parseOverlap(value['overlap']),
  }
}
