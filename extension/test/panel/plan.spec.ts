// Plans in the panel (PLAN §4.2, §4.5): the plan card's three answers, each one intent, none in its first moments;
// "Keep planning" with words; the plan opened as a document; a switch into Plan mode said with its cost first.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { ARM_MS } from '../../src/webview/items.tsx'
import { fixture } from './fixtures.ts'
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
test('a plan: no answer takes the focus or counts in its first moments; then each is one intent', async ({ page }) => {
  const panel = await panelWith(page, fixture('plan'))
  const card = page.getByRole('group', { name: "The agent's plan: Move the tests to vitest" })
  await expect(card).toBeVisible()
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BUTTON')
  await card.getByRole('button', { name: 'Do it in a new session' }).click()
  expect(await panel.intents()).toEqual([])
  await page.waitForTimeout(ARM_MS + 100)
  await card.getByRole('button', { name: 'Do it in a new session' }).dblclick()
  expect(await panel.intents()).toEqual([{ type: 'answerPlan', id: expect.stringMatching(/^p:/), decision: 'newSession' }])
  await expect(card.getByRole('button', { name: 'Do it here' })).toHaveAttribute('aria-describedby', /.+/)
  await expect(card).toContainText('Do it here: The server reads this conversation again first: about 4 min.')
})

test('Keep planning opens a box for what to change; Escape there closes it and does not ask to stop the turn', async ({ page }) => {
  const panel = await panelWith(page, fixture('plan'))
  await page.waitForTimeout(ARM_MS + 100)
  const card = page.getByRole('group', { name: /The agent's plan/ })
  await card.getByRole('button', { name: 'Keep planning' }).click()
  const box = card.getByRole('textbox', { name: /What to change/ })
  await box.focus()
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  await expect(page.getByText('Press Esc again')).toHaveCount(0)
  await card.getByRole('button', { name: 'Keep planning' }).click()
  await card.getByRole('textbox', { name: /What to change/ }).fill('Keep jest for the e2e tests.')
  await card.getByRole('button', { name: 'Send back to planning' }).click()
  expect(await panel.intents()).toEqual([{ type: 'answerPlan', id: expect.stringMatching(/^p:/), decision: 'keepPlanning', feedback: 'Keep jest for the e2e tests.' }])
})

test('the plan opens as a document of its own', async ({ page }) => {
  const panel = await panelWith(page, fixture('plan'))
  await page.getByRole('button', { name: 'Open the plan as a document' }).click()
  expect((await panel.intents()).at(-1)).toEqual({ type: 'openPlan', id: expect.stringMatching(/^p:/) })
})

test('switching a session with a conversation into Plan says what it costs first; Escape keeps the mode', async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  await page.getByRole('combobox', { name: 'Mode' }).selectOption('plan')
  const strip = page.getByRole('group', { name: 'Change the mode' })
  await expect(strip).toContainText('Plan mode makes the server read this conversation again at the next step: about 4 min.')
  await expect(strip.getByRole('button', { name: 'Switch to Plan' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(strip).toHaveCount(0)
  expect(await panel.intents()).toEqual([])
  await page.getByRole('combobox', { name: 'Mode' }).selectOption('plan')
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'setMode', mode: 'plan' }])
  // Between the other modes, at once.
  await panel.state(fixture('done'))
  await page.getByRole('combobox', { name: 'Mode' }).selectOption('askBeforeEdits')
  expect((await panel.intents()).at(-1)).toEqual({ type: 'setMode', mode: 'askBeforeEdits' })
})
