import { describe, expect, it } from 'vitest'
import { IPC_CHANNELS, isIpcChannel } from '@shared/ipc'

describe('isIpcChannel', () => {
  it('accepts every known channel', () => {
    for (const c of IPC_CHANNELS) expect(isIpcChannel(c)).toBe(true)
  })
  it('rejects unknown values', () => {
    expect(isIpcChannel('fs:read')).toBe(false)
    expect(isIpcChannel(42)).toBe(false)
  })
})
