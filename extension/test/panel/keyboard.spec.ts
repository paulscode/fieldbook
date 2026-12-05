// The keyboard (PLAN §4.13, §4.5): everything reachable without a mouse, with a visible focus; the conversation
// navigable; cards open with Enter; no button has the focus when an approval card appears, and Enter in the message
// box never approves; an approval's keys work only inside its card, by the letter typed, once per press; Esc twice
// stops, wherever the focus is, but not from a field of its own; the message box's keys are what its buttons say.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { ARM_MS } from '../../src/webview/items.tsx'
import type { PanelState } from '../../src/shared/model.ts'
import { approval, base, conversation, finishedTurn, fixture, question } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 320, height: 900 } })

async function panelWith(page: Page, state: PanelState): Promise<Panel> {
  const panel = await openPanel(page, DARK)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

/** What has the focus: its tag, role and name. */
function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null
    if (element === null) return 'nothing'
    const name = element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 40) ?? ''
    return `${element.tagName.toLowerCase()}${element.getAttribute('role') === null ? '' : `[${element.getAttribute('role')}]`} ${name}`
  })
}

const running = (): PanelState => fixture('running-tool')

test('Tab reaches every control, in the order they are drawn, each with a visible focus ring', async ({ page }) => {
  await panelWith(page, { ...running(), notices: [{ id: 'n', tone: 'warning', text: 'Another session in this folder is waiting for your OK.', actions: [{ id: 'openSession', label: 'Open', target: 's2' }] }] })
  // Words in the box, so that Steer and Queue can be used; then from the top of the page.
  await page.locator('textarea').fill('Then the whole suite')
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  const visited: string[] = []
  const unringed: string[] = []
  for (let step = 0; step < 80; step += 1) {
    await page.keyboard.press('Tab')
    // Once round: the same element again.
    const again = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null
      if (element === null || element === document.body || element.dataset['visited'] === 'yes') return true
      element.dataset['visited'] = 'yes'
      return false
    })
    if (again) break
    const here = await focused(page)
    visited.push(here)
    const ring = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement
      const style = getComputedStyle(element)
      const box = element.closest('.box')
      return (style.outlineStyle !== 'none' && style.outlineWidth !== '0px') || (box !== null && getComputedStyle(box).outlineStyle !== 'none')
    })
    if (!ring) unringed.push(here)
  }
  // The title (which opens the sessions list), the notice's button, one row of the conversation, the status line's
  // button, what each waiting message offers, the box and the row under it.
  const order = [/^button Fix the flaky retry test/, /Open/, /article/, /Show output/, /Change: Then run/, /Steer now: Then run/, /Take back: Then run/, /Take back: Use vi/, /Message to Fieldbook/, /Mode/, /Attach a file/, /^button Stop$/, /^button Steer$/, /Queue/, /The server/, /Context/]
  const at = order.map((name) => visited.findIndex((entry) => name.test(entry)))
  expect(at.every((index) => index !== -1), visited.join('\n')).toBe(true)
  expect([...at].sort((a, b) => a - b)).toEqual(at)
  // Only one row of the conversation is in the Tab order.
  expect(visited.filter((entry) => entry.includes('[article]'))).toHaveLength(1)
  expect(unringed).toEqual([])
})

