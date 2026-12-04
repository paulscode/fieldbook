// What each turn changed, in the panel (PLAN §4.6, §4.13): the turn summary's line, its Review, Undo and "Undo and
// branch", each file's diff and an edit card's Diff, each a typed intent the host checks (and the host raises VS Code's
// own dialogs); from the keyboard too; and file names drawn with their hidden characters named.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { fixture } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 340, height: 1400 } })

async function panelWith(page: Page, state: PanelState): Promise<Panel> {
  const panel = await openPanel(page, DARK)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

test('the summary says what the turn changed, and Review, Undo, a file and "Undo and branch" each ask the host', async ({ page }) => {
  const panel = await panelWith(page, fixture('changes'))
  const second = page.locator('.summary').nth(1)
  await expect(second.locator('.summary-line')).toContainText('3 files changed (+42 −7) · 3 min 12 s')
  await second.getByRole('button', { name: 'Review' }).click()
  await second.getByRole('button', { name: 'Undo', exact: true }).click()
  await second.getByRole('button', { name: 'tests/fixtures/slow-server.ts' }).click()
  await second.getByRole('button', { name: 'Undo and branch' }).click()
  expect(await panel.intents()).toEqual([
    { type: 'reviewTurn', turn: 2 },
    { type: 'undoTurn', turn: 2, branch: false },
    { type: 'diffChanged', turn: 2, index: 2 },
    { type: 'undoTurn', turn: 2, branch: true },
  ])
  // The first turn was undone: Review stays, Undo does not; and it has no earlier turn to branch from.
  const first = page.locator('.summary').first()
  await expect(first).toContainText('undone')
  await expect(first.getByRole('button', { name: 'Review' })).toHaveCount(1)
  await expect(first.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0)
  await expect(first.getByRole('button', { name: 'Undo and branch' })).toHaveCount(0)
})

test("an edit card's Diff asks for that file before its turn and now", async ({ page }) => {
  const panel = await panelWith(page, fixture('changes'))
  await page.getByRole('button', { name: 'Diff' }).first().click()
  const [intent] = await panel.intents()
  expect(intent).toMatchObject({ type: 'diffEdit' })
})

test('offers no Undo while a turn runs', async ({ page }) => {
  const state = fixture('changes')
  await panelWith(page, { ...state, conversation: state.conversation === undefined ? undefined : { ...state.conversation, running: true } })
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Review' })).toHaveCount(2)
})

test('warns, with Review and Undo, of files other programs run, and says the limits; a file name\'s hidden characters are named', async ({ page }) => {
  await panelWith(page, fixture('changes-protected'))
  const warning = page.locator('.summary-warning')
  await expect(warning).toHaveAttribute('role', 'note')
  await expect(warning).toContainText('It changed files other programs run on their own: .vscode/tasks.json, .git/config, .git/hooks/pre-commit.')
  await expect(warning.getByRole('button', { name: 'Review' })).toHaveCount(1)
  await expect(warning.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(1)
  await expect(page.locator('.summary-files')).toContainText('src/net/retry⟨U+202E⟩gnp.ts')
  await expect(page.locator('.summary-files')).toContainText('new · not text')
  const notes = page.locator('.summary-notes li')
  await expect(notes).toHaveText([
    /^The snapshot before this turn was finished after its first tool had begun/,
    'A file larger than 5 MB is not covered: data/dump.sql.',
    /^Another session ran in this folder meanwhile/,
  ])
  const text = await page.locator('main').textContent()
  expect(text).not.toContain('‮')
})

test("says while a turn's end is being taken, and why a turn has none", async ({ page }) => {
  await panelWith(page, fixture('changes-pending'))
  await expect(page.locator('.summary').nth(1)).toContainText('Taking the snapshot of its end…')
  await expect(page.locator('.summary').first()).toContainText('No checkpoint: this folder has more files than snapshots take')
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0)
})

test('Review and Undo are reached with the keyboard, and Enter asks the host', async ({ page }) => {
  const panel = await panelWith(page, fixture('changes'))
  const review = page.locator('.summary').nth(1).getByRole('button', { name: 'Review' })
  await review.focus()
  await page.keyboard.press('Tab')
  await expect(page.locator('.summary').nth(1).getByRole('button', { name: 'Undo', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'undoTurn', turn: 2, branch: false }])
})

test('warns of a change to .git though the turn changed no file of the folder', async ({ page }) => {
  const state = fixture('changes-protected')
  const turns = state.checkpoints?.turns ?? []
  await panelWith(page, { ...state, checkpoints: { off: undefined, turns: turns.map((turn) => ({ ...turn, files: [], filesTotal: 0, added: 0, removed: 0, protected: ['.git/config'] })) } })
  await expect(page.locator('.summary-warning')).toContainText('It changed a file other programs run on their own: .git/config. Undo never changes .git: look at it yourself.')
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0)
})
