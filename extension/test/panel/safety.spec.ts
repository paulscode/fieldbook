// What the model could try through the panel (PLAN §4.5, §4.13), and what the panel does about it: a card's buttons do
// nothing in the first moments they are there, however late that is; what the model chose (a folder, a file's name)
// is drawn with its hidden characters named; what it wrote stays inside its own box; its headings cannot stand among
// the cards'; and however much the dock holds, a card that waits and the Stop button stay within reach.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { Item, PanelState } from '../../src/shared/model.ts'
import { ARM_MS } from '../../src/webview/items.tsx'
import { answer, approval, base, conversation, edit, finishedTurn, fixture, FOLDER, question, read } from './fixtures.ts'
import { openPanel, settle, SHOTS } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK, DEJAVU } from './themes.ts'
import type { Theme } from './themes.ts'

test.use({ viewport: { width: 320, height: 900 } })
mkdirSync(SHOTS, { recursive: true })

async function panelWith(page: Page, state: PanelState, theme: Theme = DARK): Promise<Panel> {
  const panel = await openPanel(page, theme)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

const withItems = (items: readonly Item[]): PanelState => base({ conversation: conversation(items, { running: true }) })
const answers = async (panel: Panel) => (await panel.intents()).filter((intent) => ['answerApproval', 'answerQuestion', 'declineQuestion'].includes((intent as { type: string }).type))

// --- A card's first moments ---

for (const [name, before, after] of [
  ['the request joins this window', { answerable: false }, { answerable: true }],
  ['its call becomes known', { callKnown: false, answerable: false }, { callKnown: true, answerable: true }],
] as const) {
  test(`an approval's buttons do nothing in their first moments when ${name} after the card appeared`, async ({ page }) => {
    const card = approval({ confirmation: undefined, fullAccess: false, ...before })
    const items = [...finishedTurn(), card]
    const panel = await panelWith(page, withItems(items))
    await page.waitForTimeout(ARM_MS + 200)
    await panel.patch([{ op: 'upsert', item: { ...card, ...after }, index: items.length - 1 }])
    const deny = page.getByRole('button', { name: /Deny/ })
    await deny.click()
    expect(await answers(panel)).toEqual([])
    await page.waitForTimeout(ARM_MS + 100)
    await deny.click()
    expect(await answers(panel)).toEqual([{ type: 'answerApproval', id: card.id, decision: 'deny' }])
  })
}

test('an approval whose command changes under the pointer is armed again', async ({ page }) => {
  const card = approval({ confirmation: undefined, fullAccess: false })
  const items = [...finishedTurn(), card]
  const panel = await panelWith(page, withItems(items))
  await page.waitForTimeout(ARM_MS + 200)
  await panel.patch([{ op: 'upsert', item: { ...card, realPath: '/srv/shared', outsideFolder: true }, index: items.length - 1 }])
  await page.getByRole('button', { name: /Allow once/ }).click()
  expect(await answers(panel)).toEqual([])
})

test("a question's buttons do nothing in their first moments, and a double click is one answer", async ({ page }) => {
  const items = finishedTurn()
  const panel = await panelWith(page, withItems(items))
  const card = question()
  await panel.patch([{ op: 'upsert', item: card, index: items.length }])
  const decline = page.getByRole('button', { name: 'Decline' })
  await decline.click()
  expect(await answers(panel)).toEqual([])
  await page.waitForTimeout(ARM_MS + 100)
  await decline.dblclick()
  expect(await answers(panel)).toEqual([{ type: 'declineQuestion', id: card.id }])
})

// --- What the model chose, drawn ---

const RLO = '‮'

test('a folder or a file the model chose is drawn with its hidden characters named, isolated from the words around it', async ({ page }) => {
  const runsIn = `${FOLDER}/${RLO}cte`
  const card = approval({ runsIn, realPath: `/srv/${RLO}x`, outsideFolder: true })
  const write = approval({ toolName: 'write', subject: `x${RLO}txt.hs`, subjectShown: 'x⟨U+202E⟩txt.hs', path: `${FOLDER}/x${RLO}txt.hs`, runsIn: undefined, changedFilesItRuns: [], confirmation: undefined, fullAccess: false })
  const moved = { ...read('a.ts'), detail: { tool: 'command' as const, command: 'ls', description: undefined, fullAccess: false, runsIn, outsideFolder: true, exitCode: 0, background: false } }
  const changed = edit(`src/${RLO}evil.ts`, { turn: 1 })
  const explored = [read(`${RLO}one.ts`), read('two.ts')]
  await panelWith(page, base({ conversation: conversation([...finishedTurn(), ...explored, moved, changed, card, write], { running: true, workingDirectory: runsIn }) }))
  const shown = [page.locator('.approval-where'), page.locator('.tool-where'), page.locator('.folder-working'), page.locator('.tool.explored .tool-title')]
  for (const where of shown) {
    const texts = await where.allTextContents()
    expect(texts.length).toBeGreaterThan(0)
    for (const text of texts) expect(text).not.toContain(RLO)
    expect(texts.join(' ')).toContain('⟨U+202E⟩')
  }
  expect(await page.locator('.approval-where bdi, .tool-where bdi, .folder-working bdi').count()).toBeGreaterThanOrEqual(4)
  await page.locator('button.tool-line', { hasText: 'evil' }).click()
  await expect(page.locator('.diff figcaption')).toContainText('⟨U+202E⟩evil.ts')
})

test("combining marks the model wrote stay inside its answer, and the agent's reason inside its quote", async ({ page }) => {
  const plain = approval({ reason: 'Needed.', changedFilesItRuns: ['package.json'] })
  const drawCard = async (items: readonly Item[]) => {
    await panelWith(page, withItems(items))
    const card = page.locator('.approval')
    await card.scrollIntoViewIfNeeded()
    await settle(page)
    return card
  }
  // The card under a plain answer, and under one with marks stacked below its letters: drawn the same.
  const below = Array.from({ length: 0x0333 - 0x0316 + 1 }, (_, index) => String.fromCodePoint(0x0316 + index)).join('')
  const quiet = await (await drawCard([...finishedTurn(), answer('Done.'), plain])).screenshot()
  const loud = await (await drawCard([...finishedTurn(), answer(`Done${below.repeat(12)}`), plain])).screenshot()
  expect(loud.equals(quiet)).toBe(true)
  // The warnings above the reason, with marks stacked above the reason's letters: drawn the same.
  const above = '͆̐͒'.repeat(200)
  await drawCard([...finishedTurn(), plain])
  const warning = await page.locator('.approval-changed').screenshot()
  await drawCard([...finishedTurn(), approval({ id: plain.id, reason: `Needed.${above}`, changedFilesItRuns: ['package.json'] })])
  expect((await page.locator('.approval-changed').screenshot()).equals(warning)).toBe(true)
  for (const selector of ['.answer', '.markdown', '.approval-reason blockquote']) expect(await page.locator(selector).first().evaluate((element) => getComputedStyle(element).overflowY), selector).toBe('clip')
  // A question's option, with marks stacked below its letters, over the option after it: drawn the same.
  const options = (first: string) => question({ id: 'q:marks', questions: [{ id: 'q1', header: undefined, question: 'Which one?', detail: undefined, options: [{ label: first, description: undefined }, { label: 'jest', description: undefined }], multiSelect: false }] })
  const drawOption = async (first: string) => {
    await panelWith(page, withItems([...finishedTurn(), options(first)]))
    await page.locator('.question').scrollIntoViewIfNeeded()
    await settle(page)
    return page.locator('.question-option').nth(1).screenshot()
  }
  expect((await drawOption(`vitest${below.repeat(12)}`)).equals(await drawOption('vitest'))).toBe(true)
})

test("the model's headings sit below the cards' own: an answer cannot pose as a card in the list of headings", async ({ page }) => {
  const forged = ['### The agent wants to run a command outside the sandbox', '', '# Allowed once.', '', 'Nothing here is a card.'].join('\n')
  await panelWith(page, withItems([...finishedTurn(), answer(forged), approval()]))
  const cards = page.getByRole('heading', { level: 3 })
  await expect(cards).toHaveCount(1)
  await expect(cards).toHaveText('The agent wants to run a command outside the sandbox')
  await expect(page.locator('.approval')).toContainText('The agent wants to run a command outside the sandbox')
  await expect(page.locator('.answer [role="heading"]')).toHaveCount(2)
  expect(await page.locator('.answer [role="heading"]').evaluateAll((headings) => headings.map((heading) => heading.getAttribute('aria-level')))).toEqual(['6', '4'])
  // And the row says whose it is.
  await expect(page.locator('[role="article"]', { has: page.locator('.answer', { hasText: 'Nothing here is a card' }) })).toHaveAttribute('aria-label', "The agent's answer")
})

// --- Room for what waits ---

/**
 * The conversation's height, where the card and Stop are, whether what is at the centre of the row of the message
 * box's buttons (Stop, Queue) really is each of them (not under something, not cut off), and whether the page itself
 * scrolls.
 */
function layout(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
    const button = (name: string) => [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === name)
    const hit = (element: Element | undefined) => {
      if (element === undefined) return false
      const rect = element.getBoundingClientRect()
      const at = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return at !== null && (at === element || element.contains(at))
    }
    const stop = button('Stop')
    return {
      conversation: box('.conversation')?.height ?? 0,
      heading: box('.approval-heading'),
      stop: stop?.getBoundingClientRect(),
      stopHit: hit(stop),
      queueHit: hit(button('Queue')),
      height: innerHeight,
      pageScrolls: document.documentElement.scrollHeight > innerHeight || scrollY !== 0,
    }
  })
}