test('the conversation is navigable: Page Up and Page Down, Alt+Up and Alt+Down, Home and End move between its rows', async ({ page }) => {
  await panelWith(page, fixture('done'))
  const rows = page.locator('[role="feed"] > [role="article"]')
  const count = await rows.count()
  expect(count).toBeGreaterThan(5)
  await rows.last().focus()
  await page.keyboard.press('PageUp')
  await expect(rows.nth(count - 2)).toBeFocused()
  await page.keyboard.press('Alt+ArrowUp')
  await expect(rows.nth(count - 3)).toBeFocused()
  await page.keyboard.press('Home')
  await expect(rows.first()).toBeFocused()
  await page.keyboard.press('PageDown')
  await expect(rows.nth(1)).toBeFocused()
  await page.keyboard.press('End')
  await expect(rows.last()).toBeFocused()
  // The row last focused is the one Tab comes back to.
  await rows.nth(2).focus()
  await page.locator('textarea').focus()
  await page.keyboard.press('Shift+Tab')
  for (let step = 0; step < 20 && !(await rows.nth(2).evaluate((row) => row === document.activeElement)); step += 1) await page.keyboard.press('Shift+Tab')
  await expect(rows.nth(2)).toBeFocused()
  // Each row says what it is.
  expect(await rows.first().getAttribute('aria-label')).toMatch(/^You, \d\d:\d\d( [AP]M)?$/)
})

test('cards open with Enter, and say so', async ({ page }) => {
  await panelWith(page, fixture('done'))
  const failed = page.locator('.tool.failed button.tool-line')
  await failed.focus()
  await expect(failed).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('Enter')
  await expect(failed).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.tool.failed .tool-output')).toContainText('expected 3 calls, got 4')
  const explored = page.locator('.tool.explored button.tool-line')
  await explored.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.explored-body .tool')).toHaveCount(2)
  const thought = page.locator('details.thinking > summary').first()
  await thought.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('details.thinking').first()).toHaveAttribute('open', '')
})

test('an approval card that arrives takes no focus, and Enter in the message box sends the message, never an answer', async ({ page }) => {
  const panel = await panelWith(page, running())
  const box = page.locator('textarea')
  await box.focus()
  await box.fill('Use the real network for this one')
  const card = approval({ confirmation: undefined, fullAccess: false })
  const items = [...(running().conversation?.items ?? []), card]
  await panel.patch([{ op: 'upsert', item: card, index: items.length - 1 }])
  await expect(page.locator('.approval')).toBeVisible()
  await expect(box).toBeFocused()
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('TEXTAREA')
  // Well after the card is ready to be answered.
  await page.waitForTimeout(ARM_MS + 200)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Alt+A')
  const intents = await panel.intents()
  expect(intents.filter((intent) => (intent as { type: string }).type === 'answerApproval')).toEqual([])
  expect(intents).toContainEqual({ type: 'send', text: 'Use the real network for this one', chips: [], how: 'queue' })
})

test("an approval's keys are shown on its buttons and work with the focus in its card, once its buttons have been there a moment, and once per answer", async ({ page }) => {
  const card = approval({ confirmation: undefined, fullAccess: false })
  const panel = await panelWith(page, { ...running(), conversation: { ...(running().conversation as NonNullable<PanelState['conversation']>), items: [...finishedTurn(), card] } })
  const allow = page.getByRole('button', { name: /Allow once/ })
  await expect(allow).toContainText('Alt+A')
  await expect(allow).toHaveAttribute('aria-keyshortcuts', 'Alt+A')
  await expect(page.getByRole('button', { name: /Deny/ })).toContainText('Alt+D')
  // A click the moment it appears is not an answer.
  await allow.click()
  await page.waitForTimeout(ARM_MS + 100)
  expect((await panel.intents()).filter((intent) => (intent as { type: string }).type === 'answerApproval')).toEqual([])
  await page.locator('.approval-subject').focus()
  await page.keyboard.press('Alt+D')
  expect(await panel.intents()).toContainEqual({ type: 'answerApproval', id: card.id, decision: 'deny' })
  // One answer: a second key right after it sends nothing until the host has changed the card.
  await page.keyboard.press('Alt+A')
  expect((await panel.intents()).filter((intent) => (intent as { type: string }).type === 'answerApproval')).toEqual([{ type: 'answerApproval', id: card.id, decision: 'deny' }])
})

