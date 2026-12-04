// Giving context, in the panel (PLAN §4.7): each chip with what it costs, the total when it is a lot, the attach menu,
// pictures pasted or dropped, and a chip taken back; each an intent the host checks.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { fixture } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 360, height: 1000 } })

async function panelWith(page: Page, state: PanelState): Promise<Panel> {
  const panel = await openPanel(page, DARK)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('each chip says what it costs, in words a screen reader reads too, and the message what it adds', async ({ page }) => {
  await panelWith(page, fixture('context-costs'))
  const chips = page.getByRole('list', { name: 'Sent with the message' }).getByRole('listitem')
  await expect(chips).toHaveCount(7)
  await expect(chips.nth(0)).toContainText('retry.ts · about 1,900 tokens · 10 s to read')
  await expect(chips.nth(1)).toContainText('named, not sent (about 41,000 tokens)')
  await expect(chips.nth(1)).toHaveAttribute('title', /Too large to put in the message .*: it is named, and the model reads the parts it needs\./)
  await expect(chips.nth(3)).toContainText('Problems: retry.ts')
  await expect(chips.nth(4)).toContainText('Problem: retry.ts 48')
  await expect(chips.nth(5)).toContainText('Changes')
  await expect(chips.nth(6)).toContainText('screenshot.png · a picture, 340 KB')
  await expect(page.getByRole('status').filter({ hasText: 'This message adds about 12K tokens (about 1 min to read).' })).toBeVisible()
})

test('a chip taken back is left out of the message, and the host is told to take back what it attached', async ({ page }) => {
  const panel = await panelWith(page, fixture('context-costs'))
  await page.getByRole('button', { name: 'Do not send Changes' }).click()
  await page.getByRole('button', { name: 'Do not send retry.ts', exact: true }).click()
  // Without the changes, the message adds less: the total goes.
  await expect(page.getByText('This message adds about')).toHaveCount(0)
  await page.locator('textarea').fill('Why?')
  await page.keyboard.press('Enter')
  const intents = await panel.intents()
  expect(intents.slice(0, 2)).toEqual([
    { type: 'unattach', key: 'changes:c1' },
    { type: 'unattach', key: 'file:src/net/retry.ts' },
  ])
  const sent = intents.at(-1) as { chips: { kind: string }[] }
  expect(sent.chips.map((chip) => chip.kind)).toEqual(['file', 'selection', 'problems', 'problems', 'image'])
})

test('the attach menu asks the host for the problems, the changes, or a picture, from the keyboard too', async ({ page }) => {
  const panel = await panelWith(page, fixture('context-costs'))
  const more = page.getByRole('button', { name: 'More ▾' })
  await more.click()
  const menu = page.getByRole('group', { name: 'Attach' })
  await menu.getByRole('button', { name: 'Problems in the open file' }).click()
  await more.click()
  await menu.getByRole('button', { name: 'Problems in this folder' }).click()
  await more.click()
  await menu.getByRole('button', { name: 'Uncommitted changes' }).click()
  await more.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(menu.getByRole('button', { name: 'Picture…' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(more).toBeFocused()
  // Escape closes the menu, and stops nothing.
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  expect(await panel.intents()).toEqual([
    { type: 'attach', what: 'problems-file' },
    { type: 'attach', what: 'problems-folder' },
    { type: 'attach', what: 'changes' },
    { type: 'attach', what: 'picture' },
  ])
})

test('offers only what can be attached here: no pictures for a model that reads none, no changes without Git', async ({ page }) => {
  await panelWith(page, fixture('context-nothing-more'))
  await page.getByRole('button', { name: 'More ▾' }).click()
  const menu = page.getByRole('group', { name: 'Attach' })
  await expect(menu.getByRole('button', { name: 'Picture…' })).toHaveCount(0)
  await expect(menu.getByRole('button', { name: 'Uncommitted changes' })).toHaveCount(0)
  await expect(menu.getByRole('button', { name: 'Problems in this folder' })).toBeVisible()
})

test('a picture pasted or dropped into the message box goes to the host to check; other things pasted stay text', async ({ page }) => {
  const panel = await panelWith(page, fixture('context-nothing-more'))
  const box = page.locator('textarea')
  await box.evaluate((element, data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    const transfer = new DataTransfer()
    transfer.items.add(new File([bytes], 'shot.png', { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
    const dropped = new DataTransfer()
    dropped.items.add(new File([bytes], 'dropped.png', { type: 'image/png' }))
    dropped.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }))
    element.dispatchEvent(new DragEvent('drop', { dataTransfer: dropped, bubbles: true, cancelable: true }))
  }, PNG)
  await expect.poll(async () => (await panel.intents()).length).toBe(2)
  expect(await panel.intents()).toEqual([
    { type: 'attachPicture', name: 'shot.png', data: PNG },
    { type: 'attachPicture', name: 'dropped.png', data: PNG },
  ])
  await box.evaluate((element) => {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', 'just words')
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  })
  expect(await panel.intents()).toHaveLength(2)
})

test('past the budget, the hint and the meter offer a new session and Compact now, each asking the host', async ({ page }) => {
  const panel = await panelWith(page, fixture('context-budget'))
  const hint = page.locator('.panel-notices > .notice')
  await expect(hint).toContainText('This session is long (about 64,000 tokens, about 5 min to read again whenever the server has forgotten it). Starting fresh will be faster.')
  await hint.getByRole('button', { name: 'Continue in a new session' }).click()
  await hint.getByRole('button', { name: 'Compact now' }).click()
  await hint.getByRole('button', { name: 'Not now' }).click()
  const options = page.getByRole('button', { name: 'What to do about the context' })
  await options.click()
  const group = page.getByRole('group', { name: 'The context' })
  await expect(group).toContainText('64K of 262K tokens · about 5 min to re-read if the server forgets this conversation')
  await group.getByRole('button', { name: 'Compact now' }).click()
  await expect(options).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  await expect(group).toHaveCount(0)
  await options.click()
  await group.getByRole('button', { name: 'Continue in a new session' }).click()
  expect(await panel.intents()).toEqual([
    { type: 'action', action: 'continueNew' },
    { type: 'action', action: 'compactNow' },
    { type: 'action', action: 'dismissBudget' },
    { type: 'action', action: 'compactNow' },
    { type: 'action', action: 'continueNew' },
  ])
})

test('offers neither while a turn runs, nor while the summary is written', async ({ page }) => {
  await panelWith(page, fixture('context-handoff'))
  await expect(page.getByRole('button', { name: 'What to do about the context' })).toHaveCount(0)
  await expect(page.locator('.panel-notices > .notice')).toContainText('The agent is writing a summary of this session')
})