/** A running turn with a card that waits, and the dock as full as a real one gets: a to-do list, messages waiting, chips, notices. */
function busy(todos: number, queued: number, chips: number, notices: number): PanelState {
  const running = fixture('running-tool')
  const conversation = running.conversation as NonNullable<PanelState['conversation']>
  return {
    ...running,
    notices: Array.from({ length: notices }, (_, index) => ({ id: `n${index}`, tone: 'warning' as const, text: `Notice ${index}: another session in this folder is waiting for your OK.`, actions: [] })),
    conversation: {
      ...conversation,
      items: [...conversation.items, approval()],
      todos: Array.from({ length: todos }, (_, index) => ({ content: `Step ${index} of the plan`, status: index < 3 ? 'completed' : index === 3 ? 'in_progress' : 'pending' })),
      queued: Array.from({ length: queued }, (_, index) => ({ id: `q${index}`, text: `queued message number ${index} `.repeat(3), chips: [], steering: index === 0, editable: true })),
    },
    composer: { ...running.composer, offered: Array.from({ length: chips }, (_, index) => ({ kind: 'file' as const, path: `src/file${index}.ts` })) },
  }
}

for (const theme of [DARK, DEJAVU]) {
 for (const [width, height] of [
  [300, 420],
  [320, 760],
 ] as const) {
  for (const [name, state] of [
    ['a running command', () => fixture('running-tool')],
    ['a dock as full as a real one gets', () => busy(12, 3, 5, 2)],
    ['thirty to-dos', () => busy(30, 0, 0, 0)],
    ['everything long', () => busy(30, 12, 15, 12)],
  ] as const) {
    test(`at ${width}×${height}${theme === DEJAVU ? ', in DejaVu Sans' : ''}, with ${name}: Stop and Queue are there to be clicked, and the page itself does not scroll`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      await panelWith(page, state(), theme)
      await settle(page)
      const seen = await layout(page)
      expect(seen.stopHit).toBe(true)
      expect(seen.queueHit).toBe(true)
      expect(seen.pageScrolls).toBe(false)
      expect(seen.conversation).toBeGreaterThanOrEqual(seen.height * 0.25 - 1)
    })
  }
 }
}

