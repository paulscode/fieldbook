// Earlier history paged in as the conversation is scrolled up (PLAN §4.8): one page at a time, and the place read
// kept.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { answer, base, conversation, finishedTurn, user } from './fixtures.ts'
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

test('scrolled to its top, the conversation asks for one earlier page, and keeps the place read when it comes', async ({ page }) => {
  // Longer than the view: there is a place to keep.
  const items = [...finishedTurn(), ...finishedTurn(), ...finishedTurn()]
  const state = base({ conversation: conversation(items, { hasOlder: true }) })
  const panel = await panelWith(page, state)
  const scroller = page.locator('.conversation')
  await scroller.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect.poll(async () => (await panel.intents()).filter((intent) => (intent as { type: string }).type === 'loadOlder').length).toBe(1)
  await expect(page.getByRole('button', { name: 'Loading earlier messages…' })).toBeVisible()
  // Asked again while it loads (it says it is disabled meanwhile, so the click is forced): nothing more.
  await expect(page.getByRole('button', { name: 'Loading earlier messages…' })).toHaveAttribute('aria-disabled', 'true')
  await page.getByRole('button', { name: 'Loading earlier messages…' }).click({ force: true })
  expect((await panel.intents()).filter((intent) => (intent as { type: string }).type === 'loadOlder')).toHaveLength(1)
  const firstBefore = await page.locator('[role="article"]').first().boundingBox()
  const older = [user('An earlier question.', { turn: 0 }), answer('An earlier answer, long enough to take some room.\n\n'.repeat(6), { turn: 0 })]
  await panel.state(base({ conversation: conversation([...older, ...items], { hasOlder: false }) }))
  // What was at the top is still where it was: the page did not jump to the end, nor to the new top. Within a pixel:
  // the rows' heights have fractions (with some fonts, as on CI's runners), and scrollHeight and scrollTop are whole.
  const was = page.locator('[role="article"]').nth(older.length)
  await expect.poll(async () => Math.abs(((await was.boundingBox())?.y ?? Infinity) - (firstBefore?.y ?? 0))).toBeLessThanOrEqual(1)
  await expect(page.getByRole('button', { name: /earlier messages/ })).toHaveCount(0)
})
