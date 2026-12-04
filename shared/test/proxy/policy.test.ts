import { afterEach, describe, expect, it } from 'vitest'
import { LOOKUPS_IN_ALL, LOOKUPS_PER_SESSION, MAX_ANSWERS_PER_SESSION, MAX_WAITING_PER_SESSION, NetworkPolicy } from '../../src/proxy/policy.ts'
import type { NetworkQuestion, PolicyOptions, Verdict } from '../../src/proxy/policy.ts'

// Names and the addresses a stand-in DNS gives them; the addresses are judged as they really are.
const DNS: Record<string, string[]> = {
  'registry.example': ['93.184.216.34'],
  'two.example': ['93.184.216.35', '2606:4700::1'],
  'mixed.example': ['127.0.0.1', '93.184.216.36'],
  'nas.home': ['192.168.1.20'],
  'loop.example': ['127.0.0.1'],
  'metadata.example': ['169.254.169.254'],
  'outcrop.home': ['192.168.1.5'],
  'own.example': ['203.0.114.7'],
}

// This computer's own addresses, as its interfaces would have them: one on the internet (a cloud machine's) and a global IPv6 one.
const LOCAL = ['127.0.0.1', '::1', '203.0.114.7', '2001:4860:1::7']

const policies: NetworkPolicy[] = []
afterEach(() => {
  for (const policy of policies.splice(0)) policy.close()
})

type Made = NetworkPolicy & { readonly looked: string[] }

/** A policy with the stand-in DNS; `looked` is every name it was asked to look up, in order. */
function make(options: Partial<PolicyOptions> = {}, dns: Record<string, string[]> = DNS): Made {
  const looked: string[] = []
  const policy = new NetworkPolicy({
    mode: 'per-site',
    resolve: async (host) => {
      looked.push(host)
      const found = dns[host]
      if (found === undefined) throw new Error('ENOTFOUND')
      return found
    },
    localAddresses: () => LOCAL,
    // A subagent's session is "child", started by "parent".
    sessionInfo: async (sessionId) => ({ root: sessionId === 'child' ? 'parent' : sessionId, folder: '/home/you/app' }),
    server: { port: 8080 },
    serverAddresses: () => ['192.168.1.5'],
    noClientMs: 300,
    answerWaitMs: 5000,
    ...options,
  })
  policies.push(policy)
  return Object.assign(policy, { looked })
}

const signal = (): AbortSignal => new AbortController().signal

/** Wait for the policy to have a question, as a client would: a long poll. */
async function nextQuestion(policy: NetworkPolicy): Promise<NetworkQuestion> {
  let version: number | undefined
  for (;;) {
    const found = await policy.waitQuestions(version, 2000)
    if (found.questions.length > 0) return found.questions[0] as NetworkQuestion
    version = found.version
  }
}

/** Answer every question as `decide` says, until the test ends; the questions, in order. */
function person(policy: NetworkPolicy, decide: (question: NetworkQuestion) => boolean): NetworkQuestion[] {
  const asked: NetworkQuestion[] = []
  void (async () => {
    let version: number | undefined
    while (policies.includes(policy)) {
      const found = await policy.waitQuestions(version, 200)
      version = found.version
      for (const question of found.questions) {
        asked.push(question)
        policy.answer(question.id, decide(question))
      }
    }
  })()
  return asked
}

