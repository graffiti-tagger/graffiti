import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: [
      'src/__tests__/watcher.test.ts',
      'src/pipeline/__tests__/coverart.test.ts',
    ],
  },
})