test('Alt+A and Alt+D go by the letter typed: Alt+Q on AZERTY (where A is) does nothing; macOS\'s å is still A', async ({ page }) => {
  const card = approval({ confirmation: undefined, fullAccess: false })
  const panel = await panelWith(page, { ...running(), conversation: { ...(running().conversation as NonNullable<PanelState['conversation']>), items: [...finishedTurn(), card] } })
  await page.waitForTimeout(ARM_MS + 100)
  const subject = page.locator('.approval-subject')
  await subject.focus()
  const key = (key: string, code: string) => subject.evaluate((element, init) => element.dispatchEvent(new KeyboardEvent('keydown', { ...init, altKey: true, bubbles: true, cancelable: true })), { key, code })
  // AZERTY's Q is where QWERTY's A is; Dvorak's E is where D is.
  await key('q', 'KeyA')
  await key('e', 'KeyD')
  expect(await panel.intents()).toEqual([])
  // macOS: Alt+A types å, Alt+D types ∂: the key's place is read.
  await key('∂', 'KeyD')
  expect(await panel.intents()).toEqual([{ type: 'answerApproval', id: card.id, decision: 'deny' }])
})

test('a double click, or Alt+A held down, sends one answer', async ({ page }) => {
  const card = approval({ confirmation: undefined, fullAccess: false })
  const panel = await panelWith(page, base({ conversation: conversation([...finishedTurn(), card], { running: true }) }))
  await page.waitForTimeout(ARM_MS + 100)
  await page.getByRole('button', { name: /Allow once/ }).dblclick()
  const answers = async () => (await panel.intents()).filter((intent) => (intent as { type: string }).type === 'answerApproval')
  expect(await answers()).toHaveLength(1)
  // Another card: the key held down repeats; only the first press counts.
  const other = approval({ confirmation: undefined, fullAccess: false })
  const second = await panelWith(page, base({ conversation: conversation([...finishedTurn(), other], { running: true }) }))
  await page.waitForTimeout(ARM_MS + 100)
  await page.locator('.approval-subject').focus()
  await page.keyboard.down('Alt')
  await page.keyboard.down('a')
  await page.keyboard.down('a')
  await page.keyboard.down('a')
  await page.keyboard.up('a')
  await page.keyboard.up('Alt')
  expect((await second.intents()).filter((intent) => (intent as { type: string }).type === 'answerApproval')).toEqual([{ type: 'answerApproval', id: other.id, decision: 'allow-once' }])
})

test('the card answered with the focus on its button keeps the focus, and Esc twice still stops the turn', async ({ page }) => {
  const card = approval({ confirmation: undefined, fullAccess: false })
  const items = [...finishedTurn(), card]
  const panel = await panelWith(page, base({ conversation: conversation(items, { running: true }) }))
  await page.waitForTimeout(ARM_MS + 100)
  await page.getByRole('button', { name: /Deny/ }).focus()
  await page.keyboard.press('Enter')
  await panel.patch([{ op: 'upsert', item: { ...card, state: 'denied', answerable: false }, index: items.length - 1 }])
  await expect(page.locator('.approval button')).toHaveCount(0)
  await expect(page.locator('.approval')).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  expect(await panel.intents()).toEqual([{ type: 'answerApproval', id: card.id, decision: 'deny' }, { type: 'stop' }])
})

test('an approval the host says cannot be answered here has no buttons, and its keys do nothing', async ({ page }) => {
  for (const card of [approval({ answerable: false }), approval({ callKnown: false, answerable: true }), approval({ state: 'allowed', answerable: true })]) {
    const panel = await panelWith(page, base({ conversation: conversation([...finishedTurn(), card], { running: true }) }))
    await expect(page.locator('.approval')).toBeVisible()
    await expect(page.locator('.approval button')).toHaveCount(0)
    await page.waitForTimeout(ARM_MS + 100)
    await page.locator('.approval-subject').focus()
    await page.keyboard.press('Alt+A')
    expect((await panel.intents()).filter((intent) => (intent as { type: string }).type === 'answerApproval')).toEqual([])
  }
})

