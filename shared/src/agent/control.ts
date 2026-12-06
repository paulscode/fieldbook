// The supervisor's control socket, run/agent.sock: one JSON object per line each way. A request is
// `{id, type, ...}`; its answer is `{id, ok: true, ...}` or `{id, ok: false, error: {code, message}}`. The requests
// are a table of handlers, so that more can be added (checkpoints for undo will be).
//
// Listening on the socket is also what makes a supervisor the only one for its runtime folder. The socket file is
// created by listening; a second supervisor's listen fails with EADDRINUSE, and it then looks at what is there
// (probeSocket). A supervisor that answers, or one that accepts the connection and does not answer in time (busy,
// or paused: the kernel accepts for a process that is stopped), is alive, and the socket is left to it. Only when
// nothing accepts the connection (ECONNREFUSED: the process that listened is gone) is the file stale, and only then is
// it removed and the listen tried again, under a lock file, so that of two supervisors starting at the same moment
// exactly one removes it and listens. The supervisor has claimed agent.where before (supervisor.ts), which it does
// only when no live supervisor is recorded there: so a socket is replaced only when no live supervisor is known.
//
// On Windows, Node has no Unix sockets (a path that is not a pipe's is refused: EACCES), so the supervisor listens on a
// named pipe, and the socket's path holds its name instead (agent.pipe, in the runtime folder): \\.\pipe\fieldbook-
// and 32 random hex digits, new for each supervisor. Pipe names are one namespace for every account of the computer,
// which any of them may list, so a fixed name could be taken first by another account and answer in the supervisor's
// place; a random one, written where only the person can read it, cannot be known beforehand. Its DACL is the one
// Windows gives a pipe by default (full control for the person, SYSTEM and Administrators, read for others, who can
// then send nothing), and the sandbox's commands, at Low integrity, may not write to it (no-write-up). Which
// supervisor listens is decided under the lock file as above: a name file whose pipe answers is left to it.
import { randomBytes } from 'node:crypto'
import { chmod, lstat, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer, Socket } from 'node:net'
import type { Server } from 'node:net'
import { writeFileAtomic } from '../atomic.ts'
import { withLock } from './lock.ts'

/** A named pipe of the supervisor's, as agent.pipe names it on Windows. */
const PIPE_NAME = /^\\\\\.\\pipe\\fieldbook-[0-9a-f]{32}$/

