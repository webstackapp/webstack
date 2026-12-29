import { expect, it } from 'vitest'
import { ago, bytes, percent } from '@shared/format'

it('formats sizes, times and percentages', () => {
  expect([0, 999, 74_400_000, 1_250_000_000].map(bytes)).toEqual(['0 kB', '1 kB', '74 MB', '1.3 GB'])
  const now = Date.parse('2026-12-10T12:00:00Z')
  expect(['2026-12-10T11:59:30Z', '2026-12-10T09:59:00Z', '2026-12-01T12:00:00Z'].map((t) => ago(t, now))).toEqual(['now', '2 hours ago', '9 days ago'])
  expect([percent(1, 3), percent(5, 0), percent(9, 3)]).toEqual([33, 0, 100])
})