test('Esc asks before it stops, and stops on the second press; a single Esc is forgotten', async ({ page }) => {
  const panel = await panelWith(page, running())
  await page.locator('textarea').focus()
  await page.keyboard.press('Escape')
  await expect(page.locator('.status')).toContainText('Press Esc again to stop the turn.')
  await expect(page.locator('[role="status"]')).toHaveText('Press Esc again to stop the turn.')
  expect(await panel.intents()).toEqual([])
  await page.keyboard.press('Escape')
  expect(await panel.intents()).toEqual([{ type: 'stop' }])
  await page.keyboard.press('Escape')
  await page.waitForTimeout(3300)
  await expect(page.locator('.status')).not.toContainText('Press Esc again')
  await page.keyboard.press('Escape')
  expect(await panel.intents()).toEqual([{ type: 'stop' }])
})

test('Esc works with the focus nowhere in particular; held down, it only asks', async ({ page }) => {
  const panel = await panelWith(page, running())
  await page.locator('textarea').focus()
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  // Held down: the key repeats, and only the first press counts.
  await page.keyboard.down('Escape')
  await page.keyboard.down('Escape')
  await page.keyboard.up('Escape')
  await expect(page.locator('.status')).toContainText('Press Esc again to stop the turn.')
  expect(await panel.intents()).toEqual([])
  await page.keyboard.press('Escape')
  expect(await panel.intents()).toEqual([{ type: 'stop' }])
})

test("Esc in a card's text field is the field's: it does not start stopping the turn", async ({ page }) => {
  const card = question()
  const panel = await panelWith(page, base({ conversation: conversation([...finishedTurn(), card], { running: true }), status: fixture('question').status }))
  await page.getByRole('textbox', { name: 'Another answer' }).focus()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.locator('.status')).not.toContainText('Press Esc again')
  expect(await panel.intents()).toEqual([])
})

test('Esc on the mode is the mode\'s, and so is Esc in the server\'s details: neither starts stopping the turn', async ({ page }) => {
  const panel = await panelWith(page, running())
  await page.getByRole('combobox', { name: 'Mode' }).focus()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.locator('.status')).not.toContainText('Press Esc again')
  expect(await panel.intents()).toEqual([])
})

test('Esc does nothing when no turn runs', async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  await page.locator('textarea').focus()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  expect(await panel.intents()).toEqual([])
  await expect(page.locator('.status')).not.toContainText('Press Esc')
})

test('Enter sends, Shift+Enter starts a line, Ctrl+Enter steers while a turn runs', async ({ page }) => {
  const panel = await panelWith(page, running())
  const box = page.locator('textarea')
  await box.focus()
  await page.keyboard.type('first line')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('second')
  await expect(box).toHaveValue('first line\nsecond')
  await page.keyboard.press('Control+Enter')
  await page.keyboard.type('queued')
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([
    { type: 'send', text: 'first line\nsecond', chips: [], how: 'steer' },
    { type: 'send', text: 'queued', chips: [], how: 'queue' },
  ])
  await expect(box).toHaveValue('')
})

test('with "send with Enter" off, Enter starts a line and Ctrl+Enter sends', async ({ page }) => {
  const panel = await panelWith(page, { ...fixture('done'), settings: { sendWithEnter: false, showThinking: 'folded' } })
  const box = page.locator('textarea')
  await box.focus()
  await page.keyboard.type('one')
  await page.keyboard.press('Enter')
  await page.keyboard.type('two')
  await page.keyboard.press('Control+Enter')
  expect(await panel.intents()).toEqual([{ type: 'send', text: 'one\ntwo', chips: [{ kind: 'selection', path: 'src/net/retry.ts', lines: { start: 40, end: 62 } }], how: 'queue' }])
})

