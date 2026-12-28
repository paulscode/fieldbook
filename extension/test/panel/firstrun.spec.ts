// The first run (PLAN §4.3) and the privacy panel (§4.10), in the page: what each step says and sends, by mouse and by
// keyboard; the code and the time left as the host gives them; the hidden field, whose token goes in one intent and
// is gone from the page after; and the privacy panel's Close and Check again. Their look in every theme, at both
// widths, with axe, is in states.spec.ts (the fixtures first-run-* and privacy-*).
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { fixture, NOW } from './fixtures.ts'
import { openPanel } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK } from './themes.ts'

test.use({ viewport: { width: 320, height: 900 } })

const TOKEN = 'lls_TESTTEST_0123456789abcdefghijklmnopqrstuv'

async function panelWith(page: Page, state: PanelState, options: { clock?: 'running' } = {}): Promise<Panel> {
  const panel = await openPanel(page, DARK, options)
  await panel.state(state)
  await page.locator('main').waitFor()
  return panel
}

test('shows only the steps still needed, in order, with the install first and Install as its button', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-new'))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to Fieldbook')
  await expect(page.locator('.step-title')).toHaveText(['1Install the agent, step 1 of 3, to do', '2Connect your server, step 2 of 3, to do', '3Check, step 3 of 3, to do'])
  await expect(page.locator('.step').first()).toContainText('is installed into ~/.local/share/fieldbook. Fieldbook’s settings go in ~/.config/fieldbook and a fieldbook command at ~/.local/bin/fieldbook. Nothing else is touched. DeepSeek Harness takes about 300 MB to download, under 1 GB on disk, about two minutes.')
  await page.getByRole('button', { name: 'Install' }).click()
  expect(await panel.intents()).toEqual([{ type: 'setupInstall' }])
})

test('shows the install going, with a bar that does not pulse, the time, Cancel and Show details', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-installing'), { clock: 'running' })
  const bar = page.getByRole('progressbar', { name: 'How far the install is' })
  await expect(bar).toHaveAttribute('value', '2')
  await expect(bar).toHaveAttribute('max', '4')
  await expect(page.locator('.step').first()).toContainText('Installing DeepSeek Harness (about 300 MB to download, two minutes) (60 s so far) · 1:15')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Show details' }).click()
  expect(await panel.intents()).toEqual([{ type: 'setupCancel' }, { type: 'action', action: 'showSetupDetails' }])
})

test("says when it installed without Windows' sandbox, and Set up the sandbox asks the host to run setup's install again", async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-installed-without-sandbox'))
  const step = page.locator('.step').first()
  await expect(step).toContainText('Installed.')
  await expect(step.getByRole('alert')).toContainText('the administrator prompt was answered no, or not answered in time')
  await step.getByRole('button', { name: 'Set up the sandbox' }).click()
  await step.getByRole('button', { name: 'Show details' }).click()
  expect(await panel.intents()).toEqual([
    { type: 'action', action: 'setUpSandbox' },
    { type: 'action', action: 'showSetupDetails' },
  ])
})

test("sends the server and the choices as the person made them, by keyboard, with setup's defaults to begin with", async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-connect'))
  await expect(page.locator('.step').first()).toContainText('Installed already: Fieldbook’s setup has been run on this computer.')
  await expect(page.getByRole('radio', { name: /^Ask per site \(recommended\)/ })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: /^Web search/ })).not.toBeChecked()
  await expect(page.getByRole('checkbox', { name: /^Allow this computer to switch the server’s model/ })).not.toBeChecked()
  await expect(page.getByRole('button', { name: 'Connect' })).toBeDisabled()
  // Where to open pairing first, as Outcrop's Connect page has it (and an older Outcrop's Pair a device).
  await expect(page.locator('.step').nth(1)).toContainText('First open pairing there: Connect → Pair a device (or the Fieldbook tile) → Open pairing.')
  await expect(page.getByRole('textbox', { name: 'Its name or address' })).toHaveAccessibleDescription(/First open pairing there/)
  await page.getByRole('textbox', { name: 'Its name or address' }).focus()
  await page.keyboard.type('YOUR-SERVER.local')
  // The radio group, then the boxes, then Connect: all by the keyboard.
  await page.keyboard.press('Tab')
  await expect(page.getByRole('radio', { name: /^Ask per site/ })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('radio', { name: /^Every site/ })).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('checkbox', { name: /^Web search/ })).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('Tab')
  // Switching the server's model: off unless ticked, and left so here.
  await expect(page.getByRole('checkbox', { name: /^Allow this computer to switch the server’s model/ })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Connect' })).toBeFocused()
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'setupConnect', server: 'YOUR-SERVER.local', network: 'every-site', webSearch: true }])
})

