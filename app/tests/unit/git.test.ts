import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repositoryName, webAddress, withoutPassword, type GitRun, type GitState } from '@shared/git'
import { Git } from '../../src/main/git/git'
import { needsAnswer, Output, parseStatus } from '../../src/main/git/parse'
import { cloneCommand, Repositories } from '../../src/main/git/repositories'
import { gitFolder, isCloned, parseConfig, readState } from '../../src/main/git/state'
import { ProjectRegistry } from '../../src/main/projects/registry'
import { DataFolder } from '../../src/main/storage/data-folder'
import { SettingsStore } from '../../src/main/storage/settings'

const windows = process.platform === 'win32'

describe('the addresses of a repository', () => {
  it('finds the web page', () => {
    for (const url of ['git@github.com:me/shop.git', 'ssh://git@github.com:22/me/shop.git', 'https://github.com/me/shop/']) {
      expect(webAddress(url)).toBe('https://github.com/me/shop')
    }
    expect(webAddress('https://me:secret@example.test/a/b.git')).toBe('https://example.test/a/b')
    expect(webAddress('http://git.test:3000/a/b.git')).toBe('http://git.test:3000/a/b')
    for (const url of ['/srv/git/shop.git', 'C:\\git\\shop', 'C:/git/shop', '../shop', 'work:me/shop', 'file:///srv/x', 'ssh://ssh.dev.azure.com/v3/o/p/r', 'javascript:alert(1)']) {
      expect(webAddress(url)).toBeNull()
    }
  })

  it('does not show a password', () => {
    expect(withoutPassword('https://me:secret@x.test/a')).toBe('https://x.test/a')
    expect(withoutPassword('https://token@x.test/a')).toBe('https://x.test/a')
    expect(withoutPassword('ssh://git@x.test/a')).toBe('ssh://git@x.test/a')
    expect(withoutPassword('git@x.test:a/b')).toBe('git@x.test:a/b')
  })

  it('proposes a folder', () => {
    for (const url of ['git@x.test:me/shop.git', 'https://x.test/me/shop/', 'shop', ' https://x.test/shop.git?a=b ', 'C:\\git\\shop']) expect(repositoryName(url)).toBe('shop')
    expect(repositoryName('')).toBe('')
  })
})

describe('the output of Git', () => {
  it('reads the status', () => {
    const text = '# branch.oid 1234567890\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n1 .M N... 1 1 1 a b f\n? new\n'
    expect(parseStatus(text)).toEqual({ branch: 'main', commit: '1234567', upstream: 'origin/main', ahead: 2, behind: 1, changes: 2 })
    expect(parseStatus('# branch.oid (initial)\n# branch.head (detached)\n')).toEqual({ branch: null, commit: null, upstream: null, ahead: null, behind: null, changes: 0 })
  })

  it('knows which filters are from the repository', () => {
    const global = 'global\0filter.lfs.clean\ngit-lfs clean -- %f\0'
    const remote = 'local\0remote.up.stream.url\ngit@x.test:a/b\0'
    expect(parseConfig(global + remote)).toEqual({ remotes: new Map([['up.stream', 'git@x.test:a/b']]), filters: false })
    expect(parseConfig(`${global}local\0filter.x.clean\nrm\0`).filters).toBe(true)
  })

  it('replaces the lines of the progress', () => {
    const out = new Output()
    for (const part of ['Cloning into...\nReceiving:  10%\rReceiv', 'ing: 100%\rReceiving: done\r', '\nnext\r\n']) out.write(part)
    expect(out.text).toBe('Cloning into...\nReceiving: done\nnext')
  })

  it('knows when Git needs an answer', () => {
    expect(needsAnswer("fatal: could not read Username for 'https://x.test': terminal prompts disabled")).toBe(true)
    expect(needsAnswer('git@x.test: Permission denied (publickey).')).toBe(true)
    expect(needsAnswer("fatal: credential helper 'manager' told us to quit")).toBe(true)
    expect(needsAnswer("fatal: repository '/x' does not exist")).toBe(false)
  })
})

