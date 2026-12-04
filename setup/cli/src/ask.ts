// Questions on the terminal: the question on stderr, the answer from stdin. A command asks only when there is a
// terminal to ask on (Io.interactive); without one it needs the answers on its command line, or --yes.
import { createInterface } from 'node:readline/promises'

/**
 * Ctrl-C (or Ctrl-D on an empty answer) at a question, or Ctrl-C while setup waits for a pairing's approval
 * (`waiting`) or while npm installs DeepSeek Harness (`install`): the command stops, with exit code 130.
 */
export class Cancelled extends Error {
  override name = 'Cancelled'
  readonly at: 'question' | 'waiting' | 'install'
  constructor(at: 'question' | 'waiting' | 'install' = 'question') {
    super(at === 'question' ? 'Stopped at a question.' : at === 'waiting' ? 'Stopped while waiting for an approval.' : 'Stopped while installing DeepSeek Harness.')
    this.at = at
  }
}

export interface Asker {
  /** Yes or no; Enter alone gives `defaultAnswer`. */
  yesNo(question: string, defaultAnswer: boolean): Promise<boolean>
  /** A line of text, trimmed. */
  line(question: string): Promise<string>
  /** A line of text that is not shown while it is typed (a token), trimmed. */
  hidden(question: string): Promise<string>
}

/** The answer to a yes-or-no question: `y` or `yes`, `n` or `no` in any case, or nothing for the default. */
export function yesNoAnswer(answer: string, defaultAnswer: boolean): boolean | undefined {
  const word = answer.trim().toLowerCase()
  if (word === '') return defaultAnswer
  if (word === 'y' || word === 'yes') return true
  if (word === 'n' || word === 'no') return false
  return undefined
}

export function terminalAsker(): Asker {
  return {
    async yesNo(question, defaultAnswer) {
      const choices = defaultAnswer ? '[Y/n]' : '[y/N]'
      for (;;) {
        const answer = yesNoAnswer(await readLine(`${question} ${choices} `), defaultAnswer)
        if (answer !== undefined) return answer
        process.stderr.write('Answer y or n.\n')
      }
    },
    async line(question) {
      return (await readLine(question)).trim()
    },
    async hidden(question) {
      return (await readHidden(question)).trim()
    },
  }
}

async function readLine(question: string): Promise<string> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  const stop = new AbortController()
  prompt.on('SIGINT', () => stop.abort())
  try {
    return await prompt.question(question, { signal: stop.signal })
  } catch {
    process.stderr.write('\n')
    throw new Cancelled()
  } finally {
    prompt.close()
  }
}

/** Read a line with the terminal's echo off: nothing typed is shown, and Backspace and Ctrl-U still edit it. */
function readHidden(question: string): Promise<string> {
  const input = process.stdin
  process.stderr.write(question)
  return new Promise((resolve, reject) => {
    let value = ''
    const wasRaw = input.isRaw
    const finish = (error?: Error): void => {
      input.off('data', onData)
      input.setRawMode(wasRaw)
      input.pause()
      process.stderr.write('\n')
      if (error === undefined) resolve(value)
      else reject(error)
    }
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish()
        if (char === '\u0003' || (char === '\u0004' && value === '')) return finish(new Cancelled())
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1)
        else if (char === '\u0015') value = ''
        else if (char >= ' ') value += char
      }
    }
    input.setEncoding('utf8')
    input.setRawMode(true)
    input.on('data', onData)
    input.resume()
  })
}
