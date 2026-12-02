import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'

// The integration tests: `npm run test:integration`, never `npm test`. They run real programs of this computer: the
// pinned dsh when FIELDBOOK_DSH_ROOT names its install folder, an Outcrop test server when FIELDBOOK_TEST_SERVER and
// FIELDBOOK_TEST_TOKEN_FILE name one, and bwrap when it works here. Each skips, saying why, when what it needs is
// not there. test/README.md lists the variables.
export default defineConfig({
  test: {
    root: fileURLToPath(new URL('..', import.meta.url)),
    include: ['**/test/integration/**/*.test.ts'],
    exclude: [...configDefaults.exclude],
    environment: 'node',
    testTimeout: 60_000,
  },
})
