// The card of Fieldbook's network proxy (PLAN §4.5, "Ask per site"): its words, its two buttons, which neither has the
// focus when it appears, which do nothing in its first moments and send one answer per gesture, and which Enter in the
// message box never presses; and its place in the dock, in view however long the conversation. Its look in every
// theme, at both widths, with axe, is in states.spec.ts (fixtures site-question, site-questions-lan, site-question-other-session, site-elsewhere).
// "Sites this session" below them: folded, and opened in every theme at both widths with axe, here.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { ARM_MS } from '../../src/webview/items.tsx'
import { answeredSites, base, conversation, finishedTurn, fixture, site } from './fixtures.ts'
import { axe, openPanel, settle, SHOTS, WIDTHS } from './harness.ts'
import type { Panel } from './harness.ts'
import { DARK, THEMES } from './themes.ts'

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
  await settle(page)
  // In the dock, whatever the conversation holds: its heading in view (a fraction of a pixel may be cut, rows having
  // fractional heights), and the page itself does not scroll.
  await expect(page.locator('.dock > .site-cards .approval-heading')).toBeInViewport({ ratio: 0.9 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight > innerHeight || scrollY !== 0)).toBe(false)
  // Its buttons, with nothing scrolled: where the dock has no room for all its words, they scroll on their own, and
  // the buttons stay (below, in DejaVu Sans). Stop stays in view.
  for (const name of ['Allow for this session', 'Deny']) await expect(page.getByRole('button', { name })).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Stop' })).toBeInViewport()
})

/** A font wider than Ubuntu's, as on Debian or Fedora without it (and on CI's runners): DejaVu Sans, by name. */
const DEJAVU = { ...DARK, variables: { ...DARK.variables, '--vscode-font-family': '"DejaVu Sans"' } }

