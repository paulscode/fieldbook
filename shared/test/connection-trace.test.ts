// The privacy test's rules (integration/connection-trace.ts) on lines as strace 6.8 writes them, with the options of
// TRACE_OPTIONS: real ones from traces of the agent, and lines made to fool a reader that searches rather than parses.
import { describe, expect, it } from 'vitest'
import { addressesOf, addressOf, callsOf, judgeTrace, optionsOf, programRefused, resolvedAddress, resolvedPort, setsNetwork, startsUnit, TRACE_OPTIONS } from './integration/connection-trace.ts'

const SERVER = { hosts: ['127.0.0.1'], port: 18188 }
const OWN = '/t/fieldbook-it-X'
const uid = process.getuid?.() ?? 0

const NODE = '/opt/node/bin/node'

function judged(...lines: string[]): { allowed: string[]; refused: string[]; toServer: number } {
  const result = judgeTrace(lines.join('\n'), SERVER, OWN, { nodePaths: [NODE] })
  return { allowed: result.allowed.map((contact) => contact.line), refused: result.refused.map((contact) => contact.line), toServer: result.toServer }
}

// bwrap's clone into a network namespace of its own, and its child in the sandbox's PID namespace, as strace names it.
const SANDBOX = [
  '100 execve("/usr/bin/bwrap", ["bwrap", "--unshare-net", "--", "node"], 0x7ffd /* 9 vars */) = 0',
  '100 clone(child_stack=NULL, flags=CLONE_NEWNS|CLONE_NEWUSER|CLONE_NEWPID|CLONE_NEWNET|SIGCHLD) = 101',
  "101 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, child_tidptr=0x75a9) = 2 /* 102 in strace's PID NS */",
  '102 execve("/opt/node/bin/node", ["node", "-e", "forwarder"], 0x5e6c /* 9 vars */) = 0',
]
const FORWARDER = '102 bind(21<TCP:[43129773]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0'

