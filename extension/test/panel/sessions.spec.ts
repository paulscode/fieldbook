// The sessions list in the panel (PLAN §4.8, §4.13): from the keyboard, each action a typed intent the host checks,
// nothing done by the page itself.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { SEARCH_PAUSE_MS } from '../../src/webview/Sessions.tsx'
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

const name = (page: Page): Promise<string> => page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? '')

test('the title opens the list, which starts in its search box; Escape closes it', async ({ page }) => {
  const panel = await panelWith(page, fixture('done'))
  const title = page.getByRole('button', { name: /Fix the flaky retry test/ })
  await expect(title).toHaveAttribute('aria-expanded', 'false')
  await title.click()
  expect(await panel.intents()).toEqual([{ type: 'showSessions', show: true }])
  await panel.state(fixture('sessions'))
  await expect(page.getByRole('textbox', { name: 'Find a session by its title or its words' })).toBeFocused()
  await page.keyboard.press('Escape')
  expect((await panel.intents()).at(-1)).toEqual({ type: 'showSessions', show: false })
  // That Esc closed the list: nothing else (a turn is not running here; nor is the first of two Escs armed).
  await expect(page.getByText('Press Esc again')).toHaveCount(0)
})

test('Up and Down move between sessions, Enter opens one, and only one of them is in the Tab order', async ({ page }) => {
  const panel = await panelWith(page, fixture('sessions'))
  await page.keyboard.press('ArrowDown')
  expect(await name(page)).toContain('Fix the flaky retry test')
  await page.keyboard.press('ArrowDown')
  expect(await name(page)).toContain('A subagent reads the gateway')
  await page.keyboard.press('ArrowDown')
  expect(await name(page)).toContain('Add CSV export')
  await page.keyboard.press('End')
  expect(await name(page)).toContain('Untitled session')
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowUp')
  await expect(page.getByRole('textbox', { name: 'Find a session by its title or its words' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  expect((await panel.intents()).at(-1)).toEqual({ type: 'openSession', id: 's2' })
  await expect(page.locator('.session-open[tabindex="0"]')).toHaveCount(1)
  // The status of each is said in words beside it, not by its mark alone.
  await expect(page.locator('.session-open', { hasText: 'Add CSV export' })).toHaveAttribute('aria-describedby', /.+/)
  await expect(page.locator('.session.status-waiting .session-facts')).toHaveText('needs you · 12 min ago · unread')
})

test('a session is renamed with F2 or its Actions; Escape ends the rename and leaves the list open', async ({ page }) => {
  const panel = await panelWith(page, fixture('sessions'))
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('F2')
  const field = page.getByRole('textbox', { name: 'New title for Fix the flaky retry test' })
  await expect(field).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  expect(await panel.intents()).not.toContainEqual(expect.objectContaining({ type: 'showSessions', show: false }))
  await expect(page.locator('.session-open', { hasText: 'Fix the flaky retry test' })).toBeFocused()
  await page.getByRole('button', { name: 'Actions for Why is startup slow?' }).click()
  await page.getByRole('button', { name: 'Rename' }).click()
  await page.keyboard.press('Control+A')
  await page.keyboard.type('Startup, profiled')
  await page.keyboard.press('Enter')
  expect((await panel.intents()).at(-1)).toEqual({ type: 'renameSession', id: 's3', title: 'Startup, profiled' })
})

test("each session's actions are intents the host checks: branch, export, archive, delete", async ({ page }) => {
  const panel = await panelWith(page, fixture('sessions'))
  await page.getByRole('button', { name: 'Actions for Add CSV export' }).click()
  const actions = page.getByRole('group', { name: 'Actions for Add CSV export' })
  for (const label of ['Branch', 'Export as Markdown', 'Archive', 'Delete…']) await actions.getByRole('button', { name: label }).click()
  expect((await panel.intents()).slice(-4)).toEqual([
    { type: 'branchSession', id: 's2' },
    { type: 'exportSession', id: 's2' },
    { type: 'archiveSession', id: 's2', archived: true },
    { type: 'deleteSession', id: 's2' },
  ])
  // Only one row's actions are open at a time.
  await page.getByRole('button', { name: 'Actions for Bump the lockfile' }).click()
  await expect(page.locator('.session-actions')).toHaveCount(1)
  // A subagent's session has none of its own.
  await expect(page.getByRole('button', { name: /Actions for A subagent/ })).toHaveCount(0)
})

test("the search box finds titles at once, and asks the host to search the sessions' words once typing pauses", async ({ page }) => {
  const panel = await openPanel(page, DARK, { clock: 'running' })
  await panel.state(fixture('sessions'))
  // The search box takes the focus once the list is drawn: wait for it, or the first keys go elsewhere (a slow runner showed it).
  await expect(page.getByRole('textbox', { name: 'Find a session by its title or its words' })).toBeFocused()
  await page.keyboard.type('csv')
  await expect(page.locator('.session-open')).toHaveCount(1)
  await expect(page.locator('.sessions-count')).toHaveText('1 session')
  await page.clock.fastForward(SEARCH_PAUSE_MS + 50)
  await expect.poll(async () => (await panel.intents()).filter((intent) => (intent as { type: string }).type === 'searchSessions')).toEqual([{ type: 'searchSessions', query: 'csv' }])
  await page.keyboard.type(' timer')
  await panel.state({ ...fixture('sessions'), sessions: { ...fixture('sessions').sessions, search: { query: 'csv timer', state: 'done', more: false, matches: [{ id: 's3', snippet: 'the backoff timer is never cleared' }] } } })
  await expect(page.locator('.session-open')).toHaveCount(1)
  await expect(page.locator('.session-snippet')).toHaveText('“the backoff timer is never cleared”')
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Backspace')
  await expect(page.locator('.session-open')).toHaveCount(6)
  await expect.poll(async () => (await panel.intents()).at(-1)).toEqual({ type: 'searchSessions', query: '' })
})

test("another folder's session says it opens in a new window, and filters are intents", async ({ page }) => {
  const panel = await panelWith(page, fixture('sessions-every-folder'))
  await expect(page.locator('.session-open', { hasText: 'Update the Docker image' })).toHaveAttribute('title', 'Opens its folder in a new window')
  await expect(page.locator('.session-facts').first()).toContainText('in infra')
  await page.getByRole('checkbox', { name: 'Every folder' }).click()
  expect((await panel.intents()).at(-1)).toEqual({ type: 'sessionFilter', allFolders: false, archived: true })
  // An archived session offers Restore, and does not open: it would refuse every step.
  await page.getByRole('button', { name: 'Restore An old idea' }).click()
  expect((await panel.intents()).at(-1)).toEqual({ type: 'archiveSession', id: 's9', archived: false })
  const archived = page.locator('.session-open', { hasText: 'An old idea' })
  await expect(archived).toHaveAttribute('aria-disabled', 'true')
  await archived.click({ force: true })
  expect((await panel.intents()).filter((intent) => (intent as { type: string }).type === 'openSession')).toEqual([])
})

test("a session that does not open here (a subagent's, an archived one) is still reached by the keyboard, and says why", async ({ page }) => {
  const panel = await panelWith(page, fixture('sessions'))
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  // The subagent's session, inside its parent's entry: focused, described, and not opened by Enter.
  const child = page.locator('.session-children .session-open')
  await expect(child).toBeFocused()
  await expect(child).toHaveAttribute('aria-disabled', 'true')
  await expect(page.locator('.session-children .session-facts')).toContainText('subagent · running · A subagent of the session above: it is opened there.')
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([])
  await page.keyboard.press('ArrowDown')
  expect(await name(page)).toContain('Add CSV export')
})

test("a subagent's session archived with its parent offers no Restore of its own", async ({ page }) => {
  const every = fixture('sessions-every-folder')
  const rows = [...every.sessions.rows, { ...every.sessions.rows[2], id: 's10', title: 'Its subagent', editTitle: 'Its subagent', parentId: 's9' }]
  await panelWith(page, { ...every, sessions: { ...every.sessions, rows: rows.filter((row) => row !== undefined) } as typeof every.sessions })
  await expect(page.getByRole('button', { name: 'Restore An old idea' })).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Restore Its subagent' })).toHaveCount(0)
  await expect(page.locator('.session-children .session-facts')).toContainText('A subagent of the session above: it is opened there.')
})