for (const name of ['site-question', 'site-question-other-session', 'site-questions-lan']) {
  test(`${name}, in DejaVu Sans at 320×700: the card's heading and buttons are in view with nothing scrolled, its warning a scroll of its words away and never under the buttons`, async ({ page }) => {
    const panel = await openPanel(page, DEJAVU)
    // The font is there to be used: its words are not as wide as the monospace fallback's.
    expect(
      await page.evaluate(() => {
        const context = document.createElement('canvas').getContext('2d')
        if (context === null) return false
        const words = 'Allow registry.npmjs.org for this session?'
        context.font = '13px "DejaVu Sans", monospace'
        const dejavu = context.measureText(words).width
        context.font = '13px monospace'
        return dejavu !== context.measureText(words).width
      }),
      'DejaVu Sans is installed',
    ).toBe(true)
    const state = fixture(name)
    const items = Array.from({ length: 12 }, () => finishedTurn()).flat().map((item, index) => ({ ...item, id: `${item.id}:${index}` }))
    await panel.state({ ...state, conversation: conversation(items, { running: true }) })
    await settle(page)
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('.site') ?? document.body).fontFamily)).toBe('"DejaVu Sans"')
    mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${name}-dejavu--dark--320x700.png`) })
    const card = page.locator('.site').first()
    await expect(card.locator('.approval-heading')).toBeInViewport({ ratio: 0.9 })
    // Nothing scrolled, in the dock or the page: the buttons are where the eye and the pointer find them.
    for (const button of ['Allow for this session', 'Deny']) {
      await expect(card.getByRole('button', { name: button })).toBeInViewport()
      // Not cut by the area around it, nor covered: what is at its middle is the button.
      expect(await card.getByRole('button', { name: button }).evaluate((element) => {
        const box = element.getBoundingClientRect()
        return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === element
      }), button).toBe(true)
    }
    expect(await page.evaluate(() => scrollY === 0 && document.documentElement.scrollHeight <= innerHeight && [...document.querySelectorAll('.site-cards, .site, .site-words')].every((element) => element.scrollTop === 0))).toBe(true)
    await expect(page.getByRole('button', { name: 'Stop' })).toBeInViewport()
    // The warning is among the card's words, which scroll on their own above the buttons: reached by scrolling them (by
    // the keyboard too, when they scroll), never drawn under the buttons.
    const words = card.locator('.site-words')
    const warning = card.locator('.approval-warning')
    if (await words.evaluate((element) => element.scrollHeight > element.clientHeight)) await expect(words).toHaveAttribute('tabindex', '0')
    await words.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
    await expect(warning).toBeInViewport()
    const actions = await card.locator('.approval-actions').boundingBox()
    for (const box of [await words.boundingBox(), await warning.boundingBox()]) expect((box?.y ?? Infinity) + (box?.height ?? 0)).toBeLessThanOrEqual((actions?.y ?? 0) + 0.5)
    expect(await axe(page)).toEqual([])
  })
}

test('goes once the host no longer has the question', async ({ page }) => {
  const panel = await panelWith(page, fixture('site-question'))
  await expect(page.locator('.site')).toHaveCount(1)
  await panel.patch([{ op: 'set', key: 'network', value: [] }])
  await expect(page.locator('.site')).toHaveCount(0)
})

test.describe('"Sites this session"', () => {
  const forgets = async (panel: Panel) => (await panel.intents()).filter((intent) => (intent as { type: string }).type === 'forgetSite')

  test('is folded in the dock, says what each site was answered once opened, and asks the host to forget one by its session and key', async ({ page }) => {
    const panel = await panelWith(page, fixture('session-sites'))
    const list = page.locator('.dock > .session-sites')
    await expect(list.locator('summary')).toHaveText('Sites this session (3)')
    await expect(list.getByRole('button')).toHaveCount(0)
    await list.locator('summary').click()
    await expect(list.locator('li')).toHaveText([
      'github.com AllowedForget',
      'build-cache.internal.example-corp.lan:8443 Allowed, and on your local network at 192.168.1.20, fd00::20Forget',
      'registry.npmjs.org DeniedForget',
    ])
    await expect(list).toContainText('Forget an answer to be asked again the next time a command reaches the site.')
    await expect(list.getByRole('button', { name: 'Forget registry.npmjs.org' })).toHaveAccessibleDescription('Asked again the next time a command reaches it.')
    // Forgetting allows nothing: one click, no arming, no dialog.
    await list.getByRole('button', { name: 'Forget registry.npmjs.org' }).click()
    expect(await forgets(panel)).toEqual([{ type: 'forgetSite', sessionId: 'session-1', key: 'registry.npmjs.org:443' }])
  })

  test('moves the focus to the next row once the host has forgotten a site, or to the summary after the last, and says what was forgotten', async ({ page }) => {
    const panel = await panelWith(page, fixture('session-sites'))
    const list = page.locator('.dock > .session-sites')
    const told = page.locator('[role="log"][aria-label="Notices"]')
    await list.locator('summary').click()
    const sites = answeredSites().sites
    await list.getByRole('button', { name: 'Forget build-cache.internal.example-corp.lan:8443' }).click()
    // Until the host's list no longer has it, nothing moves.
    await expect(list.getByRole('button', { name: 'Forget build-cache.internal.example-corp.lan:8443' })).toBeFocused()
    await panel.patch([{ op: 'set', key: 'answeredSites', value: answeredSites({ sites: [sites[0]!, sites[2]!] }) }])
    await expect(list.getByRole('button', { name: 'Forget registry.npmjs.org' })).toBeFocused()
    await expect(told).toContainText('Forgot build-cache.internal.example-corp.lan:8443')
    await expect(list.locator('summary')).toHaveText('Sites this session (2)')
    await page.keyboard.press('Enter')
    await panel.patch([{ op: 'set', key: 'answeredSites', value: answeredSites({ sites: [sites[0]!] }) }])
    // The last row's gone: the one before it.
    await expect(list.getByRole('button', { name: 'Forget github.com' })).toBeFocused()
    await page.keyboard.press('Enter')
    await panel.patch([{ op: 'set', key: 'answeredSites', value: answeredSites({ sites: [] }) }])
    await expect(list.locator('summary')).toBeFocused()
    await expect(list.locator('summary')).toHaveText('Sites this session (0)')
    await expect(told).toContainText('Forgot github.com')
    expect((await forgets(panel)).map((intent) => (intent as { key: string }).key)).toEqual(['build-cache.internal.example-corp.lan:8443', 'registry.npmjs.org:443', 'github.com:443'])
  })

  test('takes the focus from nowhere the person went meanwhile, and waits on no Forget that failed', async ({ page }) => {
    const panel = await panelWith(page, fixture('session-sites'))
    const list = page.locator('.dock > .session-sites')
    const told = page.locator('[role="log"][aria-label="Notices"]')
    const sites = answeredSites().sites
    await list.locator('summary').click()
    // Forgotten, but the person went to the message box before the host's list came: the focus stays there.
    await list.getByRole('button', { name: 'Forget github.com' }).click()
    await page.getByRole('textbox').focus()
    await panel.patch([{ op: 'set', key: 'answeredSites', value: answeredSites({ sites: sites.slice(1) }) }])
    await expect(told).toContainText('Forgot github.com')
    await expect(page.getByRole('textbox')).toBeFocused()
    // A Forget that failed: its notice comes, and the row leaving later (forgotten in another window) moves nothing.
    await list.getByRole('button', { name: 'Forget registry.npmjs.org' }).click()
    await panel.patch([{ op: 'set', key: 'notices', value: [{ id: 'failed:forgetSite', tone: 'error', text: 'Fieldbook could not forget the answer for registry.npmjs.org: The agent is not running.', actions: [] }] }])
    await page.getByRole('textbox').focus()
    await panel.patch([{ op: 'set', key: 'answeredSites', value: answeredSites({ sites: sites.slice(1, 2) }) }])
    await expect(list.locator('summary')).toHaveText('Sites this session (1)')
    await expect(page.getByRole('textbox')).toBeFocused()
    await expect(told).not.toContainText('Forgot registry.npmjs.org')
  })

  test('says, with Every site, that a site on the internet forgotten goes through without asking', async ({ page }) => {
    await panelWith(page, fixture('session-sites-every-site'))
    const list = page.locator('.dock > .session-sites')
    await list.locator('summary').click()
    await expect(list).toContainText('With Every site, a site on the internet then goes through without asking; one on your local network is asked about again.')
    await expect(list.getByRole('button', { name: 'Forget github.com' })).toHaveAccessibleDescription('With Every site, a site on the internet then goes through without asking.')
  })

  test('is not there while the session has no site answered', async ({ page }) => {
    await panelWith(page, base({ conversation: conversation(finishedTurn()) }))
    await expect(page.locator('.session-sites')).toHaveCount(0)
  })

  for (const theme of THEMES) {
    for (const size of WIDTHS) {
      test(`opened, ${theme.name}, ${size.name}: axe finds nothing, and nothing overflows sideways`, async ({ page }) => {
        await page.setViewportSize({ width: size.width, height: size.height })
        const panel = await openPanel(page, theme)
        await panel.state(fixture('session-sites'))
        await page.locator('.session-sites summary').click()
        await settle(page)
        mkdirSync(SHOTS, { recursive: true })
        await page.screenshot({ path: join(SHOTS, `session-sites-opened--${theme.name}--${size.name}.png`) })
        expect(await axe(page)).toEqual([])
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
        await expect(page.getByRole('button', { name: 'Forget registry.npmjs.org' })).toBeInViewport()
        expect(await panel.violations()).toEqual([])
      })
    }
  }
})
