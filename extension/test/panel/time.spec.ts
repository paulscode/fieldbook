// What the panel does as time passes, with the page's clock moved on rather than waited for: an answer sent is one
// answer until its latch ends, and a key held down is never another; a thinking switch the host did not act on can be
// asked for again; a page that could not read the host asks again, and says so meanwhile.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { THINKING_PENDING_MS } from '../../src/webview/Composer.tsx'
import { RESYNC_RETRY_MS } from '../../src/webview/host.ts'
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

test("a state the page cannot read: it says so with the log a click away, tells the host where, asks again later, and recovers", async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  const done = fixture('done')
  const broken = { ...done, status: { ...(done.status as NonNullable<PanelState['status']>), phase: 'brand-new-phase' } }
  await panel.raw({ type: 'state', seq: 5, state: broken as never })
  const alert = page.getByRole('alert').filter({ hasText: 'The panel could not read what Fieldbook sent.' })
  await expect(alert).toBeVisible()
  // What it drew before stays.
  await expect(page.locator('.title bdi')).toHaveText('Fix the flaky retry test')
  expect(await ofType(panel, 'unreadable')).toEqual([{ type: 'unreadable', where: 'state.status.phase' }])
  await alert.getByRole('button', { name: 'Show log' }).click()
  expect(await ofType(panel, 'action')).toEqual([{ type: 'action', action: 'showLog' }])
  // The state sent again is refused too: nothing after it is applied, and the page does not ask at once again...
  await panel.raw({ type: 'state', seq: 6, state: broken as never })
  await panel.raw({ type: 'patch', seq: 7, patches: [{ op: 'set', key: 'notices', value: [{ id: 'x', tone: 'warning', text: 'New notice arrives', actions: [] }] }] })
  const resyncs = async () => (await panel.posted()).filter((message) => message.type === 'resync').length
  expect(await resyncs()).toBe(1)
  await expect(page.locator('.panel-notices')).toHaveCount(0)
  // ...but after a while it does.
  await page.clock.fastForward(RESYNC_RETRY_MS + 100)
  await expect.poll(resyncs).toBe(2)
  await panel.raw({ type: 'state', seq: 8, state: fixture('running-tool') })
  await expect(alert).toHaveCount(0)
  await expect(page.locator('.status-text code')).toHaveText('npm test -- net.test.ts')
})

test('a first state the page cannot read: it says so rather than that Fieldbook is starting', async ({ page }) => {
  const panel = await openPanel(page, DARK, { clock: 'running' })
  await panel.raw({ type: 'state', seq: 1, state: { nonsense: true } as never })
  await expect(page.getByRole('alert')).toContainText('The panel could not read what Fieldbook sent.')
  await expect(page.getByText('Fieldbook is starting…')).toHaveCount(0)
  expect((await panel.posted()).filter((message) => message.type === 'resync')).toHaveLength(1)
})
