// What a trace of the agent says, and whether each thing in it is allowed: the rules of the privacy test
// (privacy.test.ts), kept apart so that the unit tests can check them on lines of strace's own
// (shared/test/connection-trace.test.ts). The trace is strace's, with TRACE_OPTIONS below.
//
// Each line is read by its structure, not searched: the arguments are split as strace writes them (quoted strings,
// braces, brackets and a descriptor's <...> kept whole), so that the data a program sends, or a path in a descriptor's
// description, cannot pass for an address. A call strace split in two (<unfinished ...>, <... resumed>) is joined.
//
// Every process is placed in its network namespace, from the clone() that made it (CLONE_NEWNET: a namespace of its
// own, as bwrap's --unshare-net makes for a command in the sandbox; a PID used again is each time the process the
// latest clone made) or an unshare() or setns() into another network namespace it made; a loopback address, and a
// path in a sandbox's own /tmp and /run, mean a different place in each. --pidns-translation gives the PIDs of children made in a sandbox's PID
// namespace as strace sees them.
//
// Each address a traced process gives the kernel (connect, bind, sendto, sendmsg, sendmmsg) must be one of:
//   - the test server's, from this computer's own network namespace: the only machine Fieldbook may talk to;
//   - a loopback address and port of the traced processes' own, in the same namespace: in this computer's, one that
//     strace saw them listen on (-yy names the address of a socket in strace's own namespace only); in a sandbox's,
//     one bound there (the proxy's forwarder on 3128, for the command beside it);
//   - a Unix socket in the test's own folder, or one a traced process bound in the same namespace;
//   - an abstract socket a traced process bound in the same namespace;
//   - one of ALLOWED_UNIX below, each with its reason; nscd's and the session bus's only where the connection fails;
//     the user's systemd only from systemd-run and systemctl themselves (the program the process ran then, by its
//     path as the system resolves it), whose own options are judged below;
//   - the kernel itself over netlink, AF_UNSPEC (which takes an address away), or an unnamed socket's own end.
// A bind that failed names nothing. And besides addresses:
//   - what is sent over any socket must not ask systemd to start a unit (StartUnit and the like), nor a transient unit
//     other than a scope (dsh asks for a .scope per command: the command stays dsh's child, and in the trace); a
//     .service would run outside the trace;
//   - systemd-run only with --user --scope among its own options (before its command), systemctl only to read (show,
//     status, is-active, ...), and no D-Bus client programs (busctl, dbus-send, gdbus);
//   - io_uring_setup only by the Node programs the test names (its own and the install's), whose libuv sets up rings
//     for files and for its own event loop and submits no connect through them: a ring set up by anything else could
//     reach the network where strace does not see it.
// Anything else is refused.

import { realpathSync } from 'node:fs'

/**
 * Unix sockets outside the test's folder that a process may try, and why each is not a way out. A connection to one
 * that is not there (ENOENT) is still listed here: the test reads what was tried, not what answered.
 */
export const ALLOWED_UNIX: Readonly<Record<string, string>> = {
  // glibc asks the name service cache daemon first, for users and groups (git's and bash's getpwuid) as for hosts.
  // Allowed only where the connection fails, nscd not running: through a running one, a host could be looked up.
  '/var/run/nscd/socket': "glibc's name service cache, tried first for this computer's users; only where it is not running",
  '/run/nscd/socket': "the same, by /run's own name",
  // dsh puts each command it runs in a scope of the user's own systemd (systemd-run --user --scope, and systemctl
  // --user to watch it), to stop all of its processes at once: the service manager of this person's session, on this
  // computer. What is sent to it is read too: a scope, never a unit that would run elsewhere. A command in the
  // sandbox reaches no such thing (/run is empty there: sandbox-runner.test.ts).
  [`/run/user/${process.getuid?.() ?? 0}/systemd/private`]: "the user's own systemd, which dsh asks for a scope per command",
  // Where there is no user systemd (a CI runner without a session), systemd's tools may look for the session bus
  // instead and find nothing: allowed only where the connection fails, as a bus would reach other services.
  [`/run/user/${process.getuid?.() ?? 0}/bus`]: "the user's session bus, tried by systemd's tools; only where it is not there",
  // nss-systemd's user database, for the same lookups of users and groups where systemd provides them.
  '/run/systemd/userdb/io.systemd.Multiplexer': "systemd's user database, for this computer's users and groups",
  '/run/systemd/userdb/io.systemd.DynamicUser': "systemd's dynamic users, the same",
  '/run/systemd/userdb/io.systemd.Home': "systemd-homed's users, the same",
  '/run/systemd/userdb/io.systemd.Machine': "systemd-machined's users, the same",
  // Inside the sandbox, the session's socket of the proxy, mounted there by the sandbox script: the supervisor's own.
  '/run/fieldbook-proxy.sock': "the session's socket of Fieldbook's proxy, in the sandbox (the supervisor's own)",
}