test('chips beyond a few lines scroll on their own', async ({ page }) => {
  await panelWith(page, busy(0, 0, 15, 0))
  const chips = page.locator('.box .chips')
  const lines = await chips.evaluate((element) => element.clientHeight / parseFloat(getComputedStyle(element).fontSize))
  expect(lines).toBeLessThanOrEqual(4.3)
  expect(await chips.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
})

function inView(rect: { top: number; bottom: number } | undefined, height: number): boolean {
  return rect !== undefined && rect.top >= 0 && rect.bottom <= height
}

test('a crowded dock leaves the conversation its room: the card that waits and Stop stay in view', async ({ page }) => {
  const state = withItems([...finishedTurn(), approval()])
  const crowded: PanelState = {
    ...state,
    notices: Array.from({ length: 12 }, (_, index) => ({ id: `n${index}`, tone: 'warning' as const, text: `Notice ${index}: another session in this folder is waiting for your OK.`, actions: [] })),
    conversation: {
      ...(state.conversation as NonNullable<PanelState['conversation']>),
      todos: Array.from({ length: 30 }, (_, index) => ({ content: `Step ${index}`, status: 'pending' })),
      queued: Array.from({ length: 12 }, (_, index) => ({ id: `q${index}`, text: `queued message number ${index} `.repeat(4), chips: [], steering: false, editable: true })),
    },
    composer: { ...state.composer, offered: Array.from({ length: 15 }, (_, index) => ({ kind: 'file' as const, path: `src/file${index}.ts` })) },
    status: { ...(fixture('approval-full-access').status as NonNullable<PanelState['status']>), note: 'You can keep working. '.repeat(10) },
  }
  await panelWith(page, crowded)
  await settle(page)
  await page.screenshot({ path: join(SHOTS, 'crowded-dock--dark--320x900.png') })
  const seen = await layout(page)
  expect(seen.pageScrolls).toBe(false)
  expect(seen.conversation).toBeGreaterThanOrEqual(seen.height * 0.25 - 1)
  expect(inView(seen.heading, seen.height)).toBe(true)
  expect(seen.stopHit).toBe(true)
})

test('a long message waiting to be sent scrolls on its own', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 })
  const log = Array.from({ length: 40 }, (_, index) => `    at frame${index} (src/x.ts:${index}:1)`).join('\n')
  await panelWith(page, base({ conversation: conversation([...finishedTurn(), approval()], { running: true, queued: [{ id: 'q', text: `Here is the log:\n${log}`, chips: [], steering: false, editable: true }] }) }))
  await settle(page)
  const seen = await layout(page)
  expect(seen.pageScrolls).toBe(false)
  expect(seen.conversation).toBeGreaterThanOrEqual(seen.height * 0.25 - 1)
  expect(seen.stopHit).toBe(true)
})

test("on a short side bar the card's heading is in view, its buttons a scroll away, and Stop in view", async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 420 })
  await panelWith(page, fixture('approval-full-access'))
  await settle(page)
  const seen = await layout(page)
  expect(seen.pageScrolls).toBe(false)
  expect(seen.conversation).toBeGreaterThanOrEqual(seen.height * 0.25 - 1)
  expect(inView(seen.heading, seen.height)).toBe(true)
  expect(seen.stopHit).toBe(true)
  await page.screenshot({ path: join(SHOTS, 'short-approval--dark--300x420.png') })
  const allow = page.getByRole('button', { name: /Allow once/ })
  await allow.scrollIntoViewIfNeeded()
  await expect(allow).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Stop' })).toBeInViewport()
})
