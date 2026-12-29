import { describe, expect, it } from 'vitest'
import { missingBuilds, type Needs, type RuntimeLine, type RuntimePackage } from '@shared/runtimes'

describe('builds that a project still needs (PRJ-15)', () => {
  const line = (name: string, installed = false): RuntimeLine => {
    const build = { version: `${name}.1`, revision: 1, size: 10 }
    return { line: name, status: 'active', eol: null, reason: null, newest: build, installed: installed ? build : null, update: false, used_by: [], restarts: [], needs: [] }
  }
  const pkg = (id: string, lines: RuntimeLine[], required = false): RuntimePackage => ({ id, kind: 'runtime', name: id, required, lines })
  const packages = [
    pkg('php', [line('8.5'), line('8.4', true)]),
    pkg('node', [line('24'), line('22')]),
    pkg('pnpm', [line('11'), line('10')]),
    pkg('composer', [line('2')]),
    pkg('nginx', [line('1.30', true)]),
    pkg('apache', [line('2.4')]),
    pkg('caddy', [line('2.11')], true),
    pkg('mysql', [line('9.7'), line('8.4')]),
    pkg('mailpit', [line('1')]),
  ]
  const names = (project: Needs): string[] => missingBuilds(packages, project).map((m) => `${m.package} ${m.line}`)

  it('PHP on an installed server', () => {
    expect(names({ php: { line: '8.4' }, node: null, server: 'nginx' })).toEqual(['composer 2', 'caddy 2.11'])
    expect(names({ php: { line: '8.5' }, node: null, server: 'apache' })).toEqual(['php 8.5', 'composer 2', 'apache 2.4', 'caddy 2.11'])
  })
  it('services, also two versions of one', () => {
    const mysql = (l: string) => ({ package: 'mysql', line: l })
    const project = { php: null, node: null, server: 'nginx' }
    expect(names({ ...project, services: [mysql('8.4'), { package: 'mailpit', line: null }] })).toEqual(['caddy 2.11', 'mysql 8.4', 'mailpit 1'])
    expect(names({ ...project, services: [mysql('8.4'), mysql('9.7')] })).toEqual(['caddy 2.11', 'mysql 9.7', 'mysql 8.4'])
  })
  it('Node with a package manager that works with the version', () => {
    expect(names({ php: null, node: { line: '20', pm: 'pnpm', pm_line: null }, server: 'nginx' })).toEqual(['pnpm 10', 'caddy 2.11'])
    expect(names({ php: null, node: { line: '24', pm: 'npm', pm_line: null }, server: 'nginx' })).toEqual(['node 24', 'caddy 2.11'])
  })
  it('a tool that only a command uses', () => {
    const node = { line: '24', pm: 'npm' as const, pm_line: null }
    expect(names({ php: null, node, commands: [{ cmd: 'pnpx vite' }], server: 'nginx' })).toEqual(['node 24', 'pnpm 11', 'caddy 2.11'])
  })
})