/** Allowed only where the connection failed: through these, a lookup or another service could be reached. */
const ONLY_FAILED = new Set(['/var/run/nscd/socket', '/run/nscd/socket', `/run/user/${process.getuid?.() ?? 0}/bus`])

/** strace's options for the trace this file reads. */
export const TRACE_OPTIONS: readonly string[] = ['-f', '-qq', '-yy', '--pidns-translation', '-s', '2048', '-e', 'trace=%network,io_uring_setup,execve,clone,clone3,fork,vfork,unshare,setns', '-e', 'signal=none']

/** One call of the trace, joined where strace split it. */
export interface Call {
  /** Its place in the trace, in calls. */
  readonly index: number
  readonly pid: string
  readonly name: string
  /** The arguments as strace wrote them, split at the top level. */
  readonly args: readonly string[]
  /** The return value (for clone, the child's PID as strace sees it), or undefined for `?`. */
  readonly result: number | undefined
  readonly line: string
}

/** One address a traced process gave the kernel, or another thing the rules judge. */
export interface Contact {
  readonly pid: string
  readonly call: string
  /** `inet`, `unix`, `abstract`, `netlink`, `unspec`, `unnamed`, the family's name, or `dbus`, `exec`, `io_uring`. */
  readonly kind: string
  readonly host?: string
  readonly port?: number
  readonly path?: string
  /** Whether the call succeeded. */
  readonly ok: boolean
  /** The network namespace it was made in: `host` for this computer's. */
  readonly netns: string
  readonly line: string
  /** Why it is refused, for what is judged by its content. */
  readonly why?: string
}

const CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}' }

/**
 * Split a list as strace writes it, at the commas outside quotes and brackets. `text` starts just after the opening
 * bracket; the split ends at its closing one (`end`). A `<` opens only after a digit: a descriptor's description.
 */
