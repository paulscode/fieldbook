// stdin, for `fieldbook setup --events` run by another program (the VS Code extension's first run): its first line
// can carry the token (--token-stdin), and its end says the program that started setup is gone (its window closed, or
// it stopped), which stops setup where a stop signal would: while it waits for a pairing's approval, or while npm
// installs DeepSeek Harness. A person's run of setup never reads stdin this way.
import type { Signals, StopSignal } from './signals.ts'

export interface StdinChannel {
  /** The first line, without its line break; '' when stdin ended before one. */
  firstLine(): Promise<string>
  /** The process's own stop signals, and the end of stdin as a SIGHUP. */
  readonly signals: Signals
}

/** The most the first line may be: a token is a few dozen characters. */
const MAX_LINE = 16 * 1024

export function stdinChannel(input: NodeJS.ReadableStream, processSignals: Signals): StdinChannel {
  const listeners = new Set<(signal: StopSignal) => void>()
  let ended = false
  let buffer = ''
  let line: string | undefined
  const waiting: ((line: string) => void)[] = []
  const settle = (value: string): void => {
    line ??= value
    for (const resolve of waiting.splice(0)) resolve(line)
  }
  input.on('data', (chunk: Buffer | string) => {
    if (line !== undefined) return
    buffer += chunk.toString()
    const end = buffer.indexOf('\n')
    if (end !== -1) settle(buffer.slice(0, end).replace(/\r$/, ''))
    else if (buffer.length > MAX_LINE) settle('')
    // Nothing kept once the line is taken: the token is not held here longer than it must be.
    if (line !== undefined) buffer = ''
  })
  const gone = (): void => {
    if (ended) return
    ended = true
    settle(buffer.replace(/\r$/, ''))
    buffer = ''
    for (const listener of [...listeners]) listener('SIGHUP')
  }
  input.on('end', gone)
  input.on('close', gone)
  input.on('error', gone)
  input.resume()
  return {
    firstLine: () => (line !== undefined ? Promise.resolve(line) : new Promise((resolve) => waiting.push(resolve))),
    signals: {
      on(listener) {
        listeners.add(listener)
        const off = processSignals.on(listener)
        // Gone before anything listened: said at once.
        if (ended) queueMicrotask(() => listener('SIGHUP'))
        return () => {
          listeners.delete(listener)
          off()
        }
      },
    },
  }
}
