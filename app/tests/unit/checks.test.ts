import { describe, expect, it } from 'vitest'
import type { Leftover } from '@shared/rpc/Leftover'
import { Checks, type ChecksOptions } from '../../src/main/system/checks'

const FOUND = { editor: { state: 'found', name: 'Zed' }, terminal: { state: 'none', name: null } } as const
const nginx: Leftover = { pid: 7, program: 'nginx' }

function checks(o: { git?: string | null; version?: () => Promise<string>; answer?: Leftover[] | Error }) {
  const calls: unknown[] = []
  const options = {
    apps: { check: () => Promise.resolve(FOUND) },
    git: { program: () => Promise.resolve(o.git ?? null), version: o.version ?? (() => Promise.resolve('2.47.1')) },
    builds: { servers: () => ['/builds/nginx'] },
    companion: {
      call: (method: string, params: unknown) => {
        calls.push([method, params])
        return o.answer instanceof Error ? Promise.reject(o.answer) : Promise.resolve({ processes: o.answer ?? [] })
      },
    },
  } as unknown as ChecksOptions
  return { checks: new Checks(options), calls }
}

describe('Checks (LOG-6)', () => {
  it('reads Git, the applications and the leftovers', async () => {
    const { checks: c, calls } = checks({ git: '/usr/bin/git', answer: [nginx] })
    expect(await c.read()).toEqual({ git: { path: '/usr/bin/git', version: '2.47.1' }, ...FOUND, leftovers: [nginx] })
    expect(calls).toEqual([['proc.leftovers', { programs: ['/builds/nginx'] }]])
  })

  it('continues if a part does not answer', async () => {
    expect(await checks({}).checks.read()).toMatchObject({ git: null, leftovers: [] })
    const broken = checks({ git: '/usr/bin/git', version: () => Promise.reject(new Error('x')), answer: new Error('no companion') })
    expect(await broken.checks.read()).toMatchObject({ git: null, leftovers: null })
  })

  it('names the leftovers that do not stop', async () => {
    await expect(checks({ answer: [nginx] }).checks.stopLeftovers()).rejects.toThrow('nginx (process 7)')
    await expect(checks({}).checks.stopLeftovers()).resolves.toBeUndefined()
  })
})
