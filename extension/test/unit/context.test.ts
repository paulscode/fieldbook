// Giving context (PLAN §4.7): what each chip costs, what goes in the message and what is named, pictures, the problems
// VS Code reports, the uncommitted changes, the editor's menus and the quick fix; what is never sent.
import { constants } from 'node:fs'
import { link, mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { noFollowMethod, parseStatus } from '@fieldbook/shared'
import type { NoFollowMethod } from '@fieldbook/shared'
import { parsePanelMessage } from '../../src/shared/bridge.ts'
import { chipKey } from '../../src/shared/model.ts'
import type { ContextChip } from '../../src/shared/model.ts'
import { changesText, CHANGES_HEADER, MAX_CHANGES } from '../../src/host/context/changes.ts'
import { inlineCost, INLINE_BYTES, readTime, roundTokens, tokensOf } from '../../src/host/context/estimate.ts'
import { openedInside, readForMessage } from '../../src/host/context/files.ts'
import { imageType, MAX_IMAGE_BYTES, pictureName, takePicture } from '../../src/host/context/images.ts'
import { linesAround, MAX_LINE, problemsText, problemText } from '../../src/host/context/problems.ts'
import type { Problem } from '../../src/host/context/problems.ts'
import { isSecretName, mayOfferByItself } from '../../src/host/context/secrets.ts'
import { promptParts, readPrompt } from '../../src/host/sessions/prompt.ts'
import { messageCost } from '../../src/webview/view.ts'
import { harness, until } from './host-harness.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

let root = ''
let folder = ''
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-context-'))
  folder = join(root, 'project')
  await mkdir(join(folder, 'src'), { recursive: true })
  await writeFile(join(folder, 'src', 'small.ts'), 'export const a = 1\n')
  await writeFile(join(folder, 'src', 'large.ts'), 'x'.repeat(INLINE_BYTES + 10))
  await writeFile(join(folder, 'logo.png'), PNG)
  await writeFile(join(folder, '.env'), 'API_KEY=TESTTEST\n')
  await writeFile(join(root, 'outside.txt'), 'secret outside\n')
  await symlink(join(root, 'outside.txt'), join(folder, 'link.txt'))
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('what a chip costs', () => {
  it('counts tokens as an estimate, rounded, with the time the server takes to read them', () => {
    expect(tokensOf('a'.repeat(35))).toBe(10)
    expect(roundTokens(1874)).toBe('1,900')
    expect(roundTokens(12_345)).toBe('12,000')
    expect(readTime(1900, 196)).toBe('10 s')
    expect(readTime(12_000, 196)).toBe('1 min')
    expect(readTime(100, undefined)).toBeUndefined()
    expect(inlineCost(1874, 196)).toBe('about 1,900 tokens · 10 s to read')
    expect(inlineCost(1874, undefined)).toBe('about 1,900 tokens')
  })

  it('says what the whole message adds when it is a lot, counting only what goes in it', () => {
    const cost = (tokens: number, inline: boolean) => ({ key: String(tokens), tokens, inline, text: '', detail: '' })
    expect(messageCost([cost(1900, true), cost(900, true)], 196)).toBeUndefined()
    expect(messageCost([cost(9800, true), cost(2400, true), cost(40_000, false)], 196)).toBe('This message adds about 12K tokens (about 1 min to read).')
  })
})

describe('a file, for the message', () => {
  it('puts a small text file in, names a large one, and a picture', async () => {
    expect(await readForMessage(folder, 'src/small.ts')).toEqual({ kind: 'text', text: 'export const a = 1\n', bytes: 19 })
    expect(await readForMessage(folder, 'src/large.ts')).toMatchObject({ kind: 'large' })
    expect(await readForMessage(folder, 'logo.png')).toMatchObject({ kind: 'binary' })
    expect(await readForMessage(folder, 'src')).toEqual({ kind: 'other', why: 'it is a folder' })
  })

  it('never reads a file outside the folder, through a link or a path', async () => {
    expect(await readForMessage(folder, 'link.txt')).toMatchObject({ kind: 'refused' })
    expect(await readForMessage(folder, '../outside.txt')).toMatchObject({ kind: 'refused' })
    expect(await readForMessage(folder, '.')).toMatchObject({ kind: 'refused' })
  })
})

describe('a file, for the message, on systems without /proc', () => {
  // macOS's method with O_NOFOLLOW_ANY given as 0 (Linux has no such flag), and Windows's real-path checks, run here.
  const methods: [string, NoFollowMethod][] = [
    ['realpath', { kind: 'realpath' }],
    ['nofollow-any', { kind: 'nofollow-any', flag: 0 }],
  ]

  it('is read the Linux way on Linux, and otherwise by O_NOFOLLOW_ANY where Node has it, or by real paths', () => {
    expect(noFollowMethod({ platform: 'linux', constants: {} })).toEqual({ kind: 'proc' })
    expect(noFollowMethod({ platform: 'darwin', constants: { O_NOFOLLOW_ANY: 0x20000000 } })).toEqual({ kind: 'nofollow-any', flag: 0x20000000 })
    expect(noFollowMethod({ platform: 'darwin', constants: {} })).toEqual({ kind: 'realpath' })
    expect(noFollowMethod({ platform: 'win32', constants: { O_NOFOLLOW_ANY: 0x20000000 } })).toEqual({ kind: 'realpath' })
    expect(noFollowMethod()).toEqual({ kind: 'proc' })
  })

  it.each(methods)('with %s, puts the same in, and never reads a file outside the folder', async (_name, method) => {
    expect(await readForMessage(folder, 'src/small.ts', INLINE_BYTES, method)).toEqual({ kind: 'text', text: 'export const a = 1\n', bytes: 19 })
    expect(await readForMessage(folder, 'src/large.ts', INLINE_BYTES, method)).toMatchObject({ kind: 'large' })
    expect(await readForMessage(folder, 'logo.png', INLINE_BYTES, method)).toMatchObject({ kind: 'binary' })
    expect(await readForMessage(folder, 'src', INLINE_BYTES, method)).toEqual({ kind: 'other', why: 'it is a folder' })
    expect(await readForMessage(folder, 'link.txt', INLINE_BYTES, method)).toMatchObject({ kind: 'refused' })
    expect(await readForMessage(folder, '../outside.txt', INLINE_BYTES, method)).toMatchObject({ kind: 'refused' })
  })

  it('with real paths, takes a file opened as inside only when it is the very file at its real path, and that path is still real', async () => {
    const outside = await open(join(root, 'outside.txt'), 'r')
    const inside = await open(join(folder, 'src', 'small.ts'), 'r')
    try {
      const method: NoFollowMethod = { kind: 'realpath' }
      expect(await openedInside(inside, join(folder, 'src', 'small.ts'), folder, method)).toBe(true)
      // Another file than the one at the path: opened through a link swapped in, and the path put back since.
      expect(await openedInside(outside, join(folder, 'src', 'small.ts'), folder, method)).toBe(false)
      // The same file, but the path is not its real path any more (a link on the way now).
      expect(await openedInside(outside, join(folder, 'link.txt'), folder, method)).toBe(false)
      expect(await openedInside(inside, join(folder, 'src', 'gone.ts'), folder, method)).toBe(false)
      // A real path spelt in another case is the same place on macOS and Windows, not on Linux.
      const upper = join(folder, 'SRC', 'small.ts')
      expect(await openedInside(inside, upper, folder, method, 'linux')).toBe(false)
    } finally {
      await outside.close()
      await inside.close()
    }
  })

  it('gives O_NOFOLLOW_ANY to the open', async () => {
    // O_DIRECTORY in its place, which a file cannot be opened with: the open fails, so the flag reached it.
    expect(await readForMessage(folder, 'src/small.ts', INLINE_BYTES, { kind: 'nofollow-any', flag: constants.O_DIRECTORY })).toEqual({ kind: 'other', why: 'it cannot be read here' })
  })
})

describe('secrets', () => {
  it.each([
    '.env', '.env.local', 'prod.env', 'id_ed25519', 'server.pem', '.npmrc', 'credentials.json', 'secrets.yaml', 'service-account-prod.json',
    '.env-local', '.env_production', 'env.local', '.env~', '.env ', 'secrets/prod.yaml', 'client_secret_123.apps.googleusercontent.com.json',
    'prod.tfvars', 'terraform.tfstate', '.secrets', 'app-secrets.json', '.my.cnf', 'key.ppk', 'AuthKey_X.p8', '.kube/config', '.docker/config.json', 'htpasswd', '.ssh/known_hosts',
    'auth.json', '.vault-token', 'firebase-adminsdk-x1y2.json', 'prod.env.bak', 'app.env.orig',
  ])('takes %s for a file that may hold secrets', (name) => {
    expect(isSecretName(`config/${name}`)).toBe(true)
  })

  it.each(['.env.example', '.env.sample', 'environment.ts', 'src/env.ts', 'README.md', 'keys.ts', 'token.ts', 'docs/secrets-management.md'])('takes %s for an ordinary file', (name) => {
    expect(isSecretName(name)).toBe(false)
  })
})

describe('the editor\'s file, offered by itself', () => {
  it('not when its real path is a secret\'s (a link named innocently), nor when it has other names', async () => {
    const at = join(root, 'offer')
    await mkdir(at, { recursive: true })
    await writeFile(join(at, '.env'), 'API_KEY=TESTTEST\n')
    await symlink(join(at, '.env'), join(at, 'notes.txt'))
    await writeFile(join(at, 'plain.ts'), 'x\n')
    await writeFile(join(at, 'shared.ts'), 'y\n')
    await link(join(at, 'shared.ts'), join(at, 'other-name.ts'))
    expect(await mayOfferByItself(at, 'notes.txt')).toBe(false)
    expect(await mayOfferByItself(at, 'shared.ts')).toBe(false)
    expect(await mayOfferByItself(at, '.env')).toBe(false)
    expect(await mayOfferByItself(at, 'plain.ts')).toBe(true)
  })
})

describe('pictures', () => {
  it('knows the four kinds the model reads by their first bytes, whatever they are called', () => {
    expect(imageType(PNG)).toBe('image/png')
    expect(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(imageType(Buffer.from('GIF89a....'))).toBe('image/gif')
    expect(imageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp')
    expect(imageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined()
  })

  it('takes a picture under its limit, by its own kind, and names it plainly', () => {
    expect(takePicture('shot.jpg', PNG)).toMatchObject({ name: 'shot.jpg', mediaType: 'image/png', data: PNG.toString('base64'), bytes: PNG.length })
    expect(takePicture('a.png', new Uint8Array(MAX_IMAGE_BYTES + 1).fill(0x89))).toMatchObject({ refused: expect.stringContaining('up to 8.0 MB') })
    expect(takePicture('page.html', Buffer.from('<html>'))).toMatchObject({ refused: expect.stringContaining('not a PNG, JPEG, WebP or GIF') })
    expect(pictureName('C:\\Users\\you\\shot\u202Egnp.png', 'image/png')).toBe('shot⟨U+202E⟩gnp.png')
    expect(pictureName('', 'image/jpeg')).toBe('pasted.jpg')
  })
})

const problem = (extra: Partial<Problem> = {}): Problem => ({ path: '/home/you/project/src/retry.ts', line: 40, column: 3, severity: 'error', message: "Type 'string' is not assignable to type 'number'.", source: 'ts', code: '2322', ...extra })

describe('@problems and the quick fix', () => {
  it('sends the problems of the folder only, errors first, as Fieldbook writes them', () => {
    const found = problemsText(
      [problem({ severity: 'warning', line: 2, message: 'Unused.' }), problem(), problem({ path: '/home/you/other/x.ts' }), problem({ path: '/home/you/project-two/y.ts' })],
      '/home/you/project',
      undefined,
    )
    expect(found).toEqual({
      count: 2,
      text: ['Problems VS Code reports in this folder:', "- src/retry.ts:40:3 error 2322 (ts): Type 'string' is not assignable to type 'number'.", '- src/retry.ts:2:3 warning 2322 (ts): Unused.'].join('\n'),
    })
    expect(problemsText([problem({ path: '/home/you/project/src/other.ts' })], '/home/you/project', 'src/retry.ts')).toBeUndefined()
  })

  it('sends one problem and the lines around it, numbered, and nothing else of the file', () => {
    expect(linesAround(40, 100)).toEqual({ start: 37, end: 43 })
    expect(linesAround(2, 3)).toEqual({ start: 1, end: 3 })
    const text = problemText(problem(), 'src/retry.ts', 39, ['  let n = 0', "  n = 'x'", '  return n'], 'typescript')
    expect(text).toBe(
      ['A problem VS Code reports in src/retry.ts at line 40, with the lines around it:', "- src/retry.ts:40:3 error 2322 (ts): Type 'string' is not assignable to type 'number'.", '```typescript', '  39    let n = 0', "  40    n = 'x'", '  41    return n', '```'].join('\n'),
    )
  })

  it('cuts a long line around a problem, and fences what holds backticks with more of them', () => {
    const text = problemText(problem(), 'src/min.js', 40, ['x'.repeat(5000), 'a ```` b'], 'javascript')
    expect(text.split('\n').every((line) => line.length <= MAX_LINE + 10)).toBe(true)
    expect(text).toContain('`````javascript')
  })

  it('reads its chips back from the message as Fieldbook wrote them', () => {
    const parts = promptParts('Fix it.', [
      { kind: 'text', text: problemText(problem(), 'src/retry.ts', 40, ['x'], undefined) },
      { kind: 'text', text: 'Problems VS Code reports in src/retry.ts:\n- …' },
      { kind: 'text', text: `${CHANGES_HEADER}\n\`\`\`diff\n\`\`\`` },
      { kind: 'file', path: 'src/small.ts', text: 'export const a = 1\n', language: 'ts' },
      { kind: 'image', name: 'shot.png', mediaType: 'image/png', data: 'AAAA' },
    ])
    expect(parts[4]).toEqual({ type: 'text', text: '@src/small.ts\n```ts\nexport const a = 1\n\n```' })
    expect(parts[5]).toEqual({ type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'shot.png' })
    const read = readPrompt(parts.map((part) => (part.type === 'image' ? { type: 'image', attachment: { name: part.name } } : part)))
    expect(read).toEqual({
      text: 'Fix it.',
      chips: [
        { kind: 'problems', path: 'src/retry.ts', line: 40 },
        { kind: 'problems', path: 'src/retry.ts' },
        { kind: 'changes' },
        { kind: 'file', path: 'src/small.ts' },
        { kind: 'image', name: 'shot.png' },
      ],
    })
  })
})

describe('@changes', () => {
  const diffs: Record<string, string> = {
    'app/src/a.ts': 'diff --git a/app/src/a.ts b/app/src/a.ts\n--- a/app/src/a.ts\n+++ b/app/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    'app/.env': 'diff --git a/app/.env b/app/.env\n+API_KEY=TESTTEST\n',
    'other/b.ts': 'diff --git a/other/b.ts b/other/b.ts\n+c\n',
  }
  const read: string[] = []
  const changes = (prefix: string, changed: string[], untracked: string[] = []) => ({ prefix, changed, untracked, diff: async (path: string) => (read.push(path), diffs[path] ?? '') })

  it('sends the changes inside the folder only, never reads a secret file, and names it', async () => {
    read.length = 0
    const made = await changesText(changes('app', ['app/src/a.ts', 'app/.env', 'other/b.ts'], ['app/new.ts', 'other/new.ts']))
    expect(read).toEqual(['app/src/a.ts'])
    expect(made?.files).toBe(1)
    expect(made?.text).toBe(
      [
        CHANGES_HEADER,
        "Paths are relative to the repository's root; this folder is app.",
        'Left out, as their names say they may hold secrets: .env. Attach one on its own to send it.',
        'New files git does not track (not shown): new.ts.',
        '```diff',
        diffs['app/src/a.ts']?.replace(/\n$/, ''),
        '```',
      ].join('\n'),
    )
    expect(made?.text).not.toContain('TESTTEST')
  })

  it('stops at its size limit, naming what it left out; and says when nothing changed', async () => {
    const big = { prefix: '', changed: ['a.ts', 'b.ts'], untracked: [], diff: async (path: string) => (path === 'a.ts' ? 'x'.repeat(MAX_CHANGES - 10) : 'y'.repeat(100)) }
    expect((await changesText(big))?.text).toContain(`Left out, past ${MAX_CHANGES.toLocaleString('en-US')} characters: b.ts.`)
    expect(await changesText(changes('app', ['other/b.ts']))).toBeUndefined()
  })
})

describe('the page asks to attach, and the host checks what it says', () => {
  it('reads attach intents and pictures, and refuses what is not base64 or too large', () => {
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'attach', what: 'changes' } })).toEqual({ type: 'intent', intent: { type: 'attach', what: 'changes' } })
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'attach', what: '/etc/passwd' } })).toBeUndefined()
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'attachPicture', name: 'a.png', data: 'iVBORw0KGgo=' } })).toBeDefined()
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'attachPicture', name: 'a.png', data: 'not base64!' } })).toBeUndefined()
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'attachPicture', name: 'a.png', data: 'A'.repeat(12 * 1024 * 1024) } })).toBeUndefined()
    // A chip the host made comes back by its id only; one without is not read.
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'send', text: 'x', how: 'queue', chips: [{ kind: 'changes' }] } })).toBeUndefined()
    expect(parsePanelMessage({ type: 'intent', intent: { type: 'send', text: 'x', how: 'queue', chips: [{ kind: 'problems', path: 'a.ts', line: 3, id: 'p' }] } })).toMatchObject({ intent: { chips: [{ kind: 'problems', path: 'a.ts', line: 3, id: 'p' }] } })
  })
})

