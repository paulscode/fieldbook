// Every state of the fixtures (PLAN §4.4, §4.5 and §4.12), drawn: what it says (the status line, a blocker's title
// and text, each notice), a screenshot of each in light, dark and high contrast, at a narrow side bar's width and a
// wide one's; axe finds nothing; nothing overflows sideways; the page asks for nothing but its own files, and breaks
// none of its policy.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { statusWords } from '../../src/webview/view.ts'
import { FIXTURES } from './fixtures.ts'
import { axe, openPanel, settle, SHOTS, WIDTHS } from './harness.ts'
import { DARK, THEMES } from './themes.ts'

mkdirSync(SHOTS, { recursive: true })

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

/**
 * Zoomed to 200% (VS Code's own zoom, which the panel's page takes), a 300 px side bar is 150 px of the page's: every
 * fixture's state still reflows into it, with nothing to scroll sideways and no control cut at its edge (WCAG 1.4.10).
 */
test.describe('zoomed to 200%', () => {
  test.use({ viewport: { width: 150, height: 380 } })
  test('every state reflows into a 300 px side bar at 200%: nothing scrolls sideways, no control is cut', async ({ page }) => {
    const panel = await openPanel(page, DARK)
    const found: string[] = []
    for (const each of FIXTURES) {
      await panel.state(each.state)
      await settle(page)
      const cut = await page.evaluate(() => {
        const out: string[] = []
        const doc = document.documentElement
        if (doc.scrollWidth > doc.clientWidth) out.push(`the page scrolls sideways by ${doc.scrollWidth - doc.clientWidth} px`)
        for (const element of document.querySelectorAll<HTMLElement>('button, a, input, select, textarea, summary, [tabindex]')) {
          const box = element.getBoundingClientRect()
          if (box.width > 0 && (box.right > innerWidth + 1 || box.left < -1)) out.push(`${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 40)}" is cut at the edge`)
        }
        return out
      })
      found.push(...cut.map((line) => `${each.name}: ${line}`))
    }
    expect(found).toEqual([])
  })
})