export function splitTop(text: string): { parts: string[]; end: number } {
  const parts: string[] = []
  const stack: string[] = []
  let start = 0
  let i = 0
  for (; i < text.length; i += 1) {
    const c = text[i] ?? ''
    if (c === '"') {
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1
      continue
    }
    if (c === '<' && /\d/.test(text[i - 1] ?? '')) {
      stack.push('>')
      continue
    }
    const close = CLOSE[c]
    if (close !== undefined) {
      stack.push(close)
      continue
    }
    if (stack.length > 0 && c === stack[stack.length - 1]) {
      stack.pop()
      continue
    }
    if (stack.length === 0 && (c === ')' || c === ']' || c === '}')) break
    if (stack.length === 0 && c === ',') {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  const last = text.slice(start, i).trim()
  if (last !== '' || parts.length > 0) parts.push(last)
  return { parts, end: i }
}

/** The fields of a struct as strace writes it, `{a=1, b={...}}`, by name. */
export function fieldsOf(struct: string): Map<string, string> {
  const fields = new Map<string, string>()
  if (!struct.startsWith('{')) return fields
  for (const part of splitTop(struct.slice(1)).parts) {
    const at = part.indexOf('=')
    if (at > 0 && !fields.has(part.slice(0, at))) fields.set(part.slice(0, at), part.slice(at + 1))
  }
  return fields
}

/**
 * The calls of a trace, each split call joined, in the order they began: a call strace split (`<unfinished ...>`, then
 * `<... name resumed>`) takes the place of its first line. A thread's first call can be logged before the clone that
 * made it returns, and it is the clone's beginning that comes first; ordered by its end, the clone would come after
 * the child's call, which would then have no parent.
 */
export function callsOf(trace: string): Call[] {
  const pending = new Map<string, { readonly text: string; readonly slot: number }>()
  const slots: (Omit<Call, 'index'> | undefined)[] = []
  for (const raw of trace.split('\n')) {
    let line = raw
    let slot = slots.length
    const unfinished = /^(\d+)\s+(.*) <unfinished \.\.\.>$/.exec(line)
    if (unfinished !== null) {
      pending.set(unfinished[1] ?? '', { text: unfinished[2] ?? '', slot })
      slots.push(undefined)
      continue
    }
    const resumed = /^(\d+)\s+<\.\.\. \w+ resumed>(.*)$/.exec(line)
    if (resumed !== null) {
      const before = pending.get(resumed[1] ?? '')
      if (before === undefined) continue
      pending.delete(resumed[1] ?? '')
      line = `${resumed[1] ?? ''} ${before.text}${resumed[2] ?? ''}`
      slot = before.slot
    }
    const head = /^(\d+)\s+(\w+)\(/.exec(line)
    if (head === null) continue
    const body = line.slice(head[0].length)
    const { parts, end } = splitTop(body)
    const rest = body.slice(end + 1)
    const value = /^\s*=\s*(-?\d+|0x[0-9a-f]+|\?)/.exec(rest)
    const translated = /\/\* (\d+) in strace's PID NS \*\//.exec(rest)
    const result = translated !== null ? Number(translated[1]) : value === null || value[1] === '?' ? undefined : Number(value[1])
    const call = { pid: head[1] ?? '', name: head[2] ?? '', args: parts, result, line }
    if (slot === slots.length) slots.push(call)
    else slots[slot] = call
  }
  // A call left unfinished (its process ended first) has no result, and is left out.
  return slots.flatMap((call) => (call === undefined ? [] : [call])).map((call, index) => ({ index, ...call }))
}

/** An address as strace writes a sockaddr, `{sa_family=AF_INET, ...}`. */
export function addressOf(text: string | undefined): Pick<Contact, 'kind' | 'host' | 'port' | 'path'> | undefined {
  if (text === undefined || !text.startsWith('{sa_family=')) return undefined
  const fields = fieldsOf(text)
  const family = fields.get('sa_family') ?? ''
  const port = (field: string): number => Number(/^htons\((\d+)\)$/.exec(fields.get(field) ?? '')?.[1] ?? -1)
  if (family === 'AF_INET') return { kind: 'inet', host: /^inet_addr\("([^"]*)"\)$/.exec(fields.get('sin_addr') ?? '')?.[1] ?? '?', port: port('sin_port') }
  if (family === 'AF_INET6') {
    // inet_pton(AF_INET6, "::1", &sin6_addr) is a part without a name: found by its form.
    const part = splitTop(text.slice(1)).parts.find((each) => each.startsWith('inet_pton('))
    const host = /^inet_pton\(AF_INET6, "([^"]*)", &sin6_addr\)$/.exec(part ?? '')?.[1]
    // An IPv4 address carried in IPv6 is that IPv4 address.
    return { kind: 'inet', host: host?.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1') ?? '?', port: port('sin6_port') }
  }
  if (family === 'AF_UNIX') {
    const path = fields.get('sun_path')
    if (path === undefined) return { kind: 'unnamed' }
    const quoted = /^(@?)"((?:[^"\\]|\\.)*)"$/.exec(path)
    if (quoted === null) return { kind: 'unix', path: '?' }
    return { kind: quoted[1] === '@' ? 'abstract' : 'unix', path: quoted[2] ?? '' }
  }
  if (family === 'AF_NETLINK') return { kind: 'netlink' }
  if (family === 'AF_UNSPEC') return { kind: 'unspec' }
  return { kind: family }
}

