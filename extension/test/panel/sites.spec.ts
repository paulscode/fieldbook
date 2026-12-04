// The card of Fieldbook's network proxy (PLAN §4.5, "Ask per site"): its words, its two buttons, which neither has the
// focus when it appears, which do nothing in its first moments and send one answer per gesture, and which Enter in the
// message box never presses; and its place in the dock, in view however long the conversation. Its look in every
// theme, at both widths, with axe, is in states.spec.ts (fixtures site-question, site-questions-lan, site-question-other-session, site-elsewhere).
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { ARM_MS } from '../../src/webview/items.tsx'
import { base, conversation, finishedTurn, fixture, site } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 320, height: 700 } })

async function panelWith(page: Page, state: PanelState): Promise<Panel> {
  const panel = await openPanel(page, DARK)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

const answers = async (panel: Panel) => (await panel.intents()).filter((intent) => (intent as { type: string }).type === 'answerSite')

test('says what is asked, and what allowing it lets commands do', async ({ page }) => {
  await panelWith(page, fixture('site-question'))
  const card = page.locator('.site')
  await expect(card).toHaveCount(1)
  await expect(card.getByRole('heading')).toHaveText('Allow registry.npmjs.org for this session?')
  await expect(card).toContainText('A command in this session wants to reach registry.npmjs.org.')
  await expect(card).toContainText("⚠ Once a site is allowed, this session's commands can send it anything they can read, your files included, until the session ends.")
  await expect(card.getByRole('button')).toHaveText(['Allow for this session', 'Deny'])
  // In the dock, above the status line.
  await expect(page.locator('.dock > .site-cards + .status')).toHaveCount(1)
})

test('says when a subagent asked, and when the host is on the local network, with its addresses', async ({ page }) => {
  await panelWith(page, fixture('site-questions-lan'))
  const lan = page.locator('.site').nth(1)
  await expect(lan.getByRole('heading')).toHaveText('Allow nas.local:5000 for this session?')
  await expect(lan).toContainText('A command of a subagent of this session wants to reach nas.local:5000.')
  await expect(lan).toContainText('It is on your local network (192.168.1.20, fd00::20). Allow it only if you know this computer.')
})

test('names another session of this folder, and says a name is looked up only once allowed', async ({ page }) => {
  await panelWith(page, fixture('site-question-other-session'))
  const card = page.locator('.site')
  await expect(card.getByRole('heading')).toHaveText('Allow registry.npmjs.org for the session "Fix the build"?')
  await expect(card).toContainText('A command in the session "Fix the build" wants to reach registry.npmjs.org.')
  await expect(card).toContainText('Fieldbook looks the name up only once you allow it, and checks where it leads then.')
  await expect(card).toContainText("⚠ Once a site is allowed, that session's commands can send it anything they can read")
})

test('takes no focus when it appears, does nothing in its first moments, and sends one answer per gesture', async ({ page }) => {
  const panel = await panelWith(page, base({ conversation: conversation(finishedTurn(), { running: true }) }))
  await page.getByRole('textbox').focus()
  await panel.patch([{ op: 'set', key: 'network', value: [site()] }])
  await expect(page.locator('.site')).toHaveCount(1)
  await expect(page.getByRole('textbox')).toBeFocused()
  // Enter in the message box answers nothing.
  await page.keyboard.press('Enter')
  const deny = page.getByRole('button', { name: 'Deny' })
  await deny.click()
  expect(await answers(panel)).toEqual([])
  await page.waitForTimeout(ARM_MS + 150)
  await deny.dblclick()
  expect(await answers(panel)).toEqual([{ type: 'answerSite', id: 'q1', allow: false }])
})

test('asks the host for its dialog with Allow for this session', async ({ page }) => {
  const panel = await panelWith(page, fixture('site-question'))
  await page.waitForTimeout(ARM_MS + 150)
  await page.getByRole('button', { name: 'Allow for this session' }).click()
  expect(await answers(panel)).toEqual([{ type: 'answerSite', id: 'q1', allow: true }])
})

test('stays in view, its buttons within reach, however long the conversation', async ({ page }) => {
  const long = fixture('site-question')
  const items = Array.from({ length: 12 }, () => finishedTurn()).flat().map((item, index) => ({ ...item, id: `${item.id}:${index}` }))
  await panelWith(page, { ...long, conversation: conversation(items, { running: true }) })
  await expect(page.getByRole('button', { name: 'Allow for this session' })).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Deny' })).toBeInViewport()
})

test('goes once the host no longer has the question', async ({ page }) => {
  const panel = await panelWith(page, fixture('site-question'))
  await expect(page.locator('.site')).toHaveCount(1)
  await panel.patch([{ op: 'set', key: 'network', value: [] }])
  await expect(page.locator('.site')).toHaveCount(0)
})