describe('NetworkPolicy: Ask per site', () => {
  it('asks by name first, looking nothing up until the person allows it, then keeps the answer for the session', async () => {
    const policy = make()
    const first = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    const question = await nextQuestion(policy)
    expect(question).toMatchObject({ sessionId: 's1', askingSessionId: 's1', folder: '/home/you/app', host: 'registry.example', port: 443, label: 'registry.example', lan: false, addresses: [], lookedUp: false })
    expect(policy.looked).toEqual([])
    // A second connection to the same site joins the same question.
    const second = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(policy.questions()).toHaveLength(1)
    expect(policy.answer(question.id, true)).toBe('allowed')
    expect(await first).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    expect(await second).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    // Answered: no question again, for that site; a lookup for each connection, shared by those at the same moment.
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    expect(policy.questions()).toEqual([])
    expect(policy.looked).toEqual(['registry.example', 'registry.example'])
    expect(policy.answers('s1')).toMatchObject([{ label: 'registry.example', allowed: true, internet: true, lan: false, denied: false }])
    // Another port is another site.
    void policy.check('s1', { host: 'registry.example', port: 80 }, signal())
    expect((await nextQuestion(policy)).label).toBe('registry.example:80')
  })

  it('never looks up a name nobody answered for, nor one denied, however often it is tried (no channel out through DNS)', async () => {
    const policy = make({ noClientMs: 100 })
    // Nobody to ask: refused, and nothing looked up.
    expect(await policy.check('s1', { host: 'c2VjcmV0LXRva2VuLWFiYzEyMw.exfil.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'nobody' })
    // Denied: refused at once, every time, without a lookup.
    const asked = person(policy, () => false)
    for (let attempt = 0; attempt < 3; attempt += 1) expect(await policy.check('s1', { host: 'secret-chunk.attacker.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(asked).toHaveLength(1)
    expect(policy.looked).toEqual([])
  })

  it('refuses a site denied, and keeps refusing it without asking', async () => {
    const policy = make()
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(policy.answer((await nextQuestion(policy)).id, false)).toBe('denied')
    expect(await asked).toMatchObject({ ok: false, status: 403, code: 'denied', reason: 'The person did not allow registry.example for this session.' })
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(policy.questions()).toEqual([])
    expect(policy.answers('s1')).toMatchObject([{ allowed: false, denied: true }])
  })

  it('refuses a connection this once, keeping nothing, for a no given with remember false when no window follows', async () => {
    const policy = make()
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    let found: NetworkQuestion[] = []
    while (found.length === 0) {
      found = (await policy.waitQuestions(undefined, 0, undefined, { counts: false })).questions
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(policy.answer(found[0]?.id ?? '', false, { remember: false })).toBe('denied')
    expect(await asked).toMatchObject({ ok: false, code: 'denied', reason: expect.stringMatching(/asked again next time/) })
    expect(policy.answers('s1')).toEqual([])
  })

  it('leaves a no for this once to a window that follows the questions, and a client that cannot answer does not count as one there', async () => {
    const policy = make({ noClientMs: 200 })
    // Only a client that does not count (fieldbook run with no terminal): nobody is there to ask.
    const quiet = (async () => {
      for (let round = 0; round < 10; round += 1) await policy.waitQuestions(undefined, 0, undefined, { counts: false })
    })()
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'nobody' })
    await quiet
    // A window follows: the no for this once is left to it, and the question still waits.
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    const question = await nextQuestion(policy)
    expect(policy.answer(question.id, false, { remember: false })).toBe('waiting')
    expect(policy.questions()).toHaveLength(1)
    policy.answer(question.id, true)
    expect(await asked).toMatchObject({ ok: true })
  })

  it("never lets one session use another's answers, and lets a subagent use its parent's", async () => {
    const policy = make()
    const parent = policy.check('parent', { host: 'registry.example', port: 443 }, signal())
    policy.answer((await nextQuestion(policy)).id, true)
    await parent
    expect(await policy.check('child', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: true })
    void policy.check('other', { host: 'registry.example', port: 443 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ sessionId: 'other' })
  })

  it("asks a subagent's question for its parent, naming the subagent that asked", async () => {
    const policy = make()
    void policy.check('child', { host: 'registry.example', port: 443 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ sessionId: 'parent', askingSessionId: 'child' })
  })

  it('never reaches this computer, link-local and metadata addresses written as addresses, with no question', async () => {
    const policy = make()
    for (const host of ['localhost', 'app.localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1', '169.254.169.254', '0.0.0.0', 'fe80::1']) {
      expect(await policy.check('s1', { host, port: 443 }, signal()), host).toMatchObject({ ok: false, status: 403, code: 'never' })
    }
    expect(policy.questions()).toEqual([])
    expect(policy.looked).toEqual([])
  })

  it("never reaches this computer's own addresses that are not loopback (a cloud machine's, a global IPv6 one), in any form", async () => {
    const policy = make({ mode: 'every-site' })
    for (const host of ['203.0.114.7', '::ffff:203.0.114.7', '::ffff:cb00:7207', '64:ff9b::cb00:7207', '2001:4860:1::7', '2001:4860:1:0::7']) {
      expect(await policy.check('s1', { host, port: 9999 }, signal()), host).toMatchObject({ ok: false, code: 'never', reason: expect.stringMatching(/this computer/) })
    }
    // By a name that leads there: refused, saying nothing of where it led.
    expect(await policy.check('s1', { host: 'own.example', port: 9999 }, signal())).toEqual({ ok: false, status: 403, code: 'not-reached', reason: "Fieldbook's proxy did not connect to own.example:9999." })
  })

  it("reads this computer's addresses at each check", async () => {
    const local = [...LOCAL]
    const policy = make({ mode: 'every-site', localAddresses: () => local })
    expect(await policy.check('s1', { host: '93.184.216.34', port: 443 }, signal())).toMatchObject({ ok: true })
    local.push('93.184.216.34')
    expect(await policy.check('s1', { host: '93.184.216.34', port: 443 }, signal())).toMatchObject({ ok: false, code: 'never' })
  })

  it('refuses names that lead only where commands never go, after the person allowed them, saying nothing of where', async () => {
    const policy = make()
    person(policy, () => true)
    for (const host of ['loop.example', 'metadata.example', 'nowhere.example']) {
      expect(await policy.check('s1', { host, port: 443 }, signal()), host).toEqual({ ok: false, status: 403, code: 'not-reached', reason: `Fieldbook's proxy did not connect to ${host}.` })
    }
  })

  it('connects only to the addresses on the internet of a name that also has one of this computer', async () => {
    const policy = make({ mode: 'every-site' })
    expect(await policy.check('s1', { host: 'mixed.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.36'] })
  })

  it('refuses an address on the local network written as an address, and for a name allowed that leads there asks again, with the addresses', async () => {
    const policy = make()
    expect(await policy.check('s1', { host: '192.168.1.20', port: 443 }, signal())).toMatchObject({ ok: false, code: 'lan-address' })
    const asked = person(policy, () => true)
    expect(await policy.check('s1', { host: 'nas.home', port: 5000 }, signal())).toEqual({ ok: true, addresses: ['192.168.1.20'] })
    expect(asked.map((question) => [question.label, question.lan, question.lookedUp, question.addresses])).toEqual([
      ['nas.home:5000', false, false, []],
      ['nas.home:5000', true, true, ['192.168.1.20']],
    ])
  })

  it('never reaches the Outcrop server on another port than its own, and asks for its own like any host on the network', async () => {
    const policy = make()
    const asked = person(policy, () => true)
    expect(await policy.check('s1', { host: '192.168.1.5', port: 22 }, signal())).toMatchObject({ ok: false, code: 'never', reason: expect.stringMatching(/Outcrop server/) })
    expect(await policy.check('s1', { host: 'outcrop.home', port: 22 }, signal())).toMatchObject({ ok: false, code: 'not-reached' })
    expect(await policy.check('s2', { host: 'outcrop.home', port: 8080 }, signal())).toEqual({ ok: true, addresses: ['192.168.1.5'] })
    expect(asked.filter((question) => question.sessionId === 's2').map((question) => question.lan)).toEqual([false, true])
  })

  it("compares the Outcrop server's addresses in every form, and refuses other ports while none is known", async () => {
    let server: readonly string[] | undefined = ['2606:4700::9', '93.184.216.9']
    const policy = make({ mode: 'every-site', serverAddresses: () => server })
    expect(await policy.check('s1', { host: '2606:4700:0:0::9', port: 22 }, signal())).toMatchObject({ ok: false, code: 'never' })
    expect(await policy.check('s1', { host: '::ffff:93.184.216.9', port: 22 }, signal())).toMatchObject({ ok: false, code: 'never' })
    server = undefined
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, status: 503, code: 'server-unknown' })
    expect(await policy.check('s1', { host: 'registry.example', port: 8080 }, signal())).toMatchObject({ ok: true })
    expect(policy.looked).toEqual(['registry.example'])
  })

  it('refuses a site allowed on the internet once its name leads to this computer, and asks before the local network (DNS rebinding)', async () => {
    const dns = { ...DNS }
    const policy = make({}, dns)
    const asked = person(policy, (question) => !question.lan)
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: true })
    dns['registry.example'] = ['127.0.0.1']
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'not-reached' })
    dns['registry.example'] = ['169.254.169.254', '10.0.0.1']
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(asked.map((question) => [question.lan, question.addresses])).toEqual([
      [false, []],
      [true, ['10.0.0.1']],
    ])
  })

  it('reaches a host allowed on the local network only at the addresses shown, and asks again when its name leads to the internet', async () => {
    const dns = { ...DNS, 'printer.attacker.example': ['192.168.1.50'] }
    const policy = make({}, dns)
    const asked = person(policy, (question) => question.lan || !question.lookedUp)
    expect(await policy.check('s1', { host: 'printer.attacker.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['192.168.1.50'] })
    expect(policy.answers('s1')).toMatchObject([{ internet: false, lan: true, addresses: ['192.168.1.50'] }])
    // Its owner points it at the internet: asked about (and here not allowed), never connected silently.
    dns['printer.attacker.example'] = ['8.8.8.8']
    expect(await policy.check('s1', { host: 'printer.attacker.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(asked.map((question) => [question.lan, question.lookedUp, question.addresses])).toEqual([
      [false, false, []],
      [true, true, ['192.168.1.50']],
      [false, true, ['8.8.8.8']],
    ])
    // The question about the local network, after an Allow by name, says the person allowed it for the internet.
    expect(asked[1]?.allowedAsInternet).toBe(true)
    expect(asked[0]?.allowedAsInternet).toBe(false)
  })

  it('reaches a host allowed on the local network at the internet too with Every site, and only at the addresses shown on the network', async () => {
    const dns = { ...DNS, 'printer.attacker.example': ['192.168.1.50'] }
    const policy = make({ mode: 'every-site' }, dns)
    const asked = person(policy, (question) => question.addresses.includes('192.168.1.50'))
    expect(await policy.check('s1', { host: 'printer.attacker.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['192.168.1.50'] })
    dns['printer.attacker.example'] = ['8.8.8.8', '192.168.1.50']
    expect(await policy.check('s1', { host: 'printer.attacker.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['8.8.8.8', '192.168.1.50'] })
    dns['printer.attacker.example'] = ['192.168.1.1']
    expect(await policy.check('s1', { host: 'printer.attacker.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(asked).toHaveLength(2)
  })

  it('caps the lookups under way, per session and in all, until the resolver answers; one with no slot waits for one, and is refused (503) only after a while', async () => {
    let release: () => void = () => undefined
    const stalled = new Promise<void>((resolve) => (release = resolve))
    const policy = make({
      mode: 'every-site',
      lookupWaitMs: 300,
      resolve: async (host) => {
        if (host.startsWith('slow')) await stalled
        return ['93.184.216.34']
      },
    })
    const slow = Array.from({ length: LOOKUPS_PER_SESSION }, (_, index) => policy.check('stalled', { host: `slow${index}.example`, port: 443 }, signal()))
    let started = Date.now()
    // A third name for the stalled session waits for a slot, and is refused when none comes in time.
    expect(await policy.check('stalled', { host: 'slow-more.example', port: 443 }, signal())).toMatchObject({ ok: false, status: 503, code: 'busy' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    // Another session goes on at once.
    started = Date.now()
    expect(await policy.check('other', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: true })
    expect(Date.now() - started).toBeLessThan(250)
    const more = Array.from({ length: LOOKUPS_IN_ALL - LOOKUPS_PER_SESSION }, (_, index) => policy.check(`s${index}`, { host: `slow-other${index}.example`, port: 443 }, signal()))
    // All slots are taken: a lookup waits, and gets one as soon as a lookup is done.
    const waiting = policy.check('third', { host: 'registry.example', port: 443 }, signal())
    await new Promise((resolve) => setTimeout(resolve, 100))
    release()
    expect(await waiting).toMatchObject({ ok: true })
    // The others settle too: through, or given up (saying nothing of the name) when they waited longer than a
    // connection waits for a lookup.
    for (const verdict of await Promise.all([...slow, ...more])) expect(verdict.ok || verdict.code === 'not-reached').toBe(true)
  })

  it('holds a slot until the resolver itself answers, though the connection stopped waiting: the caps bound the threads', async () => {
    let release: () => void = () => undefined
    const stalled = new Promise<void>((resolve) => (release = resolve))
    let running = 0
    let most = 0
    const policy = make({
      mode: 'every-site',
      lookupWaitMs: 100,
      resolve: async (host) => {
        running += 1
        most = Math.max(most, running)
        try {
          if (host.startsWith('hang')) await stalled
          return ['93.184.216.34']
        } finally {
          running -= 1
        }
      },
    })
    // Connections that give up and come back, again and again, as a hostile command's would.
    for (let round = 0; round < 5; round += 1) {
      await Promise.all(Array.from({ length: 4 }, (_, index) => policy.check(`h${index % 2}`, { host: `hang${round}-${index}.example`, port: 443 }, signal())))
    }
    expect(most).toBeLessThanOrEqual(LOOKUPS_IN_ALL)
    release()
  })

  it('shares one lookup between the connections that want the same name at once: twelve at once all go through (npm opens as many)', async () => {
    for (const [mode, delay] of [['every-site', 20], ['every-site', 2], ['per-site', 20]] as const) {
      let lookups = 0
      const policy = make({
        mode,
        resolve: async () => {
          lookups += 1
          await new Promise((resolve) => setTimeout(resolve, delay))
          return ['93.184.216.34']
        },
      })
      if (mode === 'per-site') person(policy, () => true)
      const verdicts = await Promise.all(Array.from({ length: 12 }, () => policy.check('s1', { host: 'registry.example', port: 443 }, signal())))
      expect(verdicts.every((verdict) => verdict.ok), `${mode} ${delay}`).toBe(true)
      expect(lookups, `${mode} ${delay}`).toBeLessThanOrEqual(2)
    }
  })

  it('refuses, and keeps nothing, when nobody is there to ask', async () => {
    const policy = make({ noClientMs: 200 })
    const verdict = await policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(verdict).toMatchObject({ ok: false, status: 403, code: 'nobody', reason: expect.stringMatching(/Nobody was there to ask/) })
    expect(policy.answers('s1')).toEqual([])
  })

  it('refuses, and keeps nothing, when a client is there and nobody answers in time', async () => {
    const policy = make({ noClientMs: 100, answerWaitMs: 400 })
    await policy.waitQuestions(undefined, 0)
    const verdict: Verdict = await policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(verdict).toMatchObject({ ok: false, status: 504, code: 'unanswered' })
    expect(policy.answers('s1')).toEqual([])
  })

  it('leaves the question waiting when the connection that asked goes', async () => {
    const policy = make()
    const gone = new AbortController()
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, gone.signal)
    await nextQuestion(policy)
    gone.abort()
    expect(await asked).toMatchObject({ ok: false, code: 'gone' })
    expect(policy.questions()).toHaveLength(1)
  })

  it('refuses a session more sites than it may have waiting at once', async () => {
    const policy = make()
    for (let index = 0; index < MAX_WAITING_PER_SESSION; index += 1) void policy.check('s1', { host: `site${index}.example`, port: 443 }, signal())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await policy.check('s1', { host: `site${MAX_WAITING_PER_SESSION}.example`, port: 443 }, signal())).toMatchObject({ ok: false, status: 503, code: 'busy' })
  })

  it('refuses a new site past the sites a session may keep, saying so in words of its own', async () => {
    const policy = make()
    person(policy, () => false)
    for (let index = 0; index < MAX_ANSWERS_PER_SESSION; index += 1) await policy.check('s1', { host: `site${index}.example`, port: 443 }, signal())
    expect(policy.answers('s1')).toHaveLength(MAX_ANSWERS_PER_SESSION)
    expect(await policy.check('s1', { host: 'one-more.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'too-many-sites', reason: expect.stringMatching(/asked about 256 sites/) })
  }, 30_000)

  it('forgets a session deleted: its answers go, its questions are refused', async () => {
    const policy = make()
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    await nextQuestion(policy)
    policy.forget('s1')
    expect(await asked).toMatchObject({ ok: false, code: 'gone' })
    expect(policy.questions()).toEqual([])
  })

  it('answers a long poll at once when the questions changed since its version, and when the wait is over otherwise', async () => {
    const policy = make()
    const first = await policy.waitQuestions(undefined, 0)
    const started = Date.now()
    const waiting = policy.waitQuestions(first.version, 3000)
    void policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    const changed = await waiting
    expect(Date.now() - started).toBeLessThan(2000)
    expect(changed.version).toBeGreaterThan(first.version)
    expect(changed.questions).toHaveLength(1)
    expect(policy.answer('no such question', true)).toBe('gone')
  })
})

describe('NetworkPolicy: forgetting an answer', () => {
  it('asks again about a site denied once its answer is forgotten, and lets it through only once the person allows it then', async () => {
    const policy = make()
    const first = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    policy.answer((await nextQuestion(policy)).id, false)
    expect(await first).toMatchObject({ ok: false, code: 'denied' })
    expect(policy.forgetSite('s1', { host: 'registry.example', port: 443 })).toBe(true)
    expect(policy.answers('s1')).toEqual([])
    // Forgetting allowed nothing: the next connection is asked about, by name, before any lookup.
    const again = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    const question = await nextQuestion(policy)
    expect(question).toMatchObject({ label: 'registry.example', lookedUp: false })
    expect(policy.looked).toEqual([])
    policy.answer(question.id, true)
    expect(await again).toEqual({ ok: true, addresses: ['93.184.216.34'] })
  })

  it('asks again about a site allowed once its answer is forgotten, and refuses it if the person then says no', async () => {
    const policy = make()
    const asked = person(policy, () => asked.length === 1)
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: true })
    expect(policy.forgetSite('s1', { host: 'registry.example', port: 443 })).toBe(true)
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(asked).toHaveLength(2)
  })

  it('starts a connection over from the question by name when the answer it waited on a lookup for is forgotten: one card for the site, not two', async () => {
    let release: (found: string[]) => void = () => undefined
    let slow = false
    const policy = make({ resolve: async () => (slow ? new Promise<string[]>((resolve) => (release = resolve)) : ['93.184.216.34']) })
    const site = { host: 'registry.example', port: 443 }
    const first = policy.check('s1', site, signal())
    policy.answer((await nextQuestion(policy)).id, true)
    expect(await first).toMatchObject({ ok: true })
    slow = true
    const during = policy.check('s1', site, signal())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(policy.forgetSite('s1', site)).toBe(true)
    const after = policy.check('s1', site, signal())
    await new Promise((resolve) => setTimeout(resolve, 20))
    slow = false
    release(['93.184.216.34'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The lookup's answer is not acted on: both connections wait on the one question by name.
    expect(policy.questions()).toMatchObject([{ label: 'registry.example', lookedUp: false, addresses: [] }])
    policy.answer(policy.questions()[0]?.id ?? '', false)
    expect(await during).toMatchObject({ ok: false, code: 'denied' })
    expect(await after).toMatchObject({ ok: false, code: 'denied' })
    expect(policy.questions()).toEqual([])
  })

  it("ends the questions waiting about a site when its answer is forgotten, and wakes the clients following them", async () => {
    // Allowed on the internet; its name now leads to the local network: a card that says it was allowed so.
    let lan = false
    const policy = make({ resolve: async () => (lan ? ['192.168.1.20'] : ['93.184.216.34']) })
    const site = { host: 'registry.example', port: 443 }
    const first = policy.check('s1', site, signal())
    policy.answer((await nextQuestion(policy)).id, true)
    await first
    lan = true
    const waiting = policy.check('s1', site, signal())
    expect(await nextQuestion(policy)).toMatchObject({ lan: true, allowedAsInternet: true })
    const { version } = await policy.waitQuestions(undefined, 0)
    const woken = policy.waitQuestions(version, 5000)
    policy.forgetSite('s1', site)
    expect((await woken).version).toBeGreaterThan(version)
    // Not that card again: the connection starts over, by name.
    expect(await nextQuestion(policy)).toMatchObject({ lan: false, lookedUp: false, allowedAsInternet: false })
    expect(policy.questions()).toHaveLength(1)
    policy.answer(policy.questions()[0]?.id ?? '', false)
    expect(await waiting).toMatchObject({ ok: false, code: 'denied' })
  })

  it("forgets one session's answer for one site only, a subagent's answers being its session's, and says when there was none", async () => {
    const policy = make()
    person(policy, () => true)
    for (const [session, host] of [['parent', 'registry.example'], ['parent', 'two.example'], ['other', 'registry.example']] as const) {
      expect(await policy.check(session, { host, port: 443 }, signal())).toMatchObject({ ok: true })
    }
    // Not the subagent's own: its answers are kept as its session's.
    expect(policy.forgetSite('child', { host: 'registry.example', port: 443 })).toBe(false)
    expect(policy.forgetSite('parent', { host: 'registry.example', port: 80 })).toBe(false)
    expect(policy.forgetSite('nobody', { host: 'registry.example', port: 443 })).toBe(false)
    expect(policy.forgetSite('parent', { host: 'registry.example', port: 443 })).toBe(true)
    expect(policy.forgetSite('parent', { host: 'registry.example', port: 443 })).toBe(false)
    expect(policy.answers('parent').map((answer) => answer.label)).toEqual(['two.example'])
    expect(policy.answers('other').map((answer) => answer.label)).toEqual(['registry.example'])
  })
})

describe('NetworkPolicy: Every site', () => {
  it('lets a site on the internet through without a question once its refusal is forgotten, and asks again about one on the local network', async () => {
    let lan = true
    const policy = make({ mode: 'every-site', resolve: async () => (lan ? ['192.168.1.20'] : ['93.184.216.34']) })
    const site = { host: 'nas.example', port: 443 }
    const first = policy.check('s1', site, signal())
    policy.answer((await nextQuestion(policy)).id, false)
    expect(await first).toMatchObject({ ok: false, code: 'denied' })
    policy.forgetSite('s1', site)
    const again = policy.check('s1', site, signal())
    expect(await nextQuestion(policy)).toMatchObject({ lan: true, addresses: ['192.168.1.20'] })
    policy.answer(policy.questions()[0]?.id ?? '', false)
    await again
    policy.forgetSite('s1', site)
    lan = false
    expect(await policy.check('s1', site, signal())).toEqual({ ok: true, addresses: ['93.184.216.34'] })
  })

  it('lets every site on the internet through without asking, and still asks for a host on the local network', async () => {
    const policy = make({ mode: 'every-site' })
    expect(await policy.check('s1', { host: 'two.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.35', '2606:4700::1'] })
    expect(await policy.check('s1', { host: '93.184.216.34', port: 8443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    void policy.check('s1', { host: 'nas.home', port: 443 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ lan: true, lookedUp: true, addresses: ['192.168.1.20'], allowedAsInternet: false })
    expect(await policy.check('s1', { host: 'metadata.example', port: 80 }, signal())).toMatchObject({ ok: false, code: 'not-reached' })
  })
})
