// Messages that wait for the turn to end, in the panel (PLAN §4.4): changed, taken back or steered from the keyboard,
// "Fieldbook: Steer", and the words of an edit the agent overtook kept.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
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

test('"Fieldbook: Steer" sends what the message box holds into the running turn', async ({ page }) => {
  const panel = await panelWith(page, fixture('running-tool'))
  await page.locator('textarea').fill('Use the other file.')
  await panel.raw({ type: 'steer' })
  await expect.poll(async () => (await panel.intents()).at(-1)).toEqual({ type: 'send', text: 'Use the other file.', chips: [], how: 'steer' })
})

test('words typed into a waiting message the agent takes meanwhile are kept in the message box, and said', async ({ page }) => {
  const panel = await panelWith(page, fixture('running-tool'))
  await page.getByRole('button', { name: 'Change: Then run the whole suite once.' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Twice.')
  const state = fixture('running-tool')
  const conversation = state.conversation
  if (conversation === undefined) throw new Error('no conversation')
  await panel.state({ ...state, conversation: { ...conversation, queued: conversation.queued.filter((message) => message.id !== 'm1') } })
  await expect(page.locator('textarea[aria-label="Message to Fieldbook"]')).toHaveValue('Then run the whole suite once. Twice.')
  await expect(page.getByRole('status').filter({ hasText: 'What you wrote was not sent, or not kept: it is back in the message box.' })).toBeVisible()
})

test('a waiting message is changed from the keyboard: Enter keeps the change, Escape leaves it and stops nothing', async ({ page }) => {
  const panel = await panelWith(page, fixture('running-tool'))
  await page.getByRole('button', { name: 'Change: Then run the whole suite once.' }).focus()
  await page.keyboard.press('Enter')
  const field = page.getByRole('textbox', { name: 'The waiting message' })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('Then run the whole suite once.')
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  await expect(page.getByText('Press Esc again')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Change: Then run the whole suite once.' })).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('End')
  await page.keyboard.type(', twice')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Steer now: Then run the whole suite once.' }).click()
  await page.getByRole('button', { name: 'Take back: Use vi.useFakeTimers, not sinon.' }).click()
  expect(await panel.intents()).toEqual([
    { type: 'editQueued', id: 'm1', text: 'Then run the whole suite once., twice' },
    { type: 'steerQueued', id: 'm1' },
    { type: 'removeQueued', id: 'm2' },
  ])
  // One that already goes into the running turn cannot be steered again.
  await expect(page.getByRole('button', { name: 'Steer now: Use vi.useFakeTimers, not sinon.' })).toHaveCount(0)
})

test('a change sent, and refused by dsh because the agent took the message as it was: the host gives the words back to the message box', async ({ page }) => {
  const panel = await panelWith(page, fixture('running-tool'))
  await page.getByRole('button', { name: 'Change: Then run the whole suite once.' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Twice.')
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'editQueued', id: 'm1', text: 'Then run the whole suite once. Twice.' }])
  // The agent took it as it was: it leaves the queue, and the page itself puts nothing in the box.
  const state = fixture('running-tool')
  const conversation = state.conversation
  if (conversation === undefined) throw new Error('no conversation')
  await panel.state({ ...state, conversation: { ...conversation, queued: conversation.queued.filter((message) => message.id !== 'm1') } })
  const box = page.locator('textarea[aria-label="Message to Fieldbook"]')
  await expect(box).toHaveValue('')
  // dsh refused the change: the host gives the words back, after what the box holds.
  await box.fill('Also this.')
  await panel.raw({ type: 'draft', text: 'Then run the whole suite once. Twice.' })
  await expect(box).toHaveValue('Also this.\n\nThen run the whole suite once. Twice.')
  await expect(page.getByRole('status').filter({ hasText: 'What you wrote was not sent, or not kept' })).toBeVisible()
})

test('a change dsh made, and the message taken within the same moment: nothing goes to the message box', async ({ page }) => {
  const panel = await panelWith(page, fixture('running-tool'))
  await page.getByRole('button', { name: 'Change: Then run the whole suite once.' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' Twice.')
  await page.keyboard.press('Enter')
  const state = fixture('running-tool')
  const conversation = state.conversation
  if (conversation === undefined) throw new Error('no conversation')
  const changed = conversation.queued.map((message) => (message.id === 'm1' ? { ...message, text: 'Then run the whole suite once. Twice.' } : message))
  await panel.state({ ...state, conversation: { ...conversation, queued: changed.filter((message) => message.id !== 'm1') } })
  await expect(page.locator('textarea[aria-label="Message to Fieldbook"]')).toHaveValue('')
})
