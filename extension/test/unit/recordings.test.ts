// Every recorded session there is, when FIELDBOOK_RECORDINGS names where they are (folders, separated by ":"): Phase
// 0's evaluation (/mnt/Black/fieldbook-test/spike/eval on the development workstation) and dsh's own snapshot
// fixtures (its source at the pinned tag: snapshots/). Each must project without an error and leave nothing half
// done. The repository's own fixtures are always tested (projector.test.ts).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { emptyProjection, project } from '../../src/host/sessions/projector.ts'
import { isConversation } from '../../src/shared/check.ts'
import { findRecordings, followHeader, followInputs, readText, sessionLogInputs, withoutTimeZone } from '../recordings.ts'

const folders = (process.env['FIELDBOOK_RECORDINGS'] ?? '').split(':').filter((folder) => folder !== '')
const found = folders.length === 0 ? { follows: [], logs: [] } : findRecordings(folders)
if (folders.length === 0) process.stderr.write('Skipping the recorded-session corpus: set FIELDBOOK_RECORDINGS to the folders that hold it.\n')

describe.skipIf(folders.length === 0)('every recorded session in FIELDBOOK_RECORDINGS', () => {
  it('finds some', () => {
    expect(found.follows.length + found.logs.length).toBeGreaterThan(0)
  })

  it.each([...found.follows, ...found.logs])('%s', (path) => {
    const text = readText(path)
    const recorded = /frames\.jsonl$/.test(path)
      ? (() => {
          const inputs = followInputs(text)
          return { start: followHeader(inputs), inputs }
        })()
      : (() => {
          const log = sessionLogInputs(text)
          return { start: { sessionId: log.sessionId, cwd: log.cwd }, inputs: log.inputs }
        })()
    let state = emptyProjection(recorded.start)
    for (const input of recorded.inputs) state = project(state, input)
    const { items } = state.conversation
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length)
    expect(isConversation(JSON.parse(JSON.stringify(state.conversation)))).toBe(true)
    for (const item of items) {
      if (item.kind === 'text' || item.kind === 'thinking') expect(item.streaming).toBe(false)
      if (item.kind === 'tool') expect(item.state === 'running' || item.state === 'preparing').toBe(false)
    }
  })
})

describe("the repository's own recordings", () => {
  it('give every time dsh told the model in UTC, and name no time zone: where they were made is not in them', () => {
    expect(withoutTimeZone('now: 2026-12-02T08:25:50-06:00[America/Chicago]\nBrowser time zone for this request: America/Chicago.')).toBe(
      'now: 2026-12-02T14:25:50+00:00[UTC]\nBrowser time zone for this request: UTC.',
    )
    expect(withoutTimeZone('"clientTimeZone":"America/Argentina/Buenos_Aires"')).toBe('"clientTimeZone":"UTC"')
    const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url))
    for (const name of readdirSync(fixtures).filter((file) => file.endsWith('.jsonl'))) {
      const text = readFileSync(join(fixtures, name), 'utf8')
      expect(withoutTimeZone(text), name).toBe(text)
    }
  })
})