test("asks that this computer may switch the server's model only when its box is ticked", async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-connect'))
  await page.getByRole('textbox', { name: 'Its name or address' }).fill('YOUR-SERVER.local')
  await page.getByRole('checkbox', { name: /^Allow this computer to switch the server’s model/ }).check()
  await page.getByRole('button', { name: 'Connect' }).click()
  expect(await panel.intents()).toEqual([{ type: 'setupConnect', server: 'YOUR-SERVER.local', network: 'per-site', webSearch: false, allowSwitch: true }])
})

test('opened to connect to another server, starts from the server in use, and offers keeping it', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-change-server'))
  await expect(page.getByRole('textbox', { name: 'Its name or address' })).toHaveValue('your-server.local:8080')
  const keep = page.getByRole('button', { name: 'Keep using your-server.local' })
  await keep.focus()
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'setupLeave' }])
  // Not offered once every step is done (Start leaves it), nor where the host does not say so.
  await panel.state(fixture('first-run-connect'))
  await expect(page.getByRole('button', { name: /^Keep using/ })).toHaveCount(0)
})

test("shows the code and the name the host gives, the time left by the clock, and the ways out", async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-pairing'), { clock: 'running' })
  const step = page.locator('.step').nth(1)
  await expect(step.locator('.pairing-code')).toHaveText('WXYZ-1234')
  await expect(step).toContainText('Namepauls-laptop')
  await expect(step).toContainText('In the console, on Connect → Pair a device (or the Fieldbook tile), click Approve…, then type the code’s last four characters.')
  // The clock stopped five seconds on: 581 s left at first, 576 now.
  await page.clock.pauseAt(NOW + 5000)
  await expect(step).toContainText('Waiting for approval… 9:36 left')
  await page.clock.fastForward(61_000)
  await expect(step).toContainText('Waiting for approval… 8:35 left')
  await page.clock.fastForward(NOW + 600_000 - (await page.evaluate(() => Date.now())))
  await expect(step).toContainText('The request has ended: it was not approved in time.')
  await step.getByRole('button', { name: 'Open the server’s page' }).click()
  await step.getByRole('button', { name: 'Paste a token instead' }).click()
  await step.getByRole('button', { name: 'Cancel' }).click()
  expect(await panel.intents()).toEqual([{ type: 'action', action: 'openConsole' }, { type: 'setupPaste' }, { type: 'setupCancel' }])
  // The code is said once to a screen reader, its characters one by one; the countdown is not read out.
  await expect(page.locator('.first-run [role="status"]')).toContainText('Code W X Y Z - 1 2 3 4.')
})

test('takes the token in a hidden field, sends it once, and keeps nothing of it in the page', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-paste'))
  const field = page.getByLabel('Token', { exact: true })
  await expect(field).toHaveAttribute('type', 'password')
  await expect(field).toHaveAttribute('autocomplete', 'off')
  await expect(page.getByRole('button', { name: 'Connect' })).toBeDisabled()
  await field.fill(TOKEN)
  await field.press('Enter')
  expect(await panel.intents()).toEqual([{ type: 'setupToken', token: TOKEN }])
  await expect(field).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Connect' })).toBeDisabled()
  expect(await page.content()).not.toContain(TOKEN)
  await page.getByRole('button', { name: 'Back' }).click()
  await page.getByRole('button', { name: '(open the server’s page, which may be its console)' }).click()
  expect((await panel.intents()).slice(1)).toEqual([{ type: 'setupChange' }, { type: 'action', action: 'openConsole' }])
})

test("offers comparing the fingerprint and plain HTTP as the host's buttons, and Try again", async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-compare'))
  const problem = page.locator('.setup-problem')
  await expect(problem).toHaveAttribute('role', 'alert')
  await expect(problem.getByRole('button')).toHaveText(['Try again', 'Compare the fingerprint', 'Use plain HTTP', 'Show details'])
  await problem.getByRole('button', { name: 'Compare the fingerprint' }).click()
  await problem.getByRole('button', { name: 'Use plain HTTP' }).click()
  await problem.getByRole('button', { name: 'Try again' }).click()
  expect(await panel.intents()).toEqual([{ type: 'action', action: 'compareAgain' }, { type: 'action', action: 'usePlainHttp' }, { type: 'setupRetry', step: 'connect' }])
})

test("offers opening the server's page and a pasted token where pairing is not open", async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-pairing-closed'))
  const problem = page.locator('.setup-problem')
  await expect(problem.getByRole('button')).toHaveText(['Try again', "Open the server's page", 'Paste a token instead', 'Show details'])
  await problem.getByRole('button', { name: 'Paste a token instead' }).click()
  expect(await panel.intents()).toEqual([{ type: 'action', action: 'pasteToken' }])
})

