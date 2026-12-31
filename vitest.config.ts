import { defineConfig } from 'vitest/config'

// Separate from vite.config.ts, whose Solid plugin the Worker tests do not need.
export default defineConfig({
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
})
