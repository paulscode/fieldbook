import { defineConfig } from 'vitest/config'

// Integration tests: they start the pinned dsh and talk to an Outcrop test server, so they are slow, and each file
// is skipped with a message unless FIELDBOOK_DSH_ROOT, FIELDBOOK_TEST_SERVER and FIELDBOOK_TEST_TOKEN_FILE are set.
// Files run one at a time: each starts dsh processes of its own.
export default defineConfig({
  test: {
    include: ['**/test/integration/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
})
