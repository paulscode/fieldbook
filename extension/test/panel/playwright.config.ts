// The panel in a headless browser (npm run test:panel --workspace extension): each fixture's state drawn, with its
// words checked and screenshots in light, dark and high contrast at two widths; axe, the keyboard, the live regions,
// the page's security, and what the model could try through the panel. Chromium
// is Playwright's own (PLAYWRIGHT_BROWSERS_PATH says where it is cached); nothing is opened on the display.
import { join } from 'node:path'
import { defineConfig } from '@playwright/test'

const OUT = process.env['FIELDBOOK_PANEL_OUT'] ?? join(__dirname, '..', '..', 'out', 'panel-test')

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  globalSetup: './setup.ts',
  outputDir: join(OUT, 'results'),
  fullyParallel: true,
  workers: process.env['CI'] === undefined ? 4 : 2,
  timeout: 30_000,
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    headless: true,
    locale: 'en-US',
    timezoneId: 'UTC',
    deviceScaleFactor: 1,
    trace: 'off',
  },
})
