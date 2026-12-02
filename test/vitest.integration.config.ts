import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'

// The integration tests: `npm run test:integration`, never `npm test`. They run real programs of this computer: the
// pinned dsh (only `--dump-config`, which starts nothing and connects to nothing) when FIELDBOOK_DSH_ROOT names
// its install folder, and bwrap when it works here. Each skips, saying why, when its program is not available.
export default defineConfig({
  test: {
    root: fileURLToPath(new URL('..', import.meta.url)),
    include: ['**/test/integration/**/*.test.ts'],
    exclude: [...configDefaults.exclude],
    environment: 'node',
    testTimeout: 60_000,
  },
})
