// The dock with the network proxy's cards in it, over a grid of side bar sizes (PLAN §4.5, §4.13): one card or two, in
// the theme's font and in a wider one (DejaVu Sans), and a site with a 250-character name. Whatever the size, the
// page does not scroll, the message box and Stop are in view and not covered, and the card's Allow and Deny are within
// reach: in view, or a scroll of the card's own area away, never under something else. At 150×380 (a 300×760 side bar
// at 200% zoom) the message box alone is taller than the dock may be, and the page scrolls: there the cards add no more
// than their row of buttons to it, nothing overlaps, and every control is reached by scrolling.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import type { PanelState } from '../../src/shared/model.ts'
import { fixture, site } from './fixtures.ts'
import { openPanel, settle } from './harness.ts'
import { DARK } from './themes.ts'
import type { Theme } from './themes.ts'

const DEJAVU: Theme = { ...DARK, variables: { ...DARK.variables, '--vscode-font-family': '"DejaVu Sans"' } }
const SIZES = [
  { width: 320, height: 700 },
  { width: 300, height: 500 },
  { width: 300, height: 420 },
  { width: 200, height: 700 },
  { width: 150, height: 380 },
] as const
const LONG = `${'build-cache-'.repeat(20)}${'x'.repeat(10)}.example.lan`.slice(0, 250)

/** The state of a running turn, with these cards waiting. */
function withCards(network: PanelState['network']): PanelState {
  return { ...fixture('site-question'), network }
}

const CASES: readonly { readonly name: string; readonly state: PanelState }[] = [
  { name: 'one card', state: withCards([site()]) },
  { name: 'two cards', state: fixture('site-questions-lan') },
  { name: 'a 250-character name', state: withCards([site({ label: LONG, host: LONG })]) },
]

/** Whether what is at an element's middle is the element (or inside it): it is not covered, nor cut by what holds it. */
function hit(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((wanted) => {
    const element = document.querySelector(wanted)
    if (element === null) return false
    const box = element.getBoundingClientRect()
    const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return at !== null && (at === element || element.contains(at))
  }, selector)
}

const pageScroll = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)

for (const theme of [DARK, DEJAVU]) {
  const font = theme === DARK ? 'the theme’s font' : 'DejaVu Sans'
  for (const size of SIZES) {
    const zoomed = size.width === 150
    test(`${size.width}×${size.height}, ${font}: the page ${zoomed ? 'scrolls no more than the card’s buttons further' : 'does not scroll'}, the message box and Stop are in view, and Allow and Deny within reach`, async ({ page }) => {
      await page.setViewportSize(size)
      const panel = await openPanel(page, theme)
      // Without cards: how far the page scrolls by itself (only at 200% zoom is it ever more than nothing).
      await panel.state({ ...fixture('site-question'), network: [] })
      await settle(page)
      const alone = await pageScroll(page)
      if (!zoomed) expect(alone).toBeLessThanOrEqual(0)
      const found: string[] = []
      for (const each of CASES) {
        await panel.state(each.state)
        await settle(page)
        await page.evaluate(() => scrollTo(0, 0))
        const scrolls = await pageScroll(page)
        // Zoomed, where the page scrolls anyway, the cards add their row of buttons (and the card's edges) at most.
        const allowed = zoomed ? alone + (await page.locator('.site-cards > .site .approval-actions').evaluate((element) => element.getBoundingClientRect().height)) + 24 : 0
        if (scrolls > allowed) found.push(`${each.name}: the page scrolls ${scrolls} px (${alone} without cards)`)
        for (const [what, selector] of [
          ['the message box', '.composer textarea'],
          ['Stop', 'button[aria-keyshortcuts="Escape"]'],
          ['Allow', '.site-cards > .site .approval-actions > button:first-child'],
          ['Deny', '.site-cards > .site .approval-actions > button:last-child'],
        ] as const) {
          const element = page.locator(selector)
          // In view, or brought into view by scrolling what holds it (the card's own area; the page only at 200%).
          await element.scrollIntoViewIfNeeded()
          if (!zoomed && (await page.evaluate(() => scrollY)) !== 0) found.push(`${each.name}: reaching ${what} scrolled the page`)
          if (!(await hit(page, selector))) found.push(`${each.name}: ${what} is covered or cut`)
          await page.evaluate(() => scrollTo(0, 0))
        }
        // With nothing scrolled, where the page does not scroll: the message box and Stop are in view.
        if (!zoomed) {
          await page.evaluate(() => document.querySelectorAll('.site-cards, .site, .site-words, .site-more').forEach((element) => element.scrollTo(0, 0)))
          for (const selector of ['.composer textarea', 'button[aria-keyshortcuts="Escape"]']) if (!(await hit(page, selector))) found.push(`${each.name}: ${selector} is not in view with nothing scrolled`)
        }
      }
      expect(found).toEqual([])
    })
  }
}
