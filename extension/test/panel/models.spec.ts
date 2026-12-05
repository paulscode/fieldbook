// The server's model in the panel (DESIGN-model-choice §2.2–§2.7): the server menu's Model section, its switch button
// (VS Code's own dialog comes after, from the host), why there is none, the switch's progress, and the notices when
// the model changed under a session; and how many conversations the size of a long session the server keeps ready.
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { fixture } from './fixtures.ts'
import { axe, openPanel, settle, SHOTS } from './harness.ts'
import { DARK, THEMES } from './themes.ts'

test.use({ viewport: { width: 340, height: 1000 } })

const SERVER = /The server, ai-server.local/

test("the server menu shows the server's models, what runs and what dense trades, and asks to switch", async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('model-choice'))
  await page.getByRole('button', { name: SERVER }).click()
  const model = page.getByRole('group', { name: 'Model' })
  await expect(model).toContainText('Flash-Next (speed) — running. Reads about 196 tokens a second, writes about 48.')
  await expect(model).toContainText('Dense (Qwen3.8-27B) — not running. Steadier on open-ended work')
  await expect(model).toContainText('so a small edit takes 2–3 times as long. Same context (262,144 tokens); keeps about as many conversations ready.')
  // Opening the menu asks the host for the server's status once.
  expect(await panel.intents()).toContainEqual({ type: 'action', action: 'serverMenu' })
  await model.getByRole('button', { name: 'Switch the server to Dense…' }).click()
  expect(await panel.intents()).toContainEqual({ type: 'action', action: 'switchModel', target: 'dense' })
  expect(await axe(page)).toEqual([])
})

test('opening the server menu asks for the status, also before the Model section is known', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('taking-turns'))
  await page.getByRole('button', { name: SERVER }).click()
  expect(await panel.intents()).toContainEqual({ type: 'action', action: 'serverMenu' })
})

test('the open menu stays just above the chip when what is around the chip moves it', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('model-choice'))
  const chip = page.getByRole('button', { name: SERVER })
  await chip.click()
  const menu = page.getByRole('group', { name: 'The server' })
  const gap = async (): Promise<number> => {
    const [chipBox, menuBox] = [await chip.boundingBox(), await menu.boundingBox()]
    if (chipBox === null || menuBox === null) throw new Error('not drawn')
    return chipBox.y - (menuBox.y + menuBox.height)
  }
  expect(Math.round(await gap())).toBe(4)
  // Something under the chip grows: the chip moves up, and the menu with it.
  await page.evaluate(() => {
    const facts = document.querySelector('.composer-row.facts')
    const spacer = document.createElement('div')
    spacer.style.height = '120px'
    facts?.after(spacer)
  })
  await expect.poll(async () => Math.round(await gap())).toBe(4)
})

test('a token that may not switch: no button, why, and how to allow it', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('model-choice-scope'))
  await page.getByRole('button', { name: SERVER }).click()
  const model = page.getByRole('group', { name: 'Model' })
  await expect(model.getByRole('button', { name: /Switch the server/ })).toHaveCount(0)
  await expect(model).toContainText("This computer may not switch the server's model.")
  await model.getByRole('button', { name: 'How to allow it' }).click()
  await model.getByRole('button', { name: 'Open the console' }).click()
  const intents = await panel.intents()
  expect(intents).toContainEqual({ type: 'action', action: 'pairForSwitch' })
  expect(intents).toContainEqual({ type: 'action', action: 'openServerConsole' })
})

test('the switch waits for a running turn: the button is disabled, and says why', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('model-choice-running'))
  await page.getByRole('button', { name: SERVER }).click()
  const button = page.getByRole('group', { name: 'Model' }).getByRole('button', { name: 'Switch the server to Dense…' })
  await expect(button).toBeDisabled()
  await expect(button).toHaveAccessibleDescription('Wait for the running turn to finish, or stop it.')
})

test("while the server switches, the notice and the menu say where it is", async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('model-switching'))
  await expect(page.locator('.panel-notices > .notice')).toContainText("Switching the server to dense: loading the model · about 28 s. New requests wait until it's done.")
  await page.getByRole('button', { name: SERVER }).click()
  const model = page.getByRole('group', { name: 'Model' })
  await expect(model.getByRole('status')).toHaveText("Switching the server to dense: loading the model · about 28 s. New requests wait until it's done.")
  await expect(model.getByRole('button', { name: 'Switch the server to Dense…' })).toBeDisabled()
  await expect(model).toContainText('The server is switching already.')
})

test('someone else switched to dense four at once: the session continues on it, and holds less than the agent counts on', async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('model-changed'))
  const notices = page.locator('.panel-notices > .notice')
  await expect(notices.nth(0)).toContainText(/This session continues on dense \(Qwen3\.8-27B\): the server switched at \d\d:\d\d \(another app\)\. Its prompt is read again: about 4 min\./)
  await expect(notices.nth(1)).toContainText("This server now holds 32,768 tokens a conversation, and Fieldbook's agent counts on 262,144")
  await page.getByRole('button', { name: SERVER }).click()
  const model = page.getByRole('group', { name: 'Model' })
  await expect(model).toContainText('Four conversations at once: subagents run together with the agent, but each conversation holds only 32,768 tokens and writes at 9–13 tokens a second. Long sessions are summarised often.')
  await expect(model).toContainText('Someone else has used this server in the last 5 minutes')
  await expect(model).toContainText('Flash-Next (Qwen3.8-Flash-Next) — not running. Faster at every step')
})

test("a long session: the server menu says how many conversations that long the server keeps ready", async ({ page }) => {
  const panel = await openPanel(page, DARK)
  await panel.state(fixture('long-session-speed'))
  await page.getByRole('button', { name: SERVER }).click()
  await expect(page.getByRole('group', { name: 'The server' })).toContainText(
    'Subagents: up to 2 at a time, taking turns. You allow 2 subagents at a time. This server keeps 3 short conversations ready, but only 2 the size of this session (about 100,000 tokens): one subagent fits. With 2, each time the work passes between them a prompt is read again (about 6 min here).',
  )
})

// The menu opened, in each theme: what the screenshots of the states do not show.
for (const theme of THEMES) {
  for (const name of ['model-choice', 'model-choice-scope', 'model-switching', 'model-changed']) {
    test(`${name}, the server menu open, ${theme.name}`, async ({ page }) => {
      const panel = await openPanel(page, theme)
      await panel.state(fixture(name))
      await page.getByRole('button', { name: SERVER }).click()
      await settle(page)
      await page.screenshot({ path: join(SHOTS, `${name}-menu--${theme.name}--narrow.png`) })
      expect(await axe(page)).toEqual([])
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(overflow).toBeLessThanOrEqual(0)
      expect(await panel.violations()).toEqual([])
    })
  }
}