test('with "send with Enter" off and a turn running, Ctrl+Enter queues as Queue says, and Ctrl+Shift+Enter steers as Steer says', async ({ page }) => {
  const panel = await panelWith(page, { ...running(), settings: { sendWithEnter: false, showThinking: 'folded' } })
  const queue = page.getByRole('button', { name: 'Queue' })
  const steer = page.getByRole('button', { name: 'Steer', exact: true })
  await expect(queue).toHaveAttribute('title', 'Send it when the turn ends (Ctrl+Enter)')
  await expect(queue).toHaveAttribute('aria-keyshortcuts', 'Control+Enter')
  await expect(steer).toHaveAttribute('title', 'Send it into the running turn, at its next step (Ctrl+Shift+Enter)')
  await expect(steer).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Enter')
  await expect(page.locator('textarea')).toHaveAttribute('aria-keyshortcuts', 'Control+Enter Control+Shift+Enter')
  await page.locator('textarea').focus()
  await page.keyboard.type('later please')
  await page.keyboard.press('Control+Enter')
  await page.keyboard.type('now please')
  await page.keyboard.press('Control+Shift+Enter')
  expect(await panel.intents()).toEqual([
    { type: 'send', text: 'later please', chips: [], how: 'queue' },
    { type: 'send', text: 'now please', chips: [], how: 'steer' },
  ])
})

test('with "send with Enter" on, the buttons say Enter queues and Ctrl+Enter steers', async ({ page }) => {
  await panelWith(page, running())
  await expect(page.getByRole('button', { name: 'Queue' })).toHaveAttribute('aria-keyshortcuts', 'Enter')
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toHaveAttribute('title', 'Send it into the running turn, at its next step (Ctrl+Enter)')
  await expect(page.locator('textarea')).toHaveAttribute('aria-keyshortcuts', 'Enter Control+Enter')
})

