// What the panel does as time passes, with the page's clock moved on rather than waited for: an answer sent is one
// answer until its latch ends, and a key held down is never another; a thinking switch the host did not act on can be
// asked for again.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { THINKING_PENDING_MS } from '../../src/webview/Composer.tsx'
import { ARM_MS, LATCH_MS } from '../../src/webview/items.tsx'
import { approval, base, conversation, finishedTurn, fixture } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 320, height: 900 } })

async function panelWith(page: Page, state: PanelState): Promise<Panel> {
  const panel = await openPanel(page, DARK, { clock: 'running' })
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

const ofType = async (panel: Panel, type: string) => (await panel.intents()).filter((intent) => (intent as { type: string }).type === type)

test('an answer sent latches the card until the host changes it or the latch ends; a key held down never answers again', async ({ page }) => {
  const card = approval({ confirmation: undefined, fullAccess: false })
  const panel = await panelWith(page, base({ conversation: conversation([...finishedTurn(), card], { running: true }) }))
  await page.clock.fastForward(ARM_MS + 100)
  const subject = page.locator('.approval-subject')
  await subject.focus()
  await page.keyboard.press('Alt+A')
  expect(await ofType(panel, 'answerApproval')).toHaveLength(1)
  // The latch has ended, the card is unchanged (its dialog cancelled, say): a key repeating is still not an answer.
  await page.clock.fastForward(LATCH_MS + 100)
  await subject.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', altKey: true, repeat: true, bubbles: true, cancelable: true })))
  expect(await ofType(panel, 'answerApproval')).toHaveLength(1)
  // A press of its own is, and so is a click: the card can be answered again.
  await page.keyboard.press('Alt+A')
  expect(await ofType(panel, 'answerApproval')).toHaveLength(2)
  await page.getByRole('button', { name: /Deny/ }).click()
  expect(await ofType(panel, 'answerApproval')).toHaveLength(2)
  await page.clock.fastForward(LATCH_MS + 100)
  await page.getByRole('button', { name: /Deny/ }).click()
  expect(await ofType(panel, 'answerApproval')).toEqual([
    { type: 'answerApproval', id: card.id, decision: 'allow-once' },
    { type: 'answerApproval', id: card.id, decision: 'allow-once' },
    { type: 'answerApproval', id: card.id, decision: 'deny' },
  ])
})

test('a thinking switch the host failed the same way twice (nothing in the state changes) can still be asked for again', async ({ page }) => {
  const failure = { id: 'failed:setThinking', tone: 'error' as const, text: 'Fieldbook could not switch thinking.', actions: [] }
  const panel = await panelWith(page, { ...fixture('done'), notices: [failure] })
  const choice = page.getByRole('checkbox', { name: 'Think before each step' })
  await choice.click()
  await choice.click()
  expect(await ofType(panel, 'setThinking')).toHaveLength(1)
  await page.clock.fastForward(THINKING_PENDING_MS + 100)
  await choice.click()
  expect(await ofType(panel, 'setThinking')).toHaveLength(2)
})