/** The addresses a call gives: its sockaddr argument, or each message's msg_name. */
export function addressesOf(call: Pick<Call, 'name' | 'args'>): string[] {
  switch (call.name) {
    case 'connect':
    case 'bind':
      return call.args[1] === undefined ? [] : [call.args[1]]
    case 'sendto':
      return call.args[4] === undefined ? [] : [call.args[4]]
    case 'sendmsg':
      return [fieldsOf(call.args[1] ?? '').get('msg_name') ?? '']
    case 'sendmmsg': {
      const list = call.args[1] ?? ''
      if (!list.startsWith('[')) return []
      return splitTop(list.slice(1)).parts.map((message) => fieldsOf(fieldsOf(message).get('msg_hdr') ?? '').get('msg_name') ?? '')
    }
    default:
      return []
  }
}

/** The address of a socket strace could name, in its own network namespace (-yy): `21<TCP:[127.0.0.1:35093]>`. */
export function resolvedAddress(descriptor: string | undefined): { host: string; port: number } | undefined {
  const found = /^\d+<TCP(?:v6)?:\[(?:\[([^\]]*)\]|([^\]:]+)):(\d+)\]>$/.exec(descriptor ?? '')
  return found === null ? undefined : { host: found[1] ?? found[2] ?? '', port: Number(found[3]) }
}

/** Its port only. */
export const resolvedPort = (descriptor: string | undefined): number | undefined => resolvedAddress(descriptor)?.port

/** D-Bus methods that start or restart a unit of systemd's: what they start runs outside the trace. */
const STARTS_UNIT = /(?:^|[^A-Za-z])((?:Start|Restart|TryRestart|ReloadOrRestart|ReloadOrTryRestart|Reload)Unit(?:Replace|WithFlags)?|EnqueueUnitJob|EnqueueMarkedJobs|StartTransientUnit)(?![A-Za-z])/g
const UNIT_NAME = /[A-Za-z0-9_@:.\\-]+?\.(scope|service|socket|timer|path|mount|automount|swap|target|slice|device)(?![A-Za-z])/

/** Why what a call sends asks systemd to run something outside the trace, or nothing. */
export function startsUnit(line: string): string | undefined {
  for (const found of line.matchAll(STARTS_UNIT)) {
    const method = found[1] ?? ''
    if (method !== 'StartTransientUnit') return `asks systemd to ${method}`
    const unit = UNIT_NAME.exec(line.slice((found.index ?? 0) + found[0].length))
    if (unit === null) return 'asks systemd for a transient unit whose name the trace does not show'
    if (unit[1] !== 'scope') return `asks systemd for a transient .${unit[1] ?? ''}, not a scope`
  }
  return undefined
}

const READ_ONLY_SYSTEMCTL = new Set(['show', 'status', 'is-active', 'is-failed', 'is-enabled', 'list-units', 'cat'])

/** A program's options: its arguments up to the first that is not one (or `--`), where its command begins. */
export function optionsOf(argv: readonly string[]): string[] {
  const options: string[] = []
  for (const arg of argv.slice(1)) {
    if (arg === '--' || !arg.startsWith('-')) break
    options.push(arg)
  }
  return options
}

/** Why a program started is not allowed, or nothing. */
export function programRefused(program: string, argv: readonly string[]): string | undefined {
  const name = program.split('/').pop() ?? ''
  if (['busctl', 'dbus-send', 'gdbus', 'dbus-launch', 'qdbus'].includes(name)) return `runs ${name}, a D-Bus client`
  if (name === 'systemd-run') {
    // Its own options only: a --scope in the command it runs is that command's.
    const options = optionsOf(argv)
    if (!(options.includes('--user') && options.includes('--scope'))) return 'runs systemd-run without --user --scope'
  }
  if (name === 'systemctl') {
    const verb = argv.slice(1).find((arg) => !arg.startsWith('-'))
    if (verb === undefined || !READ_ONLY_SYSTEMCTL.has(verb)) return `runs systemctl ${verb ?? ''}, which changes something`
  }
  return undefined
}

/** A path as the system resolves it, links followed; as it is where it cannot be resolved here. */
function resolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The only programs that may reach the user's systemd: systemd's own tools, as installed. */
const SYSTEMD_TOOLS = ['/usr/bin/systemd-run', '/usr/bin/systemctl', '/bin/systemd-run', '/bin/systemctl']
const USER_SYSTEMD = `/run/user/${process.getuid?.() ?? 0}/systemd/private`