test('a chip is removed from the keyboard, and what is sent is what is shown', async ({ page }) => {
  const panel = await panelWith(page, fixture('mode-ask-before-edits'))
  await page.getByRole('button', { name: 'Do not send retry.ts' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.box .chip')).toHaveCount(1)
  await page.locator('textarea').focus()
  await page.keyboard.type('Why?')
  await page.keyboard.press('Enter')
  // The host is told to take back what it attached (the editor's own chip is only left out here).
  expect(await panel.intents()).toEqual([
    { type: 'unattach', key: 'file:src/net/retry.ts' },
    { type: 'send', text: 'Why?', chips: [{ kind: 'selection', path: 'tests/net.test.ts', lines: { start: 12, end: 12 } }], how: 'queue' },
  ])
})

test('@ at the start of a word opens the file picker; @ inside a word does not', async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  await page.locator('textarea').focus()
  await page.keyboard.type('mail me@home, and look at @')
  expect(await panel.intents()).toEqual([{ type: 'pickFile' }])
})

test('a new session: its mode and thinking are chosen from the keyboard before the first message', async ({ page }) => {
  const panel = await panelWith(page, fixture('empty'))
  await page.getByRole('combobox', { name: 'Mode' }).selectOption('askBeforeEdits')
  await page.getByRole('checkbox', { name: /Think before each step/ }).check()
  await page.getByRole('button', { name: 'Explain this file' }).press('Enter')
  await expect(page.locator('textarea')).toBeFocused()
  await expect(page.locator('textarea')).toHaveValue('Explain this file.')
  // A starting point fills the box: it sends nothing by itself.
  expect(await panel.intents()).toEqual([])
  // Into a box with words in it, it goes where the caret is: nothing typed is lost.
  await page.locator('textarea').fill('Please, then add the fix.')
  await page.locator('textarea').evaluate((box: HTMLTextAreaElement) => box.setSelectionRange(7, 7))
  await page.getByRole('button', { name: 'Explain this file' }).click()
  await expect(page.locator('textarea')).toHaveValue('Please, Explain this file. then add the fix.')
  await page.locator('textarea').fill('Explain this file.')
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([
    {
      type: 'send',
      text: 'Explain this file.',
      chips: [
        { kind: 'file', path: 'src/net/retry.ts' },
        { kind: 'selection', path: 'src/net/retry.ts', lines: { start: 40, end: 62 } },
      ],
      how: 'queue',
      session: { mode: 'askBeforeEdits', thinking: true },
    },
  ])
})

test("the server chip opens to the server's details with Enter, and Esc closes it and gives the focus back", async ({ page }) => {
  const panel = await panelWith(page, running())
  const chip = page.locator('.chip-button:not(.meter-button)')
  await chip.focus()
  await page.keyboard.press('Enter')
  await expect(chip).toHaveAttribute('aria-expanded', 'true')
  const details = page.getByRole('group', { name: 'The server' })
  await expect(details).toContainText('ai-server.local: answering')
  await expect(details).toContainText('Your server reads about 200 tokens a second.')
  await details.getByRole('button', { name: 'Run doctor' }).focus()
  await page.keyboard.press('Escape')
  await expect(details).toHaveCount(0)
  await expect(chip).toBeFocused()
  // That Esc closed the details; it did not start stopping the turn.
  await expect(page.locator('.status')).not.toContainText('Press Esc again')
  // Only the opening's ask for the server's status: nothing stopped.
  expect(await panel.intents()).toEqual([{ type: 'action', action: 'serverMenu' }])
})

test('the context meter says its full words to the keyboard too', async ({ page }) => {
  await panelWith(page, fixture('done'))
  const meter = page.getByRole('meter')
  await meter.focus()
  await expect(meter).toHaveAttribute('aria-valuetext', /18%: 47K of 262K tokens · about 4 min to re-read/)
  const shown = await meter.evaluate((element) => getComputedStyle(element, '::after').content)
  expect(shown).toContain('47K of 262K tokens')
})

test('a question is answered from the keyboard', async ({ page }) => {
  const card = question()
  const panel = await panelWith(page, base({ conversation: conversation([...finishedTurn(), card], { running: true }) }))
  await page.waitForTimeout(ARM_MS + 100)
  await page.getByRole('radio', { name: /jest/ }).check()
  await page.getByRole('textbox', { name: 'Another answer' }).fill('and keep it fast')
  await page.getByRole('button', { name: 'Send answer' }).press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'answerQuestion', id: card.id, answers: [{ id: 'q1', options: [1], text: 'and keep it fast' }] }])
})

test("an open session's thinking is one click away, and the cost of the switch is said beside it, once", async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  const choice = page.getByRole('checkbox', { name: 'Think before each step' })
  await expect(choice).toBeVisible()
  await expect(choice).not.toBeChecked()
  const cost = page.locator('.thinking-cost')
  await expect(cost).toHaveText('Turning thinking on makes the server read this conversation again: about 4 min.')
  await expect(choice).toHaveAccessibleDescription('Turning thinking on makes the server read this conversation again: about 4 min.')
  await choice.focus()
  await page.keyboard.press('Space')
  // The page does not decide that it is on: the host's state says so when dsh has switched.
  await expect(choice).not.toBeChecked()
  // Asked once: another press while the host acts asks nothing more, and the cost is still said.
  await page.keyboard.press('Space')
  expect(await panel.intents()).toEqual([{ type: 'setThinking', on: true }])
  await expect(cost).toHaveCount(1)
  const done = fixture('done')
  await panel.patch([{ op: 'meta', value: { ...(({ items: _items, ...meta }) => meta)(done.conversation as NonNullable<PanelState['conversation']>), thinking: true } }])
  await expect(choice).toBeChecked()
  // Switched: said once, so it is gone.
  await expect(cost).toHaveCount(0)
})

