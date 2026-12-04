// What a connection trace says (strace -f -yy -e trace=connect,sendto,sendmsg,bind,listen), and whether each address
// in it is allowed: the rules of the privacy test (privacy.test.ts), kept apart so that the unit tests can check them on
// lines of strace's own (shared/test/connection-trace.test.ts).
//
// Each address a traced process gives the kernel must be one of:
//   - the test server's, the only machine Fieldbook may talk to;
//   - a socket of the traced processes' own: a loopback port or a Unix socket that one of them bound or listens on
//     (dsh's web server, the supervisor's gateway, the proxy's forwarder in the sandbox), reached by another of them;
//   - a Unix socket in the test's own folder (the agent's and the proxy's sockets);
//   - one of ALLOWED_UNIX below, each with its reason; nscd's and the session bus's only where the connection fails,
//     go through it;
//   - the kernel itself over netlink (the list of this computer's addresses that getaddrinfo asks for), AF_UNSPEC,
//     which takes a socket's address away rather than gives one, or an unnamed socket's own end.
// Anything else is refused: another machine, a port of this computer that none of them opened (a name server, a
// database, another program's server), an abstract socket of another program's (X11's, a session bus's), and any name
// lookup through a resolver.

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
  // computer. A command in the sandbox reaches no such thing (/run is empty there: sandbox-runner.test.ts).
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

/** One address a traced process gave the kernel. */
export interface Contact {
  readonly pid: string
  readonly call: string
  /** `inet HOST PORT`, `unix PATH`, `abstract NAME`, `netlink`, `unspec`, or the family's name. */
  readonly kind: string
  readonly host?: string
  readonly port?: number
  readonly path?: string
  readonly line: string
}

/** The loopback port a listening socket is on, from strace's -yy: `listen(21<TCP:[127.0.0.1:35093]>, 511)`. */
export function listeningPort(line: string): number | undefined {
  const found = /^\d+\s+listen\(\d+<TCP(?:v6)?:\[(.*):(\d+)\]>/.exec(line)
  return found === null ? undefined : Number(found[2])
}

/** Allowed only where the connection failed: through these, a lookup or another service could be reached. */
const ONLY_FAILED = new Set(['/var/run/nscd/socket', '/run/nscd/socket', `/run/user/${process.getuid?.() ?? 0}/bus`])

const SOCKADDR = /\{sa_family=(AF_[A-Z0-9]+)(.*?)\}/
/** The address a line of strace's gives, for the calls traced; nothing for a call without one (sendto(..., NULL, 0)). */
export function contactOf(line: string): Contact | undefined {
  const call = /^(\d+)\s+(?:<\.\.\. )?(connect|sendto|sendmsg|bind)\b/.exec(line)
  if (call === null) return undefined
  const found = SOCKADDR.exec(line)
  if (found === null) return undefined
  const [, family = '', rest = ''] = found
  const base = { pid: call[1] ?? '', call: call[2] ?? '', line }
  if (family === 'AF_INET') {
    const port = /sin_port=htons\((\d+)\)/.exec(rest)?.[1]
    const host = /sin_addr=inet_addr\("([^"]*)"\)/.exec(rest)?.[1]
    return { ...base, kind: 'inet', host: host ?? '?', port: Number(port ?? -1) }
  }
  if (family === 'AF_INET6') {
    const port = /sin6_port=htons\((\d+)\)/.exec(rest)?.[1]
    const host = /inet_pton\(AF_INET6, "([^"]*)"/.exec(rest)?.[1]
    // An IPv4 address carried in IPv6 is that IPv4 address.
    const plain = host?.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1')
    return { ...base, kind: 'inet', host: plain ?? '?', port: Number(port ?? -1) }
  }
  if (family === 'AF_UNIX') {
    const abstract = /sun_path=@"([^"]*)"/.exec(rest)?.[1]
    if (abstract !== undefined) return { ...base, kind: 'abstract', path: abstract }
    const path = /sun_path="([^"]*)"/.exec(rest)?.[1]
    // A socket with no name (an unnamed socketpair's end) has nothing to reach.
    return path === undefined ? { ...base, kind: 'unnamed' } : { ...base, kind: 'unix', path }
  }
  if (family === 'AF_NETLINK') return { ...base, kind: 'netlink' }
  if (family === 'AF_UNSPEC') return { ...base, kind: 'unspec' }
  return { ...base, kind: family }
}

export interface Judged {
  readonly allowed: readonly Contact[]
  readonly refused: readonly Contact[]
  /** How many of the allowed went to the test server. */
  readonly toServer: number
}

/** Judge a trace: what reached where, by the rules at the top of this file. `ownFolder` is the test's folder. */
export function judgeTrace(trace: string, server: { readonly hosts: readonly string[]; readonly port: number }, ownFolder: string): Judged {
  const contacts = trace.split('\n').map(contactOf).filter((contact): contact is Contact => contact !== undefined)
  // What the traced processes bound themselves: their own loopback ports and Unix sockets.
  // A port of 0 is given by the kernel at listen(), which strace's -yy shows.
  const boundPorts = new Set([
    ...contacts.filter((contact) => contact.call === 'bind' && contact.kind === 'inet' && contact.port !== 0).map((contact) => contact.port),
    ...trace.split('\n').map(listeningPort).filter((port): port is number => port !== undefined),
  ])
  const boundPaths = new Set(contacts.filter((contact) => contact.call === 'bind' && (contact.kind === 'unix' || contact.kind === 'abstract')).map((contact) => `${contact.kind}:${contact.path ?? ''}`))
  const loopback = (host: string | undefined): boolean => host !== undefined && (/^127\./.test(host) || host === '::1' || host === '0.0.0.0' || host === '::')
  const allowed: Contact[] = []
  const refused: Contact[] = []
  let toServer = 0
  for (const contact of contacts) {
    let ok: boolean
    if (contact.call === 'bind') {
      // Binding is listening here, or naming one's own end: not a contact. A bind on an address that is not this
      // computer's (only loopback and any-address are) is refused, though, as a socket meant to go out.
      ok = contact.kind !== 'inet' || loopback(contact.host)
    } else if (contact.kind === 'inet') {
      if (server.hosts.includes(contact.host ?? '') && contact.port === server.port) {
        ok = true
        toServer += 1
      } else {
        ok = loopback(contact.host) && boundPorts.has(contact.port ?? -1)
      }
    } else if (contact.kind === 'unix') {
      const path = contact.path ?? ''
      const failed = / = -1 E[A-Z]+/.test(contact.line)
      ok = path.startsWith(`${ownFolder}/`) || boundPaths.has(`unix:${path}`) || (ALLOWED_UNIX[path] !== undefined && (!ONLY_FAILED.has(path) || failed))
    } else if (contact.kind === 'abstract') {
      ok = boundPaths.has(`abstract:${contact.path ?? ''}`)
    } else {
      ok = contact.kind === 'netlink' || contact.kind === 'unspec' || contact.kind === 'unnamed'
    }
    ;(ok ? allowed : refused).push(contact)
  }
  return { allowed, refused, toServer }
}

