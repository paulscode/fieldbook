// Every state of the fixtures (PLAN §4.4, §4.5 and §4.12), drawn: what it says (the status line, a blocker's title
// and text, each notice), a screenshot of each in light, dark and high contrast, at a narrow side bar's width and a
// wide one's; axe finds nothing; nothing overflows sideways; the page asks for nothing but its own files, and breaks
// none of its policy.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { statusWords } from '../../src/webview/view.ts'
import { FIXTURES } from './fixtures.ts'
import { openPanel, settle, SHOTS, WIDTHS } from './harness.ts'
import { THEMES } from './themes.ts'

mkdirSync(SHOTS, { recursive: true })

/** axe, with WCAG 2.2 A and AA and its best practices: no finding of any impact is allowed. */
export async function axe(page: Page): Promise<string[]> {
  // axe would fetch the style sheets again (its preload), which the page's policy rightly refuses: it is told not to.
  const results = await new AxeBuilder({ page }).options({ preload: false }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze()
  return results.violations.map((violation) => `${violation.id} (${violation.impact ?? 'no impact'}): ${violation.help}: ${violation.nodes.slice(0, 4).map((node) => `${node.target.join(' ')} ${node.failureSummary ?? ''}`.replace(/\s+/g, ' ')).join(' | ')}`)
}

for (const theme of THEMES) {
  for (const size of WIDTHS) {
    test.describe(`${theme.name}, ${size.name}`, () => {
      test.use({ viewport: { width: size.width, height: size.height } })
      for (const each of FIXTURES) {
        test(`${each.name}: ${each.about}`, async ({ page }) => {
          const panel = await openPanel(page, theme)
          await panel.state(each.state)
          await settle(page)
          // What it says, as the host wrote it.
          const blocker = each.state.blocker
          if (blocker !== undefined) {
            await expect(page.locator('.blocker-text h1')).toHaveText(blocker.title)
            await expect(page.locator('.blocker-text p')).toHaveText(blocker.text)
          } else {
            if (each.state.status !== undefined) await expect(page.locator('.status-text')).toContainText(statusWords(each.state.status.text))
            const notices = page.locator('.panel-notices > .notice')
            await expect(notices).toHaveCount(each.state.notices.length)
            for (const [index, notice] of each.state.notices.entries()) await expect(notices.nth(index)).toContainText(notice.text)
          }
          await page.screenshot({ path: join(SHOTS, `${each.name}--${theme.name}--${size.name}.png`) })
          expect(await axe(page)).toEqual([])
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
          expect(overflow, 'how far the page scrolls sideways').toBeLessThanOrEqual(0)
          expect(panel.refused).toEqual([])
          expect(await panel.violations()).toEqual([])
        })
      }
    })
  }
}

/** Every card opened, every fold unfolded: what is inside them, checked the same way. */
for (const theme of THEMES) {
  test.describe(`${theme.name}, opened`, () => {
    test.use({ viewport: { width: 300, height: 2400 } })
    for (const name of ['done', 'thinking-open', 'running-tool', 'approval-protected-file', 'turn-errors', 'retrying', 'web-tools']) {
      test(`${name}, every card open`, async ({ page }) => {
        const panel = await openPanel(page, theme)
        const each = FIXTURES.find((fixture) => fixture.name === name)
        if (each === undefined) throw new Error(name)
        await panel.state(each.state)
        await settle(page)
        // Open the outer cards first, then what they hold, until nothing is left closed.
        const closed = page.locator('button.tool-line[aria-expanded="false"], details:not([open]) > summary')
        for (let opened = 0; opened < 50 && (await closed.count()) > 0; opened += 1) await closed.first().click()
        expect(await closed.count()).toBe(0)
        await settle(page)
        await page.screenshot({ path: join(SHOTS, `${name}-opened--${theme.name}--narrow.png`) })
        expect(await axe(page)).toEqual([])
        expect(await panel.violations()).toEqual([])
      })
    }
  })
}
