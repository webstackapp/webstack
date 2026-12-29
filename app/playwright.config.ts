import { defineConfig } from '@playwright/test'
import './tests/helpers/clean-env'

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  reporter: process.env.CI ? 'github' : 'list',
})
