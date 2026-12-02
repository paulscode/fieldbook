import { defineConfig } from 'vitest/config'

// Unit tests only: nothing here starts dsh or needs a server. The integration tests have their own config in test/.
export default defineConfig({
  test: {
    include: ['shared/test/**/*.test.ts', 'setup/cli/test/**/*.test.ts', 'extension/test/unit/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/test/integration/**'],
    environment: 'node',
  },
})