describe("the privacy test's reading of a trace", () => {
  it('asks strace for every network call, io_uring, the programs and the processes, with their PIDs and namespaces', () => {
    expect(TRACE_OPTIONS).toEqual(expect.arrayContaining(['-f', '-yy', '--pidns-translation']))
    expect(TRACE_OPTIONS.join(' ')).toContain('trace=%network,io_uring_setup,execve,clone,clone3,fork,vfork,unshare,setns')
  })

  it('reads the address of each family, and nothing from a call that gives none', () => {
    expect(addressOf('{sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("127.0.0.1")}')).toEqual({ kind: 'inet', host: '127.0.0.1', port: 18188 })
    expect(addressOf('{sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::ffff:93.184.216.34", &sin6_addr), sin6_scope_id=0}')).toEqual({ kind: 'inet', host: '93.184.216.34', port: 443 })
    expect(addressOf('{sa_family=AF_UNIX, sun_path="/run/user/1000/bus"}')).toEqual({ kind: 'unix', path: '/run/user/1000/bus' })
    expect(addressOf('{sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}')).toEqual({ kind: 'abstract', path: '/tmp/.X11-unix/X0' })
    expect(addressOf('{sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}')).toEqual({ kind: 'netlink' })
    expect(addressOf('NULL')).toBeUndefined()
    const [sendto] = callsOf('12 sendto(3<UDP:[1]>, "\\x00", 38, MSG_NOSIGNAL, NULL, 0) = 38')
    expect(sendto === undefined ? [] : addressesOf(sendto).map(addressOf)).toEqual([undefined])
    expect(resolvedPort('21<TCP:[127.0.0.1:35093]>')).toBe(35093)
    expect(resolvedPort('21<TCPv6:[[::1]:35093]>')).toBe(35093)
    expect(resolvedPort('21<TCP:[43129773]>')).toBeUndefined()
  })

  it('joins a call strace split in two, and takes a translated PID', () => {
    const calls = callsOf(['7 connect(3<TCP:[9]>, {sa_family=AF_INET, sin_port=htons(443), <unfinished ...>', '8 listen(4<TCP:[127.0.0.1:9]>, 5) = 0', '7 <... connect resumed>sin_addr=inet_addr("1.1.1.1")}, 16) = 0', "1 clone(flags=SIGCHLD) = 2 /* 55 in strace's PID NS */"].join('\n'))
    // In the order the calls began: the split connect where its first line was.
    expect(calls.map((call) => [call.pid, call.name, call.result])).toEqual([['7', 'connect', 0], ['8', 'listen', 0], ['1', 'clone', 55]])
    expect(addressOf(calls[0]?.args[1])).toEqual({ kind: 'inet', host: '1.1.1.1', port: 443 })
  })

  it('reads each message of sendmsg and sendmmsg by its msg_name, not by what the message holds', () => {
    const [sendmsg] = callsOf('5 sendmsg(3<UDP:[1]>, {msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("9.9.9.9")}, msg_namelen=16, msg_iov=[{iov_base="{sa_family=AF_UNIX, sun_path=\\"/t/fieldbook-it-X/a\\"}", iov_len=40}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 40')
    expect(sendmsg === undefined ? [] : addressesOf(sendmsg).map(addressOf)).toEqual([{ kind: 'inet', host: '9.9.9.9', port: 53 }])
    const [sendmmsg] = callsOf('5 sendmmsg(3<UDP:[1]>, [{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("1.1.1.1")}, msg_namelen=16, msg_iov=[{iov_base="a", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}, {msg_hdr={msg_name={sa_family=AF_INET6, sin6_port=htons(53), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2606:4700:4700::1111", &sin6_addr), sin6_scope_id=0}, msg_namelen=28, msg_iov=[{iov_base="b", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 2, 0) = 2')
    expect(sendmmsg === undefined ? [] : addressesOf(sendmmsg).map(addressOf)).toEqual([
      { kind: 'inet', host: '1.1.1.1', port: 53 },
      { kind: 'inet', host: '2606:4700:4700::1111', port: 53 },
    ])
  })

  it("takes no address from the data sent or a descriptor's description, however it is written", () => {
    const crafted = [
      // sendto's data holds the server's address; the address it goes to is the last argument.
      '1 sendto(3<UDP:[1]>, "{sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr(\\"127.0.0.1\\")}", 70, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("8.8.8.8")}, 16) = 70',
      // A socket whose path, in its description, holds an allowed address.
      '1 connect(3<UNIX-STREAM:[42,"/x/{sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr(\\"127.0.0.1\\")}"]>, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("203.0.113.9")}, 16) = 0',
      // sendmsg's data holds a msg_name of its own.
      '1 sendmsg(3<UDP:[1]>, {msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("8.8.4.4")}, msg_namelen=16, msg_iov=[{iov_base="msg_name={sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}", iov_len=60}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 60',
    ]
    expect(judged(...crafted)).toEqual({ allowed: [], refused: crafted, toServer: 0 })
  })

  it("allows the server, the processes' own ports and sockets, and the kernel, and counts what went to the server", () => {
    const lines = [
      '1 connect(24<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)',
      '2 bind(21<TCP:[42972715]>, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '2 listen(21<TCP:[127.0.0.1:35093]>, 511) = 0',
      '1 connect(26<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(35093), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)',
      `1 connect(21<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path="${OWN}/data/run/agent.sock"}, 110) = 0`,
      '5 execve("/usr/bin/systemd-run", ["systemd-run", "--user", "--scope", "--quiet", "--", "node"], 0x7ffd /* 9 vars */) = 0',
      `5 connect(3<UNIX-STREAM:[4,@"dbf2/bus/systemd-run/"]>, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/systemd/private"}, 33) = 0`,
      '5 bind(3<UNIX-STREAM:[4]>, {sa_family=AF_UNIX, sun_path=@"ddacdb655d34c5aa/bus/systemd-run/"}, 36) = 0',
      '6 connect(3<UNIX-STREAM:[5]>, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = -1 ENOENT (No such file or directory)',
      `6 connect(3<UNIX-STREAM:[6]>, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/bus"}, 21) = -1 ENOENT (No such file or directory)`,
      '6 sendto(5<NETLINK:[7]>, [{nlmsg_len=20}], 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 20',
      '6 connect(5<UDP:[8]>, {sa_family=AF_UNSPEC, sa_data="\\0\\0"}, 16) = 0',
    ]
    expect(judged(...lines)).toEqual({ allowed: lines.filter((line) => !line.includes(' listen(')), refused: [], toServer: 1 })
    expect(resolvedAddress('21<TCP:[127.0.0.1:35093]>')).toEqual({ host: '127.0.0.1', port: 35093 })
  })

  it("refuses another machine, a port nobody traced opened, a name server, a running nscd, and another program's sockets", () => {
    const refused = [
      '1 connect(24<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("93.184.216.34")}, 16) = -1 EINPROGRESS (Operation now in progress)',
      '1 connect(24<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18189), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1 connect(3<UDP:[2]>, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.53")}, 16) = 0',
      '1 sendto(3<UDP:[2]>, "\\x2c", 38, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("1.1.1.1")}, 16) = 38',
      '1 sendmsg(3<UDP:[2]>, {msg_name={sa_family=AF_INET6, sin6_port=htons(53), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2606:4700:4700::1111", &sin6_addr), sin6_scope_id=0}, msg_namelen=28}, 0) = 40',
      '1 connect(3<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = 0',
      '1 connect(3<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path="/run/systemd/resolve/io.systemd.Resolve"}, 42) = 0',
      '1 connect(3<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path="/run/docker.sock"}, 18) = 0',
      `1 connect(3<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/bus"}, 21) = 0`,
      '1 connect(3<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) = 0',
      '1 bind(3<TCP:[4]>, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("203.0.113.20")}, 16) = 0',
      '1 connect(3<TCP:[4]>, {sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("203.0.113.20")}, 16) = 0',
    ]
    expect(judged(...refused)).toEqual({ allowed: [], refused, toServer: 0 })
  })

  it('counts as its own no socket a bind that failed', () => {
    const failed = '3 bind(3<UNIX-STREAM:[1]>, {sa_family=AF_UNIX, sun_path="/run/docker.sock"}, 18) = -1 EADDRINUSE (Address already in use)'
    const reach = '3 connect(4<UNIX-STREAM:[2]>, {sa_family=AF_UNIX, sun_path="/run/docker.sock"}, 18) = 0'
    const abstract = ['3 bind(5<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) = -1 EADDRINUSE (Address already in use)', '3 connect(6<UNIX-STREAM:[4]>, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) = 0']
    const ports = [...SANDBOX, '102 bind(21<TCP:[5]>, {sa_family=AF_INET, sin_port=htons(5432), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EADDRINUSE (Address already in use)', '102 connect(22<TCP:[6]>, {sa_family=AF_INET, sin_port=htons(5432), sin_addr=inet_addr("127.0.0.1")}, 16) = 0']
    expect(judged(failed, reach).refused).toEqual([reach])
    expect(judged(...abstract).refused).toEqual([abstract[1]])
    expect(judged(...ports).refused).toEqual([ports[5]])
  })

  it("keeps each network namespace's loopback apart: the sandbox's 3128 is not this computer's, nor this computer's ports the sandbox's", () => {
    const inSandbox = '102 connect(22<TCP:[43129774]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)'
    const onHost = '1 connect(24<TCP:[7]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0'
    const sandboxToHostPort = '102 connect(23<TCP:[8]>, {sa_family=AF_INET, sin_port=htons(35093), sin_addr=inet_addr("127.0.0.1")}, 16) = 0'
    const sandboxToServer = '102 connect(23<TCP:[9]>, {sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("127.0.0.1")}, 16) = 0'
    const hostListens = '2 listen(21<TCP:[127.0.0.1:35093]>, 511) = 0'
    // A listen in the sandbox, which strace cannot name: no port of this computer's.
    const unnamed = '102 listen(21<TCP:[43129773]>, 511) = 0'
    const result = judged(...SANDBOX, FORWARDER, unnamed, hostListens, inSandbox, onHost, sandboxToHostPort, sandboxToServer)
    expect(result.refused).toEqual([onHost, sandboxToHostPort, sandboxToServer])
    expect(result.allowed).toContain(inSandbox)
    expect(result.toServer).toBe(0)
    // The same in a namespace made by unshare(), from the call on.
    const unshared = ['9 unshare(CLONE_NEWUSER|CLONE_NEWNET) = 0', '9 bind(3<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(7000), sin_addr=inet_addr("127.0.0.1")}, 16) = 0', '1 connect(3<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(7000), sin_addr=inet_addr("127.0.0.1")}, 16) = 0', '9 connect(4<TCP:[3]>, {sa_family=AF_INET, sin_port=htons(7000), sin_addr=inet_addr("127.0.0.1")}, 16) = 0']
    expect(judged(...unshared).refused).toEqual([unshared[2]])
  })

  it('refuses anything but a scope asked of systemd: a transient service, StartUnit, RestartUnit', () => {
    // dsh's own request, from a trace of the agent: a transient scope.
    const scope =
      '5 sendmsg(3<UNIX-STREAM:[4,@"dbf2/bus/systemd-run/"]>, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="l\\1\\0\\1 \\1\\0\\0\\1\\0\\0\\0\\300\\0\\0\\0\\1\\1o\\0\\31\\0\\0\\0/org/freedesktop/systemd1\\0\\0\\0\\0\\0\\0\\0\\3\\1s\\0\\22\\0\\0\\0StartTransientUnit\\0\\0\\0\\0\\0\\0\\2\\1s\\0 \\0\\0\\0org.freedesktop.systemd1.Manager\\0", iov_len=208}, {iov_base="/\\0\\0\\0dsh-subprocess-probe-3269147-d0c732fd327d.scope\\0\\4\\0\\0\\0fail\\0", iov_len=288}], msg_iovlen=2, msg_controllen=24, msg_flags=0}, MSG_DONTWAIT|MSG_NOSIGNAL) = 496'
    const service = scope.replace('dsh-subprocess-probe-3269147-d0c732fd327d.scope', 'run-evil.service')
    const start = scope.replace('StartTransientUnit', 'StartUnit').replace('dsh-subprocess-probe-3269147-d0c732fd327d.scope', 'evil.service')
    const restart = scope.replace('StartTransientUnit', 'RestartUnit')
    const nameless = scope.replace('dsh-subprocess-probe-3269147-d0c732fd327d.scope', 'x')
    expect(startsUnit(scope)).toBeUndefined()
    expect(startsUnit(service)).toBe('asks systemd for a transient .service, not a scope')
    expect(startsUnit(start)).toBe('asks systemd to StartUnit')
    expect(startsUnit(restart)).toBe('asks systemd to RestartUnit')
    expect(startsUnit(nameless)).toMatch(/whose name the trace does not show/)
    expect(judged(scope, service, start, restart).refused).toEqual([service, start, restart])
    expect(judgeTrace([scope, service].join('\n'), SERVER, OWN).refused[0]?.why).toMatch(/\.service/)
  })

  it('refuses systemd-run without a scope, systemctl that changes something, and D-Bus clients; allows what dsh runs', () => {
    expect(programRefused('/usr/bin/systemd-run', ['systemd-run', '--user', '--scope', '--quiet', '--', 'node'])).toBeUndefined()
    expect(programRefused('/usr/bin/systemctl', ['systemctl', '--user', 'show', 'x.scope', '--property=ActiveState'])).toBeUndefined()
    expect(programRefused('/usr/bin/systemd-run', ['systemd-run', '--user', '--', 'curl', 'example.com'])).toMatch(/without --user --scope/)
    expect(programRefused('/usr/bin/systemctl', ['systemctl', '--user', 'start', 'evil.service'])).toMatch(/systemctl start/)
    expect(programRefused('/usr/bin/busctl', ['busctl', '--user', 'call'])).toMatch(/D-Bus client/)
    const ran = '7 execve("/usr/bin/systemd-run", ["systemd-run", "--user", "--unit=evil", "--", "curl"], 0x7ffd /* 9 vars */) = 0'
    const tried = '7 execve("/home/you/bin/systemd-run", ["systemd-run", "--user", "--", "curl"], 0x7ffd /* 9 vars */) = -1 ENOENT (No such file or directory)'
    expect(judged(tried, ran).refused).toEqual([ran])
  })

  it("allows io_uring to Node alone: libuv's rings, and no other program's", () => {
    const node = [...SANDBOX, '102 io_uring_setup(256, {flags=IORING_SETUP_NO_SQARRAY, sq_thread_cpu=0, sq_entries=256, cq_entries=512}) = 22']
    const thread = [...SANDBOX, "102 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD, exit_signal=0}, 88) = 3 /* 103 in strace's PID NS */", '103 io_uring_setup(256, {flags=0}) = 23']
    const other = ['8 execve("/usr/bin/python3", ["python3", "ring.py"], 0x7ffd /* 9 vars */) = 0', '8 io_uring_setup(8, {flags=0}) = 3']
    expect(judged(...node).refused).toEqual([])
    expect(judged(...thread).refused).toEqual([])
    expect(judged(...other).refused).toEqual([other[1]])
  })

  // The cases below are the final review's (G to P), made into tests.

  it('allows io_uring to the Node programs it is told of alone, not to any program named node (G)', () => {
    const impostor = ['1 execve("/t/own/project/node", ["./node"], 0x0 /* 3 vars */) = 0', '1 io_uring_setup(8, {flags=0}) = 3']
    expect(judged(...impostor).refused).toEqual([impostor[1]])
    const real = ['1 execve("/opt/node/bin/node", ["node"], 0x0 /* 3 vars */) = 0', '1 io_uring_setup(8, {flags=0}) = 3']
    expect(judged(...real).refused).toEqual([])
    expect(judgeTrace(real.join('\n'), SERVER, OWN).refused).toHaveLength(1)
  })

  it("lets only systemd-run and systemctl reach the user's systemd, whatever another program sends there (H, I, J)", () => {
    const connect = `1 connect(3<UNIX-STREAM:[5]>, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/systemd/private"}, 33) = 0`
    // A program of its own, writing to it with write() (not traced), or splitting the method, or a decoy scope.
    const python = ['1 execve("/usr/bin/python3", ["python3"], 0x0) = 0', connect]
    expect(judged(...python).refused).toEqual([connect])
    const split = [connect, '1 sendmsg(3<UNIX-STREAM:[5]>, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="StartTrans", iov_len=10}, {iov_base="ientUnit\\0evil.service", iov_len=20}], msg_iovlen=2, msg_controllen=0, msg_flags=0}, 0) = 30']
    expect(judged(...split).refused).toContain(connect)
    const decoy = [connect, '1 sendmsg(3<UNIX-STREAM:[5]>, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="StartTransientUnit\\0\\x7fs\\0decoy.scope\\0evil.service", iov_len=40}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 40']
    expect(judged(...decoy).refused).toContain(connect)
    // The program at the time of the connect counts, not the one it ran later.
    const before = [connect, '1 execve("/usr/bin/systemctl", ["systemctl", "--user", "show", "x.scope"], 0x0) = 0']
    expect(judged(...before).refused).toEqual([connect])
    const tool = ['1 execve("/usr/bin/systemctl", ["systemctl", "--user", "show", "x.scope"], 0x0) = 0', connect]
    expect(judged(...tool).refused).toEqual([])
  })

  it("reads systemd-run's own options only, up to its command (L)", () => {
    expect(optionsOf(['systemd-run', '--user', '/bin/echo', '--scope'])).toEqual(['--user'])
    expect(optionsOf(['systemd-run', '--user', '--scope', '--', 'x', '--y'])).toEqual(['--user', '--scope'])
    expect(programRefused('/usr/bin/systemd-run', ['systemd-run', '--user', '/bin/echo', '--scope'])).toMatch(/without --user --scope/)
    const line = '1 execve("/usr/bin/systemd-run", ["systemd-run", "--user", "/bin/echo", "--scope"], 0x0) = 0'
    expect(judged(line).refused).toEqual([line])
  })

  it('counts only a setns into a network namespace as a move to another (M)', () => {
    expect(setsNetwork(['5</proc/1/ns/mnt>', 'CLONE_NEWNS'])).toBe(false)
    expect(setsNetwork(['5</proc/1/ns/net>', 'CLONE_NEWNET'])).toBe(true)
    expect(setsNetwork(['5</proc/1/ns/net>', '0'])).toBe(true)
    expect(setsNetwork(['5<net:[4026531840]>', '0'])).toBe(true)
    expect(setsNetwork(['5<mnt:[4026531841]>', '0'])).toBe(false)
    const mount = ['1 setns(5</proc/1/ns/mnt>, CLONE_NEWNS) = 0', '1 bind(3<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(6379), sin_addr=inet_addr("127.0.0.1")}, 16) = 0', '1 connect(4<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(6379), sin_addr=inet_addr("127.0.0.1")}, 16) = 0']
    expect(judged(...mount).refused).toEqual([mount[2]])
  })

  it('takes a PID used again for the process the latest clone made, not for one that had it before (N)', () => {
    const reused = [
      '50 connect(4<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1 clone(child_stack=NULL, flags=CLONE_NEWNET|SIGCHLD) = 50',
      '50 bind(21<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '50 connect(5<TCP:[3]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
    ]
    expect(judged(...reused).refused).toEqual([reused[0]])
  })

  it('keys own ports by address too: a port bound on one loopback address is not another\'s', () => {
    const lines = [...SANDBOX, FORWARDER, '102 connect(22<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.2")}, 16) = 0']
    expect(judged(...lines).refused).toEqual([lines[5]])
    const any = [...SANDBOX, '102 bind(21<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(9000), sin_addr=inet_addr("0.0.0.0")}, 16) = 0', '102 connect(22<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(9000), sin_addr=inet_addr("127.0.0.2")}, 16) = 0']
    expect(judged(...any).refused).toEqual([])
  })

  it("finds a thread's parent when the thread's first call is logged before the clone that made it returns", () => {
    // Lines 154 to 156 of a real trace: Node's clone3 split, its new thread's io_uring_setup logged in between.
    const split = [
      '4126074 execve("/opt/node/bin/node", ["node", "dsh"], 0x7ffd /* 9 vars */) = 0',
      "4126074 clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD|CLONE_SYSVSEM|CLONE_SETTLS|CLONE_PARENT_SETTID|CLONE_CHILD_CLEARTID, child_tid=0x7af9e30ef990, parent_tid=0x7af9e30ef990, exit_signal=0, stack=0x7af9e28ef000, stack_size=0x7ffdc0, tls=0x7af9e30ef6c0} <unfinished ...>",
      "4126088 io_uring_setup(256, {flags=IORING_SETUP_NO_SQARRAY, sq_thread_cpu=0, sq_thread_idle=0, sq_entries=256, cq_entries=512, features=IORING_FEAT_SINGLE_MMAP|IORING_FEAT_NODROP|IORING_FEAT_SUBMIT_STABLE|IORING_FEAT_RW_CUR_POS|IORING_FEAT_CUR_PERSONALITY|IORING_FEAT_FAST_POLL|IORING_FEAT_POLL_32BITS|IORING_FEAT_SQPOLL_NONFIXED|IORING_FEAT_EXT_ARG|IORING_FEAT_NATIVE_WORKERS|IORING_FEAT_RSRC_TAGS|IORING_FEAT_CQE_SKIP|IORING_FEAT_LINKED_FILE|IORING_FEAT_REG_REG_RING, sq_off={head=0, tail=4, ring_mask=16, ring_entries=24, flags=36, dropped=32, array=0, user_addr=0}, cq_off={head=8, tail=12, ring_mask=20, ring_entries=28, overflow=44, cqes=64, flags=40, user_addr=0}}) = 11<anon_inode:[io_uring]>",
      "4126074 <... clone3 resumed> => {parent_tid=[4126088]}, 88) = 4126088",
    ]
    expect(split[1]).toMatch(/clone3\(.* <unfinished \.\.\.>$/)
    expect(split[2]).toMatch(/^4126088 io_uring_setup\(/)
    expect(split[3]).toMatch(/^4126074 <\.\.\. clone3 resumed> .* = 4126088$/)
    expect(judged(...split).refused).toEqual([])
    // Ordered by the clone's end, the thread would have no parent, and its ring would be no program's.
    expect(callsOf(split.join('\n')).map((call) => call.name)).toEqual(['execve', 'clone3', 'io_uring_setup'])
  })

  it('puts a child made by a split clone3 into a network namespace in that namespace, from its first call', () => {
    const lines = [
      '1 clone3({flags=CLONE_NEWNET|CLONE_NEWUSER, exit_signal=SIGCHLD, stack=NULL, stack_size=0} <unfinished ...>',
      '9 bind(21<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1 <... clone3 resumed>, 88) = 9',
      '9 connect(5<TCP:[3]>, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1 connect(4<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
    ]
    // The child's bind is in its own namespace from the start: its own connect there is to its own port; the parent's,
    // on this computer's loopback, is not.
    expect(judged(...lines).refused).toEqual([lines[4]])
  })

  it('takes a clone3 into a network namespace as one (O), and keeps a Unix socket bound in a sandbox there (P)', () => {
    const clone3 = ['1 clone3({flags=CLONE_NEWNET|CLONE_NEWUSER, exit_signal=SIGCHLD, stack=NULL, stack_size=0}, 88) = 9', '9 bind(21<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}, 16) = 0', '1 connect(4<TCP:[2]>, {sa_family=AF_INET, sin_port=htons(8080), sin_addr=inet_addr("127.0.0.1")}, 16) = 0']
    expect(judged(...clone3).refused).toEqual([clone3[2]])
    const unix = [...SANDBOX, '102 bind(3<UNIX-STREAM:[1]>, {sa_family=AF_UNIX, sun_path="/tmp/.X11-unix/X0"}, 20) = 0', '1 connect(4<UNIX-STREAM:[2]>, {sa_family=AF_UNIX, sun_path="/tmp/.X11-unix/X0"}, 20) = 0', '102 connect(5<UNIX-STREAM:[3]>, {sa_family=AF_UNIX, sun_path="/tmp/.X11-unix/X0"}, 20) = 0']
    expect(judged(...unix).refused).toEqual([unix[5]])
  })
})