/**
 * Whether a call's setns() moves the process to another network namespace: with CLONE_NEWNET, or with no type and a
 * descriptor of a network namespace (`5</proc/1/ns/net>`, `5<net:[4026531840]>`).
 */
export function setsNetwork(args: readonly string[]): boolean {
  const type = args[1] ?? ''
  if (/CLONE_NEWNET/.test(type)) return true
  return (type === '0' || type === '') && /(?:\/ns\/net>|<net:\[)/.test(args[0] ?? '')
}

/** A quoted string of strace's, unquoted (its escapes kept). */
const unquote = (text: string | undefined): string => /^"((?:[^"\\]|\\.)*)"/.exec(text ?? '')?.[1] ?? ''

interface Lineage {
  readonly parent: string
  readonly index: number
  readonly newNet: boolean
}

export interface JudgeOptions {
  /** The Node programs the agent runs (its install's, the tests'): the only ones whose io_uring rings are allowed. */
  readonly nodePaths?: readonly string[]
}

export interface Judged {
  readonly allowed: readonly Contact[]
  readonly refused: readonly Contact[]
  /** How many of the allowed went to the test server. */
  readonly toServer: number
}

/** Judge a trace by the rules at the top of this file. `ownFolder` is the test's folder. */
export function judgeTrace(trace: string, server: { readonly hosts: readonly string[]; readonly port: number }, ownFolder: string, options: JudgeOptions = {}): Judged {
  const calls = callsOf(trace)
  const nodes = new Set((options.nodePaths ?? []).map(resolved))
  const tools = new Set(SYSTEMD_TOOLS.map(resolved))
  // Who made whom (a PID may be used again: each process by the clone that made it, the latest before the call), and
  // where each process's network namespace and program changed.
  const lineage = new Map<string, Lineage[]>()
  const netChanges = new Map<string, number[]>()
  const execs = new Map<string, { index: number; program: string }[]>()
  for (const call of calls) {
    if (['clone', 'clone3', 'fork', 'vfork'].includes(call.name) && call.result !== undefined && call.result > 0) {
      const child = String(call.result)
      lineage.set(child, [...(lineage.get(child) ?? []), { parent: call.pid, index: call.index, newNet: /CLONE_NEWNET/.test(call.args.join(',')) }])
    }
    if ((call.name === 'unshare' && /CLONE_NEWNET/.test(call.args[0] ?? '') && call.result === 0) || (call.name === 'setns' && call.result === 0 && setsNetwork(call.args))) {
      netChanges.set(call.pid, [...(netChanges.get(call.pid) ?? []), call.index])
    }
    if (call.name === 'execve' && call.result === 0) execs.set(call.pid, [...(execs.get(call.pid) ?? []), { index: call.index, program: unquote(call.args[0]) }])
  }
  const madeAt = (pid: string, index: number): Lineage | undefined => (lineage.get(pid) ?? []).filter((made) => made.index < index).pop()
  const netnsAt = (pid: string, index: number, depth = 0): string => {
    const made = madeAt(pid, index)
    // Only what happened since the process was made: before, the PID was another's.
    const changed = (netChanges.get(pid) ?? []).filter((at) => at < index && at > (made?.index ?? -1))
    if (changed.length > 0) return `${pid}@${changed[changed.length - 1] ?? 0}`
    if (made === undefined || depth > 10_000) return 'host'
    return made.newNet ? `${pid}@${made.index}` : netnsAt(made.parent, made.index, depth + 1)
  }
  const programAt = (pid: string, index: number, depth = 0): string => {
    const made = madeAt(pid, index)
    const ran = (execs.get(pid) ?? []).filter((exec) => exec.index < index && exec.index > (made?.index ?? -1))
    if (ran.length > 0) return ran[ran.length - 1]?.program ?? ''
    if (made === undefined || depth > 10_000) return ''
    return programAt(made.parent, made.index, depth + 1)
  }

  // The traced processes' own sockets, each in its namespace: loopback addresses and ports, and the Unix and abstract
  // sockets bound (a sandbox's /tmp and /run are its own, so a path bound there is not this computer's).
  const owned = new Set<string>()
  for (const call of calls) {
    if (call.result !== 0) continue
    const netns = netnsAt(call.pid, call.index)
    if (call.name === 'listen' && netns === 'host') {
      const address = resolvedAddress(call.args[0])
      if (address !== undefined) owned.add(`inet:host:${address.host}:${address.port}`)
    }
    if (call.name === 'bind') {
      const address = addressOf(call.args[1])
      // In a sandbox's namespace strace cannot name a socket's address, so the address it was bound to stands for it.
      if (address?.kind === 'inet' && netns !== 'host' && (address.port ?? 0) > 0) owned.add(`inet:${netns}:${address.host ?? ''}:${address.port ?? 0}`)
      if (address?.kind === 'unix' || address?.kind === 'abstract') owned.add(`${address.kind}:${netns}:${address.path ?? ''}`)
    }
  }
  /** Whether a loopback address and port is one the processes of that namespace listen on, or on every address. */
  const ownPort = (netns: string, host: string, port: number): boolean =>
    [host, host.includes(':') ? '::' : '0.0.0.0', '::'].some((listening) => owned.has(`inet:${netns}:${listening}:${port}`))

  const loopback = (host: string | undefined): boolean => host !== undefined && (/^127\./.test(host) || host === '::1')
  const allowed: Contact[] = []
  const refused: Contact[] = []
  let toServer = 0
  const judge = (contact: Contact, ok: boolean): void => {
    ;(ok ? allowed : refused).push(contact)
  }
  for (const call of calls) {
    const netns = netnsAt(call.pid, call.index)
    const base = { pid: call.pid, call: call.name, ok: call.result !== undefined && call.result >= 0, netns, line: call.line }
    if (call.name === 'io_uring_setup') {
      const program = programAt(call.pid, call.index)
      judge({ ...base, kind: 'io_uring', path: program, why: 'sets up an io_uring ring, through which it could reach the network unseen' }, program !== '' && nodes.has(resolved(program)))
      continue
    }
    if (call.name === 'execve') {
      if (!base.ok) continue
      const argv = splitTop((call.args[1] ?? '').slice(1)).parts.map((arg) => unquote(arg))
      const why = programRefused(unquote(call.args[0]), argv)
      judge({ ...base, kind: 'exec', path: unquote(call.args[0]), ...(why === undefined ? {} : { why }) }, why === undefined)
      continue
    }
    if (call.name === 'sendto' || call.name === 'sendmsg' || call.name === 'sendmmsg') {
      const why = startsUnit(call.line)
      if (why !== undefined) judge({ ...base, kind: 'dbus', why }, false)
    }
    for (const text of addressesOf(call)) {
      const address = addressOf(text)
      if (address === undefined) continue
      const contact: Contact = { ...base, ...address }
      if (call.name === 'bind') {
        // Binding is listening here, or naming one's own end: not a contact. A bind on an address that is not this
        // computer's (only loopback and any-address are) is refused, though, as a socket meant to go out.
        judge(contact, !contact.ok || address.kind !== 'inet' || loopback(address.host) || address.host === '0.0.0.0' || address.host === '::')
      } else if (address.kind === 'inet') {
        if (netns === 'host' && server.hosts.includes(address.host ?? '') && address.port === server.port) {
          toServer += 1
          judge(contact, true)
        } else {
          judge(contact, loopback(address.host) && ownPort(netns, address.host ?? '', address.port ?? -1))
        }
      } else if (address.kind === 'unix') {
        const path = address.path ?? ''
        // The user's systemd, for systemd's own tools alone: what they ask of it is what their options say (above).
        const listed = ALLOWED_UNIX[path] !== undefined && (!ONLY_FAILED.has(path) || !contact.ok) && (path !== USER_SYSTEMD || tools.has(resolved(programAt(call.pid, call.index))))
        judge(contact, path.startsWith(`${ownFolder}/`) || owned.has(`unix:${netns}:${path}`) || listed)
      } else if (address.kind === 'abstract') {
        judge(contact, owned.has(`abstract:${netns}:${address.path ?? ''}`))
      } else {
        judge(contact, address.kind === 'netlink' || address.kind === 'unspec' || address.kind === 'unnamed')
      }
    }
  }
  return { allowed, refused, toServer }
}
