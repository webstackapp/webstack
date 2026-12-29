import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import './tests/helpers/clean-env'

export default defineConfig({
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    // Windows can scan a new program for many seconds before it starts, and hooks start new programs.
    hookTimeout: 60_000,
  },
})
