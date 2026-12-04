import { afterEach, describe, expect, it } from 'vitest'
import { MAX_WAITING_PER_SESSION, NetworkPolicy } from '../../src/proxy/policy.ts'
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
}

const policies: NetworkPolicy[] = []
afterEach(() => {
  for (const policy of policies.splice(0)) policy.close()
})

function make(options: Partial<PolicyOptions> = {}, dns: Record<string, string[]> = DNS): NetworkPolicy {
  const policy = new NetworkPolicy({
    mode: 'per-site',
    resolve: async (host) => {
      const found = dns[host]
      if (found === undefined) throw new Error('ENOTFOUND')
      return found
    },
    // A subagent's session is "child", started by "parent".
    sessionInfo: async (sessionId) => ({ root: sessionId === 'child' ? 'parent' : sessionId, folder: '/home/you/app' }),
    server: { host: 'outcrop.home', port: 8080 },
    noClientMs: 300,
    answerWaitMs: 5000,
    ...options,
  })
  policies.push(policy)
  return policy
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

describe('NetworkPolicy: Ask per site', () => {
  it('asks the first time a session reaches a site, waits for the answer, and keeps it for the session', async () => {
    const policy = make()
    const first = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    const question = await nextQuestion(policy)
    expect(question).toMatchObject({ sessionId: 's1', askingSessionId: 's1', folder: '/home/you/app', host: 'registry.example', port: 443, label: 'registry.example', lan: false, addresses: ['93.184.216.34'] })
    // A second connection to the same site joins the same question.
    const second = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(policy.questions()).toHaveLength(1)
    expect(policy.answer(question.id, true)).toBe('allowed')
    expect(await first).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    expect(await second).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    // Answered: no question again, for that site.
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    expect(policy.questions()).toEqual([])
    expect(policy.answers('s1')).toMatchObject([{ label: 'registry.example', allowed: true, lan: false }])
    // Another port is another site.
    void policy.check('s1', { host: 'registry.example', port: 80 }, signal())
    expect((await nextQuestion(policy)).label).toBe('registry.example:80')
  })

  it('refuses a site denied, and keeps refusing it without asking', async () => {
    const policy = make()
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(policy.answer((await nextQuestion(policy)).id, false)).toBe('denied')
    expect(await asked).toMatchObject({ ok: false, status: 403, code: 'denied', reason: 'The person did not allow registry.example for this session.' })
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'denied' })
    expect(policy.questions()).toEqual([])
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

  it('asks a subagent\'s question for its parent, naming the subagent that asked', async () => {
    const policy = make()
    void policy.check('child', { host: 'registry.example', port: 443 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ sessionId: 'parent', askingSessionId: 'child' })
  })

  it('never reaches this computer, link-local and metadata addresses, whatever is asked', async () => {
    const policy = make()
    for (const host of ['localhost', 'app.localhost', 'loop.example', 'metadata.example', '127.0.0.1', '::1', '169.254.169.254', '0.0.0.0', 'fe80::1']) {
      const verdict = await policy.check('s1', { host, port: 443 }, signal())
      expect(verdict, host).toMatchObject({ ok: false, status: 403, code: 'never' })
    }
    expect(policy.questions()).toEqual([])
  })

  it('connects only to the addresses on the internet of a name that also has one of this computer', async () => {
    const policy = make({ mode: 'every-site' })
    expect(await policy.check('s1', { host: 'mixed.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.36'] })
  })

  it('refuses an address on the local network written as an address, and asks for one by name, saying so', async () => {
    const policy = make()
    expect(await policy.check('s1', { host: '192.168.1.20', port: 443 }, signal())).toMatchObject({ ok: false, code: 'lan-address' })
    const asked = policy.check('s1', { host: 'nas.home', port: 5000 }, signal())
    const question = await nextQuestion(policy)
    expect(question).toMatchObject({ lan: true, addresses: ['192.168.1.20'], label: 'nas.home:5000' })
    policy.answer(question.id, true)
    expect(await asked).toEqual({ ok: true, addresses: ['192.168.1.20'] })
  })

  it('never reaches the Outcrop server on another port than its own, and asks for its own like any host on the network', async () => {
    const policy = make()
    expect(await policy.check('s1', { host: 'outcrop.home', port: 22 }, signal())).toMatchObject({ ok: false, code: 'never', reason: expect.stringMatching(/Outcrop server/) })
    void policy.check('s2', { host: 'outcrop.home', port: 8080 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ label: 'outcrop.home:8080', lan: true })
  })

  it('refuses a site allowed on the internet once its name leads to the local network or this computer (DNS rebinding)', async () => {
    const dns = { ...DNS }
    const policy = make({}, dns)
    const asked = policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    policy.answer((await nextQuestion(policy)).id, true)
    await asked
    dns['registry.example'] = ['192.168.1.1']
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'rebound' })
    dns['registry.example'] = ['127.0.0.1']
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'never' })
    dns['registry.example'] = ['169.254.169.254', '10.0.0.1']
    expect(await policy.check('s1', { host: 'registry.example', port: 443 }, signal())).toMatchObject({ ok: false, code: 'rebound' })
    expect(policy.questions()).toEqual([])
  })

  it('asks again when a host allowed on the local network moves to an address the person was not shown', async () => {
    const dns = { ...DNS }
    const policy = make({}, dns)
    const asked = policy.check('s1', { host: 'nas.home', port: 443 }, signal())
    policy.answer((await nextQuestion(policy)).id, true)
    await asked
    dns['nas.home'] = ['192.168.1.1']
    void policy.check('s1', { host: 'nas.home', port: 443 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ lan: true, addresses: ['192.168.1.1'] })
  })

  it('refuses, and keeps nothing, when nobody is there to ask', async () => {
    const policy = make({ noClientMs: 200 })
    const verdict = await policy.check('s1', { host: 'registry.example', port: 443 }, signal())
    expect(verdict).toMatchObject({ ok: false, status: 403, code: 'nobody', reason: expect.stringMatching(/Nobody was there to ask/) })
    expect(policy.answers('s1')).toEqual([])
  })

  it('refuses, and keeps nothing, when a client is there and nobody answers in time', async () => {
    const policy = make({ noClientMs: 100, answerWaitMs: 400 })
    const polling = policy.waitQuestions(undefined, 0).then(() => policy.waitQuestions(-1, 0))
    await polling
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
    const dns = Object.fromEntries(Array.from({ length: MAX_WAITING_PER_SESSION + 1 }, (_, index) => [`site${index}.example`, [`93.184.216.${index + 1}`]]))
    const policy = make({}, dns)
    for (let index = 0; index < MAX_WAITING_PER_SESSION; index += 1) void policy.check('s1', { host: `site${index}.example`, port: 443 }, signal())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await policy.check('s1', { host: `site${MAX_WAITING_PER_SESSION}.example`, port: 443 }, signal())).toMatchObject({ ok: false, status: 503, code: 'busy' })
  })

  it('says when a name has no address', async () => {
    expect(await make().check('s1', { host: 'nowhere.example', port: 443 }, signal())).toMatchObject({ ok: false, status: 502, code: 'not-found' })
  })

  it('forgets a session that ended: its answers go, its questions are refused', async () => {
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

describe('NetworkPolicy: Every site', () => {
  it('lets every site on the internet through without asking, and still asks for a host on the local network', async () => {
    const policy = make({ mode: 'every-site' })
    expect(await policy.check('s1', { host: 'two.example', port: 443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.35', '2606:4700::1'] })
    expect(await policy.check('s1', { host: '93.184.216.34', port: 8443 }, signal())).toEqual({ ok: true, addresses: ['93.184.216.34'] })
    void policy.check('s1', { host: 'nas.home', port: 443 }, signal())
    expect(await nextQuestion(policy)).toMatchObject({ lan: true })
    expect(await policy.check('s1', { host: 'metadata.example', port: 80 }, signal())).toMatchObject({ ok: false, code: 'never' })
  })
})
