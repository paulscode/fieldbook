// Goals, in the panel: "Keep going until done" for a new session and for the next message, and the goal above the
// message box with Pause, Resume and Clear, each an intent the host acts on with dsh's own copy of the goal.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { fixture } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 340, height: 1000 } })

async function panelWith(page: Page, state: PanelState): Promise<Panel> {
  const panel = await openPanel(page, DARK)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

test('a new session sends its first message as its goal when "Keep going until done" is ticked, as the setting says', async ({ page }) => {
  const panel = await panelWith(page, fixture('keep-going-new'))
  const box = page.getByRole('checkbox', { name: 'Keep going until done' })
  await expect(box).toBeChecked()
  await expect(page.locator('.keep-going')).toHaveAttribute('title', /at most 12 rounds/)
  await page.locator('textarea').fill('Make every test in tests/net pass.')
  await page.keyboard.press('Enter')
  await box.uncheck()
  await page.locator('textarea').fill('Just once.')
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([
    { type: 'send', text: 'Make every test in tests/net pass.', chips: [], how: 'queue', session: { mode: 'edit', thinking: false }, goal: true },
    { type: 'send', text: 'Just once.', chips: [], how: 'queue', session: { mode: 'edit', thinking: false } },
  ])
})

test('the open session takes a goal with its next message only when ticked, and the box is clear again after', async ({ page }) => {
  const panel = await panelWith(page, fixture('keep-going-next'))
  const box = page.getByRole('checkbox', { name: 'Keep going until done' })
  await expect(box).not.toBeChecked()
  await box.check()
  await page.locator('textarea').fill('Keep the docs in step with the code.')
  await page.keyboard.press('Enter')
  await expect(box).not.toBeChecked()
  expect(await panel.intents()).toEqual([{ type: 'send', text: 'Keep the docs in step with the code.', chips: [], how: 'queue', goal: true }])
})

test('a session with a goal says which round it is on, and Pause and Clear ask the host', async ({ page }) => {
  const panel = await panelWith(page, fixture('goal-running'))
  const bar = page.getByRole('group', { name: 'The goal' })
  await expect(bar).toContainText('Goal (round 3 of 12): Make every test in tests/net pass, and keep them passing.')
  await expect(page.getByRole('checkbox', { name: 'Keep going until done' })).toHaveCount(0)
  await expect(bar.getByRole('button', { name: 'Resume' })).toHaveCount(0)
  await bar.getByRole('button', { name: 'Pause' }).click()
  await bar.getByRole('button', { name: 'Clear' }).click()
  expect(await panel.intents()).toEqual([
    { type: 'goal', action: 'pause' },
    { type: 'goal', action: 'clear' },
  ])
})

test('a paused goal, and one that waits after a restart, are resumed; one that ran its rounds is only cleared', async ({ page }) => {
  const panel = await panelWith(page, fixture('goal-paused'))
  const bar = page.getByRole('group', { name: 'The goal' })
  await expect(bar).toContainText('paused after 3 of 12 rounds')
  await bar.getByRole('button', { name: 'Resume' }).click()
  await panel.state(fixture('goal-waiting'))
  await expect(bar).toContainText('waits: resume it to go on')
  await expect(bar.getByRole('button', { name: 'Pause' })).toHaveCount(0)
  await bar.getByRole('button', { name: 'Resume' }).click()
  await panel.state(fixture('goal-exhausted'))
  await expect(bar).toContainText('stopped after 12 of 12 rounds: it ran its 12 rounds, its limit.')
  await expect(bar.getByRole('button', { name: 'Resume' })).toHaveCount(0)
  await expect(bar.getByRole('button', { name: 'Pause' })).toHaveCount(0)
  await bar.getByRole('button', { name: 'Clear' }).click()
  await panel.state(fixture('goal-blocked'))
  await expect(bar).toContainText('the agent says it cannot go on: "The test server needs a password I do not have."')
  await bar.getByRole('button', { name: 'Resume' }).click()
  expect(await panel.intents()).toEqual([
    { type: 'goal', action: 'resume' },
    { type: 'goal', action: 'resume' },
    { type: 'goal', action: 'clear' },
    { type: 'goal', action: 'resume' },
  ])
})
