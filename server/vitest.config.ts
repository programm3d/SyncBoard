import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { testTimeout: 20000, hookTimeout: 30000, silent: 'passed-only', env: { JWT_SECRET: 'test-secret' } },
});