test('a switch the host refused can be asked for again, and the cost is still said', async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  const choice = page.getByRole('checkbox', { name: 'Think before each step' })
  await choice.click()
  await panel.patch([{ op: 'set', key: 'notices', value: [{ id: 'failed:thinking', tone: 'error', text: 'Thinking can be changed between turns: wait for this one to end, or stop it.', actions: [] }] }])
  await expect(page.locator('.thinking-cost')).toHaveCount(1)
  await choice.click()
  expect(await panel.intents()).toEqual([
    { type: 'setThinking', on: true },
    { type: 'setThinking', on: true },
  ])
})

test('thinking cannot be switched while a turn runs, and says why to a screen reader too; a new session chooses it with its first message', async ({ page }) => {
  await panelWith(page, running())
  const choice = page.getByRole('checkbox', { name: 'Think before each step' })
  await expect(choice).toBeDisabled()
  await expect(choice).toHaveAccessibleDescription(/can be changed between turns/)
  await panelWith(page, fixture('empty'))
  await expect(page.locator('.thinking-cost')).toHaveCount(0)
})

test('Esc closes the privacy panel, as it closes the sessions list; the focus then goes to the message box', async ({ page }) => {
  const panel = await panelWith(page, fixture('privacy-passed'))
  await page.getByRole('button', { name: 'Check again' }).focus()
  await page.keyboard.press('Escape')
  expect((await panel.intents()).at(-1)).toEqual({ type: 'showPrivacy', show: false })
  await expect(page.getByRole('button', { name: 'Close' })).toHaveAttribute('aria-keyshortcuts', 'Escape')
  // The host closes it: the panel is drawn again, and the keyboard is not sent back to the top of the page.
  const { privacyPanel: _privacy, ...closed } = fixture('privacy-passed')
  await panel.state(closed)
  await expect(page.getByRole('textbox', { name: 'Message to Fieldbook' })).toBeFocused()
  // That Esc closed the panel, and nothing else.
  await expect(page.getByText('Press Esc again')).toHaveCount(0)
})

test('a sessions list closed by Esc, by Close or by opening a session gives the focus back to the title that opens it', async ({ page }) => {
  const panel = await panelWith(page, fixture('sessions'))
  const title = page.locator('.title-button')
  const search = page.getByRole('textbox', { name: 'Find a session by its title or its words' })
  const { sessions: _shown, ...rest } = fixture('sessions')
  const closed: PanelState = { ...rest, sessions: { ...fixture('sessions').sessions, shown: false } }
  await expect(search).toBeFocused()
  await page.keyboard.press('Escape')
  await panel.state(closed)
  await expect(title).toBeFocused()
  // Again, with Close.
  await page.keyboard.press('Enter')
  await panel.state(fixture('sessions'))
  await expect(search).toBeFocused()
  await page.locator('.sessions-head').getByRole('button', { name: 'Close' }).focus()
  await page.keyboard.press('Enter')
  await panel.state(closed)
  await expect(title).toBeFocused()
  // And a session opened from the keyboard.
  await panel.state(fixture('sessions'))
  // The list takes the focus once drawn: wait for it, or the keys go to the title (a slow runner showed it).
  await expect(search).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await panel.intents()).at(-1)).toMatchObject({ type: 'openSession' })
  await panel.state(closed)
  await expect(title).toBeFocused()
  // Where the person put the focus meanwhile, it stays.
  await panel.state(fixture('sessions'))
  await page.getByRole('textbox', { name: 'Message to Fieldbook' }).focus()
  await panel.state(closed)
  await expect(page.getByRole('textbox', { name: 'Message to Fieldbook' })).toBeFocused()
})

test('the privacy panel, opened, starts at its heading; the focus somewhere already stays there', async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await panel.state(fixture('privacy-passed'))
  await expect(page.getByRole('heading', { name: 'Where your work goes' })).toBeFocused()
  // Tab goes on from there, to its buttons.
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Close' })).toBeFocused()
  // Drawn again (Check again's answer), it does not take the focus back.
  await panel.state({ ...fixture('privacy-passed') })
  await expect(page.getByRole('button', { name: 'Close' })).toBeFocused()
})
