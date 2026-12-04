// Conversations in the panel (PLAN §4.9): the notice when they take turns, and the server's details saying what the
// subagent and workflow settings mean on this server.
import { expect, test } from '@playwright/test'
import { fixture } from './fixtures.ts'
import { openPanel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 340, height: 1000 } })

test('says when conversations take turns, and the server details say what subagents and workflows mean here', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('taking-turns'))
  await expect(page.locator('.panel-notices > .notice')).toContainText('Two of your sessions are taking turns. This server answers one conversation at a time and keeps one conversation ready, so each step reads its prompt again (about 41 s here). Finishing one first is faster.')
  await page.getByRole('button', { name: /The server, ai-server.local/ }).click()
  const details = page.getByRole('group', { name: 'The server' })
  await expect(details).toContainText('Subagents: up to 1 at a time, taking turns. You allow one subagent at a time. This server keeps one conversation ready: each time the work passes between the agent and a subagent, the prompt is read again.')
  await expect(details).toContainText('Workflows: on. A workflow runs up to 16 subagents, one at a time, whatever the server.')
  await expect(details).toContainText("This computer's token may make 20 requests a minute")
})
