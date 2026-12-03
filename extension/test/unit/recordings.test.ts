// Every recorded session there is, when FIELDBOOK_RECORDINGS names where they are (folders, separated by ":"): Phase
// 0's evaluation (/mnt/Black/fieldbook-test/spike/eval on the development workstation) and dsh's own snapshot
// fixtures (its source at the pinned tag: snapshots/). Each must project without an error and leave nothing half
// done. The repository's own fixtures are always tested (projector.test.ts).
import { describe, expect, it } from 'vitest'
import { emptyProjection, project } from '../../src/host/sessions/projector.ts'
import { findRecordings, followHeader, followInputs, readText, sessionLogInputs } from '../recordings.ts'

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
    for (const item of items) {
      if (item.kind === 'text' || item.kind === 'thinking') expect(item.streaming).toBe(false)
      if (item.kind === 'tool') expect(item.state === 'running' || item.state === 'preparing').toBe(false)
    }
  })
})
