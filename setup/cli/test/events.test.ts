// What setup --events writes, and how stdin is read when another program runs setup: the token's line, and its end as
// a stop.
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { jsonLines } from '../src/events.ts'
import type { SetupEvent } from '../src/events.ts'
import { Report } from '../src/report.ts'
import type { Signals, StopSignal } from '../src/signals.ts'
import { stdinChannel } from '../src/stdin.ts'

const NO_SIGNALS: Signals = { on: () => () => undefined }

describe('the events', () => {
  it('are one JSON object a line, with no character a page or a terminal acts on', () => {
    let written = ''
    const sink = jsonLines((text) => {
      written += text
    })
    sink({ type: 'line', mark: 'ok', text: 'a‮b\u001b[31m\nc' })
    sink({ type: 'done', code: 0 })
    const lines = written.split('\n')
    expect(lines).toHaveLength(3)
    expect(JSON.parse(lines[0] ?? '')).toEqual({ type: 'line', mark: 'ok', text: 'a<U+202E>b[31mc' })
    expect(JSON.parse(lines[1] ?? '')).toEqual({ type: 'done', code: 0 })
  })

  it('carry each step, mark and note a report says', () => {
    const said: SetupEvent[] = []
    const report = new Report({ out: () => undefined, err: () => undefined, env: {}, cwd: '/', interactive: false, sharedTerminal: false, script: '' }, undefined, (event) => said.push(event))
    report.step(3, 'The server')
    report.ok('found', 'more')
    report.warn('look')
    report.note('noted')
    report.say('said only to a person')
    expect(said).toEqual([
      { type: 'step', step: 3, title: 'The server' },
      { type: 'line', mark: 'ok', text: 'found' },
      { type: 'line', mark: 'warn', text: 'look' },
      { type: 'line', mark: 'note', text: '   noted'.trim() },
    ])
  })
})

describe('stdin, for a program that runs setup', () => {
  it('gives its first line once, and keeps nothing after it', async () => {
    const input = new PassThrough()
    const channel = stdinChannel(input, NO_SIGNALS)
    input.write('lls_TEST')
    input.write('_token\r\nmore\n')
    expect(await channel.firstLine()).toBe('lls_TEST_token')
    expect(await channel.firstLine()).toBe('lls_TEST_token')
  })

  it('says its end as a stop, to whoever listens then or later, and gives what came as the line', async () => {
    const input = new PassThrough()
    const channel = stdinChannel(input, NO_SIGNALS)
    const heard: StopSignal[] = []
    const off = channel.signals.on((signal) => heard.push(signal))
    input.end('partial')
    await new Promise((resolve) => setImmediate(resolve))
    expect(heard).toEqual(['SIGHUP'])
    expect(await channel.firstLine()).toBe('partial')
    off()
    const late: StopSignal[] = []
    channel.signals.on((signal) => late.push(signal))
    await new Promise((resolve) => setImmediate(resolve))
    expect(late).toEqual(['SIGHUP'])
  })

  it('passes the process\'s own signals on too', () => {
    const listeners: ((signal: StopSignal) => void)[] = []
    const processSignals: Signals = { on: (listener) => (listeners.push(listener), () => undefined) }
    const channel = stdinChannel(new PassThrough(), processSignals)
    const heard: StopSignal[] = []
    channel.signals.on((signal) => heard.push(signal))
    for (const listener of listeners) listener('SIGTERM')
    expect(heard).toEqual(['SIGTERM'])
  })
})