describe('with the Git of this computer', () => {
  let dir: string
  let home: string
  let git: Git
  const sh = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
  const env = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: undefined })
  const commit = async (root: string, name: string): Promise<void> => {
    await writeFile(join(root, name), name)
    sh(root, 'add', '.')
    sh(root, 'commit', '-qm', name)
  }
  /** A repository with one commit, and a copy that has it as `origin`. */
  async function pair(): Promise<{ origin: string; root: string }> {
    const [origin, root] = [join(dir, 'origin'), join(dir, 'my site')]
    await mkdir(origin)
    sh(origin, 'init', '-q')
    await commit(origin, 'a')
    sh(dir, 'clone', '-q', origin, root)
    return { origin, root }
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ws-git-')))
    home = join(dir, 'home')
    await mkdir(home)
    git = new Git({ platform: process.platform, env: env(), home })
  })
  afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }))

  it('sees the end of a clone in the terminal', async () => {
    const { root } = await pair()
    expect(await isCloned(root)).toBe(true)
    const file = (name: string): string => join(root, '.git', name)
    // Git writes the files, then gives the index its name.
    await rename(file('index'), file('index.lock'))
    expect(await isCloned(root)).toBe(false)
    const [empty, copy] = [join(dir, 'empty'), join(dir, 'copy')]
    sh(dir, 'init', '-q', empty)
    expect(await isCloned(empty)).toBe(false)
    sh(dir, 'clone', '-q', empty, copy)
    expect(await isCloned(copy)).toBe(true)
    expect(await isCloned(join(dir, 'gone'))).toBe(false)
  })

  it('reads the state (GIT-4)', async () => {
    const { origin, root } = await pair()
    await commit(origin, 'b')
    await commit(root, 'c')
    sh(root, 'fetch', '-q')
    await writeFile(join(root, 'new'), '')
    expect(await readState(git, root)).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 1, behind: 1, changes: 1, remote: { name: 'origin', url: origin, web: null }, problem: null })
    sh(root, 'checkout', '-q', '--detach')
    expect(await readState(git, root)).toMatchObject({ branch: null, commit: sh(root, 'rev-parse', 'HEAD').slice(0, 7) })
    sh(root, 'worktree', 'add', '-q', join(dir, 'tree'))
    expect(await gitFolder(join(dir, 'tree'))).toBe(join(root, '.git', 'worktrees', 'tree'))
    expect(await readState(git, join(dir, 'tree'))).toMatchObject({ branch: 'tree', changes: 0 })
    // A folder in a repository is not the repository.
    await mkdir(join(root, 'sub'))
    expect(await readState(git, join(root, 'sub'))).toBeNull()
    await writeFile(join(root, '.git', 'config'), 'not valid')
    expect((await readState(git, root))!.problem).toMatch(/bad config/)
  })

  it.skipIf(windows)('starts no program of the repository', async () => {
    // Without a different `git` that a test computer has on PATH.
    const PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
    git = new Git({ platform: process.platform, env: { ...env(), PATH }, home })
    const { root } = await pair()
    const ran = join(dir, 'ran')
    const program = join(dir, 'program')
    await writeFile(program, `#!/bin/sh\necho x >>'${ran}'\ncat\n`)
    await chmod(program, 0o755)
    await mkdir(join(root, '.git', 'hooks'), { recursive: true })
    await writeFile(join(root, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\necho x >>'${ran}'\n`, { mode: 0o755 })
    sh(root, 'config', 'core.fsmonitor', program)
    // The time of the file changes, but not its content.
    await writeFile(join(root, 'a'), 'a')
    expect(await readState(git, root)).toMatchObject({ changes: 0 })
    expect(existsSync(ran)).toBe(false)
    sh(root, 'config', '--unset', 'core.fsmonitor')
    await writeFile(join(root, '.git', 'info', 'attributes'), '* filter=x\n')
    sh(root, 'config', 'filter.x.clean', program)
    await writeFile(join(root, 'a'), 'b')
    expect(await readState(git, root)).toMatchObject({ branch: 'main', ahead: 0, changes: null })
    expect(existsSync(ran)).toBe(false)
    // The test is good only if Git usually runs it.
    execFileSync('git', ['status'], { cwd: root, env: { ...env(), PATH } })
    expect(existsSync(ran)).toBe(true)
  })

  describe('the projects', () => {
    let projects: ProjectRegistry
    let repos: Repositories
    beforeEach(async () => {
      const data = new DataFolder(join(dir, 'data'))
      await mkdir(data.path)
      projects = await ProjectRegistry.open(data, await SettingsStore.open(data))
      repos = new Repositories({ git, projects, platform: process.platform, environment: () => Promise.resolve({ path: [], env: { WS_HOOK: 'project' } }) })
    })
    afterEach(() => repos.close())
    const add = async (root: string): Promise<void> => void (await projects.create({ name: 'Site', root, mode: 'static' }))
    const until = async <T>(read: () => T | undefined | false | null): Promise<T> => {
      for (let i = 0; i < 200; i++) {
        const value = read()
        if (value) return value
        await new Promise((r) => setTimeout(r, 50))
      }
      throw new Error(`It did not occur: ${JSON.stringify(repos.view())}`)
    }
    const site = (): GitState | undefined => repos.view().states[0]
    const ended = (): Promise<GitRun> => until(() => (site()?.run?.state !== 'running' ? site()?.run : null))

    it('fetches, pulls and pushes (GIT-6)', async () => {
      const { origin, root } = await pair()
      sh(origin, 'config', 'receive.denyCurrentBranch', 'ignore')
      await add(root)
      await until(() => site()?.branch)
      await commit(origin, 'b')
      repos.start('site', 'fetch')
      expect(() => repos.start('site', 'pull')).toThrow(/runs now/)
      expect(await ended()).toMatchObject({ state: 'done', command: 'git fetch' })
      expect(site()).toMatchObject({ behind: 1 })
      repos.start('site', 'pull')
      expect((await ended()).output).toContain('Fast-forward')
      expect(site()).toMatchObject({ behind: 0, ahead: 0 })
      await commit(root, 'c')
      // GIT-5: the app sees a change of the repository.
      await until(() => site()?.ahead === 1)
      await writeFile(join(root, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "hook $WS_HOOK" >&2\n', { mode: 0o755 })
      repos.start('site', 'push')
      expect(await ended()).toMatchObject({ state: 'done', output: expect.stringContaining('hook project') as string })
      expect(site()).toMatchObject({ ahead: 0 })
      await projects.remove('site')
      await until(() => repos.view().states.length === 0)
    }, 30_000)

    it('sees a new file only after it reads the state again', async () => {
      const root = join(dir, 'site')
      await mkdir(root)
      await add(root)
      await repos.init('site')
      let changes = 0
      repos.on('change', () => changes++)
      await repos.refreshOne('site')
      expect(changes).toBe(0)
      await writeFile(join(root, 'new.txt'), 'new')
      await repos.refreshOne('site')
      expect(site()?.changes).toBe(1)
      expect(changes).toBe(1)
    })

    it('makes a repository in a new folder (PRJ-14)', async () => {
      await mkdir(join(dir, 'new'))
      await add(join(dir, 'new'))
      await repos.init('site')
      expect(site()).toMatchObject({ commit: null, problem: null, changes: 0 })
    })

    it('clones, and tells why it cannot (GIT-2, GIT-3)', async () => {
      const { origin } = await pair()
      sh(origin, 'branch', 'dev')
      const runs: GitRun[] = []
      repos.on('clone', (run) => runs.push(run))
      const root = join(dir, 'projects', 'shop')
      expect(await repos.clone({ url: origin, branch: 'dev', root })).toMatchObject({ state: 'done', needs_answer: false })
      expect(sh(root, 'branch', '--show-current').trim()).toBe('dev')
      expect(runs[0]).toMatchObject({ state: 'running', action: 'clone' })
      await expect(repos.clone({ url: origin, branch: null, root })).rejects.toThrow(/not empty/)
      const other = join(dir, 'projects', 'other')
      const failed = await repos.clone({ url: join(dir, 'gone'), branch: null, root: other })
      expect(failed).toMatchObject({ state: 'failed', needs_answer: false, output: expect.stringMatching(/does not (exist|appear to be a git repository)/) as string })
      expect(existsSync(other)).toBe(false)
      // An address is never an option.
      expect(cloneCommand({ url: '--upload-pack=x', branch: null, root: '/r' })).toEqual(['git', 'clone', '--', '--upload-pack=x', '/r'])
    }, 30_000)

    it('fails at once if the server wants a password, and stops when the user cancels', async () => {
      let answer = true
      const server: Server = createServer((_q, r) => void (answer && r.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end()))
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`
      try {
        // The proxy of a test computer does not know this server.
        await writeFile(join(home, '.gitconfig'), `[http "${url}"]\n\tproxy =\n`)
        const root = join(dir, 'p', 'x')
        expect(await repos.clone({ url, branch: null, root })).toMatchObject({ state: 'failed', needs_answer: true })
        answer = false
        const clone = repos.clone({ url, branch: null, root })
        await expect(repos.clone({ url, branch: null, root: join(dir, 'y') })).rejects.toThrow(/clones a repository now/)
        await new Promise((r) => setTimeout(r, 500))
        repos.cancelClone()
        expect(await clone).toMatchObject({ state: 'failed', needs_answer: false, output: expect.stringContaining('Cancelled.') as string })
        expect(existsSync(root)).toBe(false)
      } finally {
        server.closeAllConnections()
        server.close()
      }
    }, 30_000)

    it.skipIf(windows)('gives SSH no way to ask', async () => {
      const ssh = join(dir, 'ssh.sh')
      await writeFile(ssh, `#!/bin/sh\necho "$@|$SSH_ASKPASS_REQUIRE" >'${join(dir, 'args')}'\nif (exec </dev/tty) 2>/dev/null; then echo tty >>'${join(dir, 'args')}'; fi\necho 'Host key verification failed.' >&2\nexit 255\n`, { mode: 0o755 })
      await writeFile(join(home, '.gitconfig'), `[core]\n\tsshCommand = ${ssh} -x\n`)
      const run = await repos.clone({ url: 'git@x.test:a/b.git', branch: null, root: join(dir, 'b') })
      expect(run).toMatchObject({ state: 'failed', needs_answer: true, command: `git clone -- git@x.test:a/b.git ${join(dir, 'b')}` })
      const args = await readFile(join(dir, 'args'), 'utf8')
      expect(args).toMatch(/^-x -o BatchMode=yes .*\|never\n$/)
    })
  })
})
