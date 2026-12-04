import { configDefaults, defineConfig } from 'vitest/config'

// Unit tests only: nothing here starts dsh or needs a server. The integration tests (any test/integration folder)
// have their own config in test/.
export default defineConfig({
  test: {
    include: ['shared/test/**/*.test.ts', 'setup/cli/test/**/*.test.ts', 'extension/test/unit/**/*.test.ts', 'extension/test/webview/**/*.test.ts', 'test/eval/**/*.test.ts', 'test/ci/**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/test/integration/**'],
    environment: 'node',
  },
})