/** Whether the control endpoint is a named pipe whose name is in the file (Windows), not a socket. */
export function usesPipeFile(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

/** A new pipe name for a supervisor: \\.\pipe\fieldbook- and 32 random hex digits. */
export function newPipeName(): string {
  return `\\\\.\\pipe\\fieldbook-${randomBytes(16).toString('hex')}`
}

/** The pipe name a name file holds, or undefined where there is none or it holds something else. */
export function parsePipeName(text: string): string | undefined {
  const name = text.split(/\r?\n/)[0]?.trim() ?? ''
  return PIPE_NAME.test(name) ? name : undefined
}

/**
 * Where to connect for a control endpoint: the socket's path itself; on Windows, the pipe its name file names (a file
 * that is not there, or names nothing of the supervisor's form, is no endpoint: ENOENT, as for a socket file).
 */
export async function connectPath(socketPath: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (!usesPipeFile(platform)) return socketPath
  const name = parsePipeName(await readFile(socketPath, 'utf8').catch(() => ''))
  if (name === undefined) throw Object.assign(new Error(`No agent's pipe is named in ${socketPath}.`), { code: 'ENOENT' })
  return name
}

/** Connect to a control endpoint (connectPath), as net.createConnection does: errors come as the socket's `error`. */
function connectTo(socketPath: string): Socket {
  if (!usesPipeFile()) return createConnection(socketPath)
  // The pipe's name is read first; the socket connects once it is known, and fails as a socket does when it is not.
  const socket = new Socket()
  void connectPath(socketPath).then(
    (pipe) => socket.connect(pipe),
    (error: unknown) => socket.destroy(error as Error),
  )
  return socket
}

export type ControlAnswer = Readonly<Record<string, unknown>>

/** Answers one type of request. A thrown ControlRefusal becomes `ok: false` with its code and message. */
export type ControlHandler = (request: Readonly<Record<string, unknown>>) => Promise<ControlAnswer> | ControlAnswer

/** A request the supervisor declines, with a reason for the client. */
export class ControlRefusal extends Error {
  override name = 'ControlRefusal'
  readonly code: string
  readonly extra: ControlAnswer

  constructor(code: string, message: string, extra: ControlAnswer = {}) {
    super(message)
    this.code = code
    this.extra = extra
  }
}

/** Nothing answered on the control socket: no supervisor is running (or it is stuck). */
export class AgentUnreachableError extends Error {
  override name = 'AgentUnreachableError'
}

/**
 * The longest request line accepted; anything longer closes the connection. The longest request is an undo's
 * (checkpoints/agent.ts): MAX_UNDO_PATHS paths of up to 4096 bytes, each up to six times as long in JSON (`\u0001`),
 * which this holds.
 */
export const MAX_LINE_BYTES = 4 * 1024 * 1024

/** The most paths an undo request names (checkpoints/agent.ts): MAX_LINE_BYTES holds them whatever they are. */
export const MAX_UNDO_PATHS = 100

/** How long a supervisor that is starting waits for an existing one to answer before calling it stale. */
const PING_TIMEOUT_MS = 3000

export class ControlServer {
  readonly #server: Server
  readonly #sockets: Set<Socket>
  /** On Windows: the file that names the pipe, and the pipe, so that closing takes the name away if it is still ours. */
  readonly #pipe: { readonly nameFile: string; readonly pipe: string } | undefined

  private constructor(server: Server, sockets: Set<Socket>, pipe?: { readonly nameFile: string; readonly pipe: string }) {
    this.#server = server
    this.#sockets = sockets
    this.#pipe = pipe
  }

  /**
   * Listen on the control socket, unless another supervisor already answers there.
   * @param handlers - by request type. `ping` must be among them: it is how another supervisor sees this one.
   * @returns the server, or `already-running`.
   */
  static async listen(socketPath: string, lockPath: string, handlers: Readonly<Record<string, ControlHandler>>): Promise<ControlServer | 'already-running'> {
    if (usesPipeFile()) return ControlServer.#listenOnPipe(socketPath, lockPath, handlers)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const sockets = new Set<Socket>()
      const server = createServer((socket) => serve(socket, sockets, handlers))
      if (await listenOn(server, socketPath)) return ControlServer.#ready(server, sockets, socketPath)
      if ((await probeSocket(socketPath)) !== 'none') return 'already-running'
      const outcome = await withLock(lockPath, async () => {
        if ((await probeSocket(socketPath)) !== 'none') return 'already-running' as const
        await removeStaleSocket(socketPath)
        return (await listenOn(server, socketPath)) ? ('listening' as const) : ('taken' as const)
      })
      if (outcome === 'already-running') return outcome
      if (outcome === 'listening') return ControlServer.#ready(server, sockets, socketPath)
      // Another supervisor listened between the removal and this listen: ask it on the next round.
    }
    throw new Error(`Could not listen on ${socketPath}, and nothing answers there.`)
  }

  /**
   * Windows: under the lock, a supervisor whose pipe the name file names and that answers (or is silent) is left to;
   * otherwise a new pipe, and its name written in the file.
   */
  static async #listenOnPipe(nameFile: string, lockPath: string, handlers: Readonly<Record<string, ControlHandler>>): Promise<ControlServer | 'already-running'> {
    return withLock(lockPath, async () => {
      if ((await probeSocket(nameFile)) !== 'none') return 'already-running' as const
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const sockets = new Set<Socket>()
        const server = createServer((socket) => serve(socket, sockets, handlers))
        const pipe = newPipeName()
        if (!(await listenOn(server, pipe))) continue
        await writeFileAtomic(nameFile, `${pipe}\n`, { mode: 0o600, dirMode: 0o700 })
        return new ControlServer(server, sockets, { nameFile, pipe })
      }
      throw new Error(`Could not listen on a named pipe for ${nameFile}.`)
    })
  }

  static async #ready(server: Server, sockets: Set<Socket>, socketPath: string): Promise<ControlServer> {
    // Reachable only by the person anyway (the run folder is 0700); the file says so as well.
    await chmod(socketPath, 0o600)
    return new ControlServer(server, sockets)
  }

  /** Stop listening; Node removes the socket file. Open connections are ended. */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()))
    for (const socket of this.#sockets) socket.end()
    setTimeout(() => {
      for (const socket of this.#sockets) socket.destroy()
    }, 1000).unref()
    await closed
    const pipe = this.#pipe
    if (pipe !== undefined && parsePipeName(await readFile(pipe.nameFile, 'utf8').catch(() => '')) === pipe.pipe) await rm(pipe.nameFile, { force: true })
  }
}

/** @returns whether the server now listens; `false` when the path is taken. */
function listenOn(server: Server, socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      if (error.code === 'EADDRINUSE') resolve(false)
      else reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve(true)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
}

/** Remove what is at the socket's path, if it is a socket. Anything else there is not ours to remove. */
async function removeStaleSocket(socketPath: string): Promise<void> {
  let isSocket: boolean
  try {
    isSocket = (await lstat(socketPath)).isSocket()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!isSocket) throw new Error(`${socketPath} is not a socket. Remove it, then start the agent again.`)
  await rm(socketPath, { force: true })
}

/**
 * What is at a control socket's path:
 * - `answers`: a supervisor answered a ping;
 * - `silent`: something accepted the connection and did not answer within `timeoutMs`, or the connection could not
 *   be made for another reason than that nobody listens: a supervisor that is busy or paused, which is alive;
 * - `none`: no socket file, or nobody listens on it (the process that did is gone).
 */