test('says the check in plain words, then how it works here, and starts with Start', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-ready'))
  await expect(page.locator('.check-line')).toHaveText([
    '✓Done: The server answers (preset speed, 262K context)',
    '✓Done: Your prompts and the token go to it over HTTPS',
    '✓Done: This computer\'s token works (it is called “pauls-laptop” on the server, and may use the model)',
    '✓Done: Nothing is configured to leave your network',
    '✓Done: The sandbox works, and commands ask before reaching each new site (Ask per site)',
    '✓Done: A test question was answered in 24 s (the first one is the slow one)',
  ])
  await expect(page.getByRole('region', { name: 'How it works here' })).toContainText('Fieldbook works inside a sandbox. It can read your files and run commands. It can change files only in this folder; to change anything outside it, it has to ask you first. Its commands ask you before they reach each new site on the network. What a turn changed can be undone.')
  await page.getByRole('button', { name: 'Start' }).click()
  expect(await panel.intents()).toEqual([{ type: 'setupFinish' }])
})

test('draws the privacy panel over everything, with each line, Close, and Check again', async ({ page }) => {
  const panel = await panelWith(page, fixture('privacy-warnings'))
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Where your work goes')
  const model = page.locator('.privacy-line').first()
  await expect(model).toHaveClass(/warning/)
  await expect(model).toContainText('ai.example.com (not a private address: 93.184.216.34) · plain HTTP')
  await expect(model.locator('.visually-hidden')).toHaveText('Worth a look:')
  await expect(page.locator('.privacy-line', { hasText: 'Web search' })).toContainText('through your Outcrop server, to the search engines')
  await expect(page.locator('.privacy-line', { hasText: 'Last checked' })).toContainText('today')
  await page.getByRole('button', { name: 'Check again' }).click()
  await page.getByRole('button', { name: 'Close' }).click()
  expect(await panel.intents()).toEqual([{ type: 'action', action: 'checkPrivacy' }, { type: 'showPrivacy', show: false }])
})

test('says a failed check above the lines, as an alert, and in each line it covers', async ({ page }) => {
  await panelWith(page, fixture('privacy-failed'))
  await expect(page.locator('.privacy-outcome')).toHaveAttribute('role', 'alert')
  await expect(page.locator('.privacy-outcome')).toContainText("The privacy check failed: Fieldbook won't start the agent until it passes.")
  await expect(page.locator('.privacy-line.error')).toHaveCount(3)
})

test('asks nothing more while it checks, and says that it checks', async ({ page }) => {
  const panel = await panelWith(page, fixture('privacy-checking'))
  await expect(page.locator('.privacy-line', { hasText: 'Last checked' })).toContainText('checking now…')
  const again = page.getByRole('button', { name: 'Check again' })
  await expect(again).toHaveAttribute('aria-disabled', 'true')
  // Playwright would wait for it to be enabled: the click goes to it as a person's would, and asks nothing.
  await again.dispatchEvent('click')
  await again.focus()
  await page.keyboard.press('Enter')
  expect(await panel.intents()).toEqual([])
})

test("says how it works as setup left it: with no sandbox, that commands can use the network", async ({ page }) => {
  await panelWith(page, fixture('first-run-ready-no-sandbox'))
  await expect(page.getByRole('region', { name: 'How it works here' })).toContainText('Its commands can use the network without asking, reach your desktop session and read Fieldbook\'s token')
})

test('offers Cancel and Show details while the check runs', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-checking'))
  const step = page.locator('.step').nth(2)
  await step.getByRole('button', { name: 'Cancel' }).click()
  await step.getByRole('button', { name: 'Show details' }).click()
  expect(await panel.intents()).toEqual([{ type: 'setupCancel' }, { type: 'action', action: 'showSetupDetails' }])
})

test('says each step as it changes, once, and not the steps that did not', async ({ page }) => {
  const panel = await panelWith(page, fixture('first-run-new'))
  // What the live region is given, each time.
  await page.evaluate(() => {
    const said: string[] = []
    ;(window as unknown as { __said: string[] }).__said = said
    const region = document.querySelector('.first-run [role="status"]')
    if (region === null) throw new Error('no live region')
    if (region.textContent !== '') said.push(region.textContent ?? '')
    new MutationObserver(() => said.push(region.textContent ?? '')).observe(region, { childList: true, subtree: true, characterData: true })
  })
  for (const name of ['first-run-installing', 'first-run-connect', 'first-run-pairing', 'first-run-checking', 'first-run-ready']) {
    await panel.state(fixture(name))
    await page.locator('main').waitFor()
  }
  await expect.poll(() => page.evaluate(() => (window as unknown as { __said: string[] }).__said.at(-1))).toContain('Everything is set up.')
  const said = (await page.evaluate(() => (window as unknown as { __said: string[] }).__said)).filter((text) => text !== '')
  const all = said.join(' ')
  const count = (words: string): number => all.split(words).length - 1
  // The first drawing said every step; afterwards only what changed.
  expect(count('Check: to do.')).toBeLessThanOrEqual(1)
  expect(count('Install the agent: done.')).toBe(1)
  expect(count('Connect your server: to do.')).toBeLessThanOrEqual(1)
  expect(count('Code W X Y Z - 1 2 3 4.')).toBe(1)
  expect(count('Check: in progress.')).toBe(1)
  expect(count('Everything is set up.')).toBe(1)
  expect(said.at(-1)).toBe('Check: done. Everything is set up.')
})