describe('context, through the host', () => {
  const sent = (h: ReturnType<typeof harness>) => h.backend.prompts.at(-1)?.parts ?? []

  it('offers the open file with its cost, puts a small one in the message, and names a large one', async () => {
    const h = harness({ folder, status: parseStatus({ server: { version: '0.1.0', features: ['status'] }, speed: { reads_tok_s: 200 } }) })
    h.offered = [{ kind: 'file', path: 'src/small.ts' }]
    await h.host.start()
    await until(() => h.host.state.composer.costs.length === 1, 'the cost of the open file')
    expect(h.host.state.composer.costs).toEqual([{ key: 'file:src/small.ts', tokens: 6, inline: true, text: 'about 10 tokens · 1 s to read', detail: 'Small enough to put in the message: about 10 tokens · 1 s to read.' }])
    await h.host.send('Explain.', [{ kind: 'file', path: 'src/small.ts' }])
    expect(sent(h)).toEqual([{ type: 'text', text: 'Explain.' }, { type: 'text', text: '@src/small.ts\n```ts\nexport const a = 1\n\n```' }])
    h.offered = [{ kind: 'file', path: 'src/large.ts' }]
    h.host.environmentChanged()
    await h.host.send('And this.', [{ kind: 'file', path: 'src/large.ts' }])
    expect(sent(h)).toEqual([{ type: 'text', text: 'And this.' }, { type: 'text', text: '@src/large.ts' }])
    await h.host.dispose()
  })

  it('does not offer a secret file by itself, but sends it when the person attaches it', async () => {
    const h = harness({ folder })
    h.offered = [{ kind: 'file', path: '.env' }]
    await h.host.start()
    expect(h.host.state.composer.offered).toEqual([])
    await h.host.send('Read it.', [{ kind: 'file', path: '.env' }])
    expect(sent(h)).toEqual([{ type: 'text', text: 'Read it.' }])
    await h.host.attachFile(join(folder, '.env'))
    expect(h.host.state.composer.offered).toEqual([{ kind: 'file', path: '.env' }])
    await h.host.send('Read it.', [{ kind: 'file', path: '.env' }])
    expect(sent(h)).toEqual([{ type: 'text', text: 'Read it.' }, { type: 'text', text: '@.env\n```env\nAPI_KEY=TESTTEST\n\n```' }])
    // What was attached went with that message.
    expect(h.host.state.composer.offered).toEqual([])
    await h.host.dispose()
  })

  it('looks at the editor\'s file again when the message goes: one swapped for a link to .env since it was offered is left out', async () => {
    const at = join(root, 'swap')
    await mkdir(at, { recursive: true })
    await writeFile(join(at, '.env'), 'API_KEY=TESTTEST\n')
    await writeFile(join(at, 'notes.txt'), 'innocent\n')
    const h = harness({ folder: at })
    await h.host.start()
    h.offered = [{ kind: 'file', path: 'notes.txt' }]
    h.host.environmentChanged()
    await until(() => h.host.state.composer.offered.length === 1, 'offered')
    // Swapped while the person types (the offer's own look is kept a while).
    await rm(join(at, 'notes.txt'))
    await symlink('.env', join(at, 'notes.txt'))
    await h.host.send('look', [{ kind: 'file', path: 'notes.txt' }])
    expect(h.backend.prompts.at(-1)?.parts).toEqual([{ type: 'text', text: 'look' }])
    expect(JSON.stringify(h.backend.prompts)).not.toContain('TESTTEST')
    expect(h.host.state.notices.at(-1)?.text).toContain('Fieldbook left out notes.txt: it may hold secrets now')
    await h.host.dispose()
  })

  it('attaches no file outside the folder, through a link or from another folder of the workspace', async () => {
    const h = harness({ folder })
    await h.host.start()
    await h.host.attachFile(join(folder, 'link.txt'))
    await h.host.attachFile(join(root, 'outside.txt'))
    await h.host.attachSelection(join(root, 'outside.txt'), { start: 1, end: 1 })
    expect(h.host.state.composer.offered).toEqual([])
    expect(h.host.state.notices.at(-1)?.text).toBe(`Fieldbook attaches only lines of files inside this folder: ${join(root, 'outside.txt')} is not.`)
    await h.host.dispose()
  })

  it('attaches the problems, the changes, and a picture, sends its own copies, and takes them back when asked', async () => {
    const h = harness({ folder })
    h.offered = [{ kind: 'file', path: 'src/small.ts' }]
    h.problems = [problem({ path: join(folder, 'src/small.ts') }), problem({ path: join(root, 'outside.txt') })]
    h.changes = { prefix: '', changed: ['src/small.ts'], untracked: [], diff: async () => 'diff --git a/src/small.ts b/src/small.ts\n+x\n' }
    h.picture = { name: 'shot.png', bytes: PNG }
    await h.host.start()
    await h.host.handle({ type: 'attach', what: 'problems-file' })
    await h.host.handle({ type: 'attach', what: 'changes' })
    await h.host.handle({ type: 'attach', what: 'picture' })
    await h.host.handle({ type: 'attachPicture', name: 'pasted.png', data: PNG.toString('base64') })
    await h.host.handle({ type: 'attachPicture', name: 'evil.svg', data: Buffer.from('<svg/>').toString('base64') })
    expect(h.host.state.notices.at(-1)?.text).toBe('That is not a PNG, JPEG, WebP or GIF picture, which are what the model reads.')
    const offered = h.host.state.composer.offered
    expect(offered.map((chip) => chip.kind)).toEqual(['file', 'problems', 'changes', 'image', 'image'])
    expect(h.host.state.composer.costs.find((cost) => cost.key === chipKey(offered[3] as ContextChip))?.text).toBe('a picture, 1 KB')
    // Taken back: the second picture.
    await h.host.handle({ type: 'unattach', key: chipKey(offered[4] as ContextChip) })
    expect(h.host.state.composer.offered).toHaveLength(4)
    // A page that makes up a chip's id, or changes what a chip says, gets nothing of it sent.
    const forged: ContextChip[] = [{ kind: 'changes', id: 'made-up' }, { ...(offered[1] as Extract<ContextChip, { kind: 'problems' }>), path: '../../.ssh' }]
    await h.host.send('Look.', [...h.host.state.composer.offered, ...forged])
    const parts = sent(h)
    expect(parts.map((part) => (part.type === 'text' ? part.text.split('\n', 1)[0] : part.type))).toEqual(['Look.', '@src/small.ts', 'Problems VS Code reports in src/small.ts:', CHANGES_HEADER, 'image'])
    expect(JSON.stringify(parts)).not.toContain('outside.txt')
    expect(h.host.state.notices.some((notice) => notice.text === 'Fieldbook left out an attachment it did not offer.')).toBe(true)
    await h.host.dispose()
  })

  it('says why nothing was attached: no problems, no repository, nothing changed, a model that reads no pictures', async () => {
    const h = harness({ folder })
    await h.host.start()
    await h.host.handle({ type: 'attach', what: 'problems-folder' })
    expect(h.host.state.notices.at(-1)?.text).toBe('VS Code reports no problems in this folder.')
    await h.host.handle({ type: 'attach', what: 'changes' })
    expect(h.host.state.notices.at(-1)?.text).toBe("VS Code's Git knows no repository for this folder, so its changes cannot be attached.")
    h.changes = { prefix: '', changed: [], untracked: [], diff: async () => '' }
    await h.host.handle({ type: 'attach', what: 'changes' })
    expect(h.host.state.notices.at(-1)?.text).toBe('Nothing in this folder has changed since the last commit.')
    expect(h.host.state.composer.offered).toEqual([])
    await h.host.dispose()
  })

  it('"Fix with Fieldbook" sends the problem and its lines, and puts its words in the message box', async () => {
    const h = harness({ folder })
    await h.host.start()
    await h.host.fixProblem(problem({ path: join(folder, 'src/small.ts'), line: 1 }), 1, ['export const a = 1'], 'typescript')
    expect(h.drafts).toEqual(['Fix the attached problem.'])
    const [chip] = h.host.state.composer.offered
    expect(chip).toMatchObject({ kind: 'problems', path: 'src/small.ts', line: 1 })
    await h.host.send('Fix the attached problem.', h.host.state.composer.offered)
    expect(sent(h)[1]).toEqual({ type: 'text', text: expect.stringMatching(/^A problem VS Code reports in src\/small.ts at line 1, with the lines around it:\n.*\n```typescript\n {3}1 {2}export const a = 1\n```$/) })
    // A problem in a file of another folder: refused, and said.
    await h.host.fixProblem(problem({ path: join(root, 'outside.txt') }), 1, ['secret'], undefined)
    expect(h.host.state.composer.offered).toEqual([])
    expect(h.host.state.notices.at(-1)?.text).toContain('that problem is in a file outside it')
    await h.host.dispose()
  })

  it('"Add Selection" attaches the lines as the editor has them, and they are what goes', async () => {
    const h = harness({ folder })
    h.selection = { text: 'export const a = 1', language: 'typescript' }
    await h.host.start()
    await h.host.attachSelection(join(folder, 'src/small.ts'), { start: 1, end: 1 })
    expect(h.host.state.composer.offered).toEqual([{ kind: 'selection', path: 'src/small.ts', lines: { start: 1, end: 1 } }])
    // The editor's selection has moved on since: what was attached is what goes.
    h.selection = { text: 'something else', language: 'typescript' }
    await h.host.send('Explain.', h.host.state.composer.offered)
    expect(sent(h)[1]).toEqual({ type: 'text', text: '@src/small.ts#L1\n```ts\nexport const a = 1\n```' })
    await h.host.dispose()
  })
})