export type SocketProbe = 'answers' | 'silent' | 'none'

/** What connecting says when nothing listens at a socket's path, or nothing could. */
const NOTHING_THERE = ['ENOENT', 'ECONNREFUSED', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG']

export function probeSocket(socketPath: string, timeoutMs = PING_TIMEOUT_MS): Promise<SocketProbe> {
  return new Promise((resolve) => {
    const socket = connectTo(socketPath)
    socket.setEncoding('utf8')
    let buffer = ''
    let settled = false
    const finish = (outcome: SocketProbe): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(outcome)
    }
    const timer = setTimeout(() => finish('silent'), timeoutMs)
    socket.on('connect', () => socket.write(`${JSON.stringify({ type: 'ping', id: 1 })}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.includes('\n')) finish('answers')
    })
    // Nobody listens, or nothing can listen at that path (too long, or not in a folder): nothing is there.
    socket.on('error', (error: NodeJS.ErrnoException) => finish(NOTHING_THERE.includes(error.code ?? '') ? 'none' : 'silent'))
    // Accepted, then closed without an answer: something listens there.
    socket.on('close', () => finish('silent'))
  })
}

function serve(socket: Socket, sockets: Set<Socket>, handlers: Readonly<Record<string, ControlHandler>>): void {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.setEncoding('utf8')
  let buffer = ''
  socket.on('error', () => socket.destroy())
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let lineBreak = buffer.indexOf('\n')
    while (lineBreak !== -1) {
      const line = buffer.slice(0, lineBreak)
      buffer = buffer.slice(lineBreak + 1)
      if (line.trim() !== '') {
        void answer(line, handlers).then((reply) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`)
        })
      }
      lineBreak = buffer.indexOf('\n')
    }
    if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
      buffer = ''
      socket.end(`${JSON.stringify({ ok: false, error: { code: 'too-long', message: 'The request is too long.' } })}\n`)
    }
  })
}

async function answer(line: string, handlers: Readonly<Record<string, ControlHandler>>): Promise<ControlAnswer> {
  let request: unknown
  try {
    request = JSON.parse(line)
  } catch {
    return { ok: false, error: { code: 'bad-request', message: 'A request is one JSON object on one line.' } }
  }
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return { ok: false, error: { code: 'bad-request', message: 'A request is one JSON object on one line.' } }
  }
  const fields = request as Record<string, unknown>
  const id = typeof fields['id'] === 'number' || typeof fields['id'] === 'string' ? fields['id'] : null
  const type = fields['type']
  const handler = typeof type === 'string' && Object.hasOwn(handlers, type) ? handlers[type] : undefined
  if (handler === undefined) return { id, ok: false, error: { code: 'unknown-request', message: `The agent does not know the request ${JSON.stringify(type)}.` } }
  try {
    return { ...(await handler(fields)), id, ok: true }
  } catch (error) {
    if (error instanceof ControlRefusal) return { ...error.extra, id, ok: false, error: { code: error.code, message: error.message } }
    return { id, ok: false, error: { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
  }
}

/**
 * Send one request to the supervisor and wait for its answer.
 * @returns the answer, `ok` true or false.
 * @throws AgentUnreachableError when nothing listens on the socket, or nothing answers in time.
 */
export async function askControl(
  socketPath: string,
  request: Readonly<Record<string, unknown>> & { readonly type: string },
  { timeoutMs = 5000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ControlAnswer> {
  return new Promise((resolve, reject) => {
    const socket = connectTo(socketPath)
    socket.setEncoding('utf8')
    let buffer = ''
    let settled = false
    const finish = (outcome: ControlAnswer | Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (outcome instanceof Error) reject(outcome)
      else resolve(outcome)
    }
    const timer = setTimeout(() => finish(new AgentUnreachableError(`The agent did not answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs)
    // Given up by the caller: the connection closes, and the request is answered as one that could not be made.
    const onAbort = (): void => finish(new AgentUnreachableError('The request was given up.'))
    if (signal?.aborted === true) onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('close', () => signal?.removeEventListener('abort', onAbort))
    socket.on('connect', () => socket.write(`${JSON.stringify({ ...request, id: 1 })}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const lineBreak = buffer.indexOf('\n')
      if (lineBreak === -1) return
      try {
        const reply = JSON.parse(buffer.slice(0, lineBreak)) as unknown
        if (typeof reply !== 'object' || reply === null) throw new Error('not an object')
        finish(reply as ControlAnswer)
      } catch {
        finish(new AgentUnreachableError('The agent answered something that is not an answer.'))
      }
    })
    socket.on('error', (error: NodeJS.ErrnoException) => finish(new AgentUnreachableError(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'The agent is not running.' : `The agent could not be asked: ${error.message}`)))
    socket.on('close', () => finish(new AgentUnreachableError('The agent closed the connection without an answer.')))
  })
}
