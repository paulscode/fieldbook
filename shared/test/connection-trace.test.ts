// The privacy test's rules (integration/connection-trace.ts) on lines as strace 6.8 writes them, with -f -yy.
import { describe, expect, it } from 'vitest'
import { contactOf, judgeTrace, listeningPort } from './integration/connection-trace.ts'

const SERVER = { hosts: ['127.0.0.1'], port: 18188 }
const OWN = '/t/fieldbook-it-X'
const uid = process.getuid?.() ?? 0

function judged(...lines: string[]): { allowed: string[]; refused: string[]; toServer: number } {
  const result = judgeTrace(lines.join('\n'), SERVER, OWN)
  return { allowed: result.allowed.map((contact) => contact.line), refused: result.refused.map((contact) => contact.line), toServer: result.toServer }
}

describe("the privacy test's reading of a connection trace", () => {
  it('reads the address of each family, and nothing from a call that gives none', () => {
    expect(contactOf('12 connect(24<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("127.0.0.1")}, 16) = 0')).toMatchObject({ pid: '12', call: 'connect', kind: 'inet', host: '127.0.0.1', port: 18188 })
    expect(contactOf('12 connect(3, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::ffff:93.184.216.34", &sin6_addr), sin6_scope_id=0}, 28) = -1 ENETUNREACH (Network is unreachable)')).toMatchObject({ kind: 'inet', host: '93.184.216.34', port: 443 })
    expect(contactOf('12 connect(3, {sa_family=AF_UNIX, sun_path="/run/user/1000/bus"}, 21) = 0')).toMatchObject({ kind: 'unix', path: '/run/user/1000/bus' })
    expect(contactOf('12 connect(3, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) = 0')).toMatchObject({ kind: 'abstract', path: '/tmp/.X11-unix/X0' })
    expect(contactOf('12 sendto(5, [{nlmsg_len=20}], 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 20')).toMatchObject({ call: 'sendto', kind: 'netlink' })
    expect(contactOf('12 sendto(3, "\\x00", 38, MSG_NOSIGNAL, NULL, 0) = 38')).toBeUndefined()
    expect(contactOf('12 <... connect resumed>) = 0')).toBeUndefined()
    expect(listeningPort('12 listen(21<TCP:[127.0.0.1:35093]>, 511) = 0')).toBe(35093)
    expect(listeningPort('12 listen(21<UNIX-STREAM:[99]>, 511) = 0')).toBeUndefined()
  })

  it("allows the server, the processes' own ports and sockets, and the kernel, and counts what went to the server", () => {
    const lines = [
      '1 connect(24, {sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)',
      '2 bind(21, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '2 listen(21<TCP:[127.0.0.1:35093]>, 511) = 0',
      '1 connect(26, {sa_family=AF_INET, sin_port=htons(35093), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)',
      '3 bind(21, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '4 connect(5, {sa_family=AF_INET, sin_port=htons(3128), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      `1 connect(21, {sa_family=AF_UNIX, sun_path="${OWN}/data/run/agent.sock"}, 110) = 0`,
      '4 connect(3, {sa_family=AF_UNIX, sun_path="/run/fieldbook-proxy.sock"}, 110) = 0',
      `5 connect(3, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/systemd/private"}, 33) = 0`,
      '5 bind(3, {sa_family=AF_UNIX, sun_path=@"ddacdb655d34c5aa/bus/systemd-run/"}, 36) = 0',
      '6 connect(3, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = -1 ENOENT (No such file or directory)',
      `6 connect(3, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/bus"}, 21) = -1 ENOENT (No such file or directory)`,
      '6 sendto(5, [{nlmsg_len=20}], 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 20',
      '6 connect(5, {sa_family=AF_UNSPEC, sa_data="\\0\\0"}, 16) = 0',
    ]
    expect(judged(...lines)).toEqual({ allowed: lines.filter((line) => !line.includes(' listen(')), refused: [], toServer: 1 })
  })

  it("refuses another machine, a port nobody traced opened, a name server, a running nscd, and another program's sockets", () => {
    const refused = [
      '1 connect(24, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("93.184.216.34")}, 16) = -1 EINPROGRESS (Operation now in progress)',
      '1 connect(24, {sa_family=AF_INET, sin_port=htons(18189), sin_addr=inet_addr("127.0.0.1")}, 16) = 0',
      '1 connect(3, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.53")}, 16) = 0',
      '1 sendto(3, "\\x2c", 38, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("1.1.1.1")}, 16) = 38',
      '1 sendmsg(3, {msg_name={sa_family=AF_INET6, sin6_port=htons(53), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2606:4700:4700::1111", &sin6_addr), sin6_scope_id=0}, msg_namelen=28}, 0) = 40',
      '1 connect(3, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = 0',
      '1 connect(3, {sa_family=AF_UNIX, sun_path="/run/systemd/resolve/io.systemd.Resolve"}, 42) = 0',
      '1 connect(3, {sa_family=AF_UNIX, sun_path="/run/docker.sock"}, 18) = 0',
      `1 connect(3, {sa_family=AF_UNIX, sun_path="/run/user/${uid}/bus"}, 21) = 0`,
      '1 connect(3, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) = 0',
      '1 bind(3, {sa_family=AF_INET, sin_port=htons(0), sin_addr=inet_addr("203.0.113.20")}, 16) = 0',
      '1 connect(3, {sa_family=AF_INET, sin_port=htons(18188), sin_addr=inet_addr("203.0.113.20")}, 16) = 0',
    ]
    expect(judged(...refused)).toEqual({ allowed: [], refused, toServer: 0 })
  })
})
