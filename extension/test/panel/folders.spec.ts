// Several folders, in the panel: the folder a new session starts in is chosen beside its mode, and an open session's
// folder is not (it is its own); another folder is chosen with Change, which moves the panel.
import { expect, test } from '@playwright/test'
import { fixture } from './fixtures.ts'
import { openPanel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 320, height: 900 } })

test('a new session starts in the folder chosen; an open one keeps its own', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('several-folders-new'))
  const choice = page.getByRole('combobox', { name: 'Folder of the new session' })
  await expect(choice).toHaveValue('/home/you/project')
  await choice.selectOption({ label: 'In project-docs' })
  expect(await panel.intents()).toEqual([{ type: 'newSessionIn', path: '/home/you/project-docs' }])
  await panel.state(fixture('several-folders-open'))
  await expect(choice).toHaveCount(0)
  await page.getByRole('button', { name: 'Change' }).click()
  expect((await panel.intents()).at(-1)).toEqual({ type: 'action', action: 'chooseFolder' })
})
