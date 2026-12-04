// Reading recorded sessions as the projector's input.
//
// Two kinds of recording are read:
// - follow recordings (`*.frames.jsonl` or `*-frames.jsonl`, and `frames.jsonl` in Phase 0's evaluation folders):
//   every item one `session/follow` stream delivered, one per line, as `{t, type: 'item', streamId, value}` (Phase
//   0's own form) or as the bare item;
// - dsh's own session logs (`session*.v4.jsonl`): a header line, then one event per line, without `seq` or `time`
//   (dsh's snapshot fixtures leave them out); they are numbered in order here.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseFollowFrame, parseSessionEvent } from '@fieldbook/shared'
import type { ProjectorInput } from '../src/host/sessions/projector.ts'

/**
 * A recording's text with the recording computer's time zone taken out, which says where it was made: dsh tells the
 * model the time as `2026-12-02T08:25:50-06:00[America/Chicago]`, and the zone by name (`clientTimeZone`, "Browser
 * time zone for this request: …"). Each such time is written as the same moment in UTC
 * (`2026-12-02T14:25:50+00:00[UTC]`), and each zone's name as `UTC`.
 */
export function withoutTimeZone(text: string): string {
  return text
    .replace(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2}:\d{2})\[[A-Za-z_+\-/0-9]+\]/g, (_match, local: string, offset: string) => {
      const utc = new Date(`${local}${offset}`).toISOString().replace(/\.\d{3}Z$/, '')
      return `${utc}+00:00[UTC]`
    })
    .replace(/\b(Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[A-Za-z_]+(\/[A-Za-z_]+)?\b/g, 'UTC')
}

/** The inputs of a follow recording, in order. */
export function followInputs(text: string): ProjectorInput[] {
  const inputs: ProjectorInput[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    const record = JSON.parse(line) as Record<string, unknown>
    const value = record['type'] === 'item' && 'value' in record ? record['value'] : record
    const frame = parseFollowFrame(value)
    switch (frame.type) {
      case 'snapshot':
        inputs.push({ kind: 'snapshot', snapshot: frame })
        break
      case 'event':
        inputs.push({ kind: 'event', event: frame.event })
        break
      case 'assistant-stream':
        inputs.push({ kind: 'stream', frame: frame.frame })
        break
      case 'unknown':
        break
    }
  }
  return inputs
}

/** The session ID and folder of a follow recording, from its snapshot. */
export function followHeader(inputs: readonly ProjectorInput[]): { sessionId: string; cwd: string | undefined } {
  const first = inputs.find((input) => input.kind === 'snapshot')
  return first?.kind === 'snapshot' ? { sessionId: first.snapshot.header.id, cwd: first.snapshot.header.cwd } : { sessionId: 'session', cwd: undefined }
}

/** The events of one of dsh's session logs, numbered, with times one millisecond apart from its creation. */
export function sessionLogInputs(text: string): { sessionId: string; cwd: string | undefined; inputs: ProjectorInput[] } {
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const header = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
  const created = typeof header['createdAt'] === 'number' ? header['createdAt'] : 0
  const inputs: ProjectorInput[] = []
  lines.slice(1).forEach((line, index) => {
    const raw = JSON.parse(line) as Record<string, unknown>
    const event = parseSessionEvent({ ...raw, seq: typeof raw['seq'] === 'number' ? raw['seq'] : index, time: typeof raw['time'] === 'number' && raw['time'] > 0 ? raw['time'] : created + index })
    if (event !== undefined) inputs.push({ kind: 'event', event })
  })
  return { sessionId: String(header['id'] ?? 'session'), cwd: typeof header['cwd'] === 'string' ? header['cwd'] : undefined, inputs }
}

/** Every recording under some folders: follow recordings and dsh's session logs, by path. */
export function findRecordings(folders: readonly string[]): { follows: string[]; logs: string[] } {
  const follows: string[] = []
  const logs: string[] = []
  const walk = (folder: string, depth: number): void => {
    if (depth > 6) return
    for (const name of readdirSync(folder)) {
      if (name === 'node_modules' || name.startsWith('.')) continue
      const path = join(folder, name)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path, depth + 1)
      else if (name === 'frames.jsonl' || /[.-]frames\.jsonl$/.test(name)) follows.push(path)
      else if (/^session(\.\d+)?\.v4\.jsonl$/.test(name)) logs.push(path)
    }
  }
  for (const folder of folders) walk(folder, 0)
  return { follows: follows.sort(), logs: logs.sort() }
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}
