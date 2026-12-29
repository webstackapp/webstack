import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MoveView } from '@shared/storage'
import { FolderMove } from '../../src/main/desktop/move'
import { DataFolder } from '../../src/main/storage/data-folder'
import { DataFolderChoice, type ChoiceOptions } from '../../src/main/storage/data-folder-choice'
import { DataMove, type DataMoveOptions } from '../../src/main/storage/data-move'
import * as disk from '../../src/main/storage/disk'
import { COMPANION } from '../helpers/programs'

vi.mock('electron', () => ({ app: {}, ipcMain: {}, powerSaveBlocker: {}, shell: {} }))

let dir: string
let old: string
let target: string
const file = (...path: string[]): string => join(dir, ...path)
const write = async (path: string, text = ''): Promise<void> => {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, text)
}
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ws m-')))
  old = file('old')
  target = file('disk/new')
  await write(join(old, 'settings.json'), '{"schema":1}')
  await write(join(old, 'data/mysql-1/table'), 'rows')
  await write(file('profile/data-folder.json'), JSON.stringify({ schema: 1, path: old }))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true, maxRetries: 10 })
})

const choice = (env: NodeJS.ProcessEnv = {}, more: Partial<ChoiceOptions> = {}): DataFolderChoice =>
  new DataFolderChoice({ env, platform: process.platform, home: file('home'), profile: file('profile'), companion: COMPANION ?? 'missing', app: null, user: 'dev', ...more })
const saved = async (): Promise<unknown> => JSON.parse(await readFile(file('profile/data-folder.json'), 'utf8'))

function mover(more: Partial<DataMoveOptions> = {}) {
  const restart = vi.fn()
  const commandPath = { status: vi.fn(() => Promise.resolve({ state: 'on' as const, files: [], before: [] })), install: vi.fn(() => Promise.resolve()), remove: vi.fn(() => Promise.resolve()) }
  const move = new DataMove({
    choice: choice(), data: new DataFolder(old), runtimes: { downloads: () => [] }, checks: { leftovers: () => Promise.resolve([]) }, commandPath, restart, log: () => undefined, ...more,
  })
  return { move, restart, commandPath }
}

describe('DataMove', () => {
  it('tells what a move does', async () => {
    await write(join(old, 'downloads/a.part'), 'x'.repeat(1000))
    const plan = await mover().move.check(target)
    // The settings are not a part of the sizes, and the downloads do not move.
    expect(plan).toMatchObject({ path: target, size: 4, enough: true })
    vi.spyOn(disk, 'freeSpace').mockResolvedValue(1000)
    expect(await mover().move.check(target)).toMatchObject({ free: 1000 })
    expect(existsSync(target)).toBe(false)
    expect(await readdir(old)).not.toContain('.clone-test')
  })

  it('refuses a move that is not safe', async () => {
    await expect(mover({ choice: choice({ WEBSTACK_DATA: old }) }).move.start(target)).rejects.toThrow('WEBSTACK_DATA')
    await expect(mover({ checks: { leftovers: () => Promise.resolve([{ pid: 1, program: 'mysqld' }]) } }).move.start(target)).rejects.toThrow('mysqld')
    await write(join(target, 'settings.json'), '{"schema":1}')
    await expect(mover().move.start(target)).rejects.toThrow('already has data')
    await expect(mover().move.start(join(old, 'data'))).rejects.toThrow('uses now')
    expect(await saved()).toEqual({ schema: 1, path: old })
  })

  it('starts the move at the next start of the app', async () => {
    const { move, restart, commandPath } = mover()
    await move.start(target)
    expect(restart).toHaveBeenCalled()
    expect(commandPath.remove).toHaveBeenCalled()
    // The app still runs, and uses the old folder.
    expect(await choice().pendingMove()).toBeNull()
    await move.save()
    expect(await choice().pendingMove()).toEqual({ from: old, to: target, commands: true })
    expect(await choice({ WEBSTACK_DATA: old }).pendingMove()).toBeNull()
    // The companion reads this path.
    expect(await saved()).toMatchObject({ path: old })
  })

  it('leaves no trace if the app does not quit', async () => {
    const { move, commandPath } = mover()
    await move.start(target)
    await move.cancel()
    await move.save()
    expect(commandPath.install).toHaveBeenCalled()
    expect(existsSync(target)).toBe(false)
    expect(await saved()).toEqual({ schema: 1, path: old })
  })

  it('does not lose the commands if it cannot remove them', async () => {
    const { move, restart, commandPath } = mover()
    commandPath.remove.mockRejectedValue(new Error('no'))
    await expect(move.start(target)).rejects.toThrow('no')
    expect(restart).not.toHaveBeenCalled()
    expect(existsSync(target)).toBe(false)
  })

  it.skipIf(!COMPANION)('deletes the old folder when the app works with the new one', async () => {
    const { move, commandPath } = mover({ data: new DataFolder(target) })
    await write(join(target, 'settings.json'), '{"schema":1}')
    await write(join(old, 'notes.txt'))
    await choice().completeMove({ from: old, to: target, commands: true })
    expect(await move.old()).toBe(old)
    await Promise.all([move.finish(COMPANION!), move.finish(COMPANION!)])
    expect(commandPath.install).toHaveBeenCalledTimes(1)
    expect(await readdir(old)).toEqual(['notes.txt'])
    expect(await move.old()).toBeNull()
    expect(await saved()).toEqual({ schema: 1, path: target })
  })

  it('tries again at the next start if the old folder is still there', async () => {
    const { move } = mover({ data: new DataFolder(target) })
    await choice().completeMove({ from: old, to: target, commands: false })
    await expect(move.finish('missing')).rejects.toThrow()
    expect(await move.old()).toBe(old)
    // Its disk is not connected.
    await choice().completeMove({ from: file('gone/old'), to: target, commands: false })
    await move.finish('missing')
    expect(await move.old()).toBe(file('gone/old'))
    // The user deleted it.
    await choice().completeMove({ from: file('gone'), to: target, commands: false })
    await move.finish('missing')
    expect(await move.old()).toBeNull()
  })

  it('never deletes the folder in use', async () => {
    const { move } = mover()
    await choice().completeMove({ from: old, to: old, commands: false })
    await move.finish('missing')
    expect(existsSync(join(old, 'settings.json'))).toBe(true)
  })
})

describe.skipIf(!COMPANION)('FolderMove', () => {
  const pending = async () => {
    await mover().move.start(target)
    return { from: old, to: target, commands: true }
  }
  const start = async (companion = COMPANION!) => {
    const move = new FolderMove(choice(), await pending(), companion)
    const states: MoveView['state'][] = []
    move.on('change', (v) => states.push(v.state))
    return { move, states, failed: () => vi.waitFor(() => expect(move.view.state).toBe('failed'), 10_000) }
  }

  it('copies the data, and uses the copy', async () => {
    const { move } = await start()
    expect(await move.run()).toBe('moved')
    expect(await saved()).toEqual({ schema: 1, path: target, rest: { folder: old, commands: true } })
    expect((await readdir(target)).sort()).toEqual(['data', 'settings.json'])
    expect((await choice().open()).path).toBe(target)
    expect(existsSync(join(old, 'data/mysql-1/table'))).toBe(true)
  })

  it('waits for the disk after an error', async () => {
    const { move, failed } = await start()
    await rename(file('disk'), file('away'))
    const end = move.run()
    await failed()
    expect(move.view.error).toContain('connect the disk')
    expect(existsSync(file('disk'))).toBe(false)
    await rename(file('away'), file('disk'))
    move.retry()
    expect(await end).toBe('moved')
  })

  it('keeps the old folder if the user wants it', async () => {
    const { move, failed } = await start('missing')
    const end = move.run()
    await failed()
    move.cancel()
    expect(await end).toBe('kept')
    expect(existsSync(target)).toBe(false)
    // The commands come back when the companion runs.
    expect(await saved()).toEqual({ schema: 1, path: old, rest: { folder: null, commands: true } })
    expect(await mover().move.old()).toBeNull()
  })

  it('accepts the same folder again after a cancel without the disk', async () => {
    const { move, failed } = await start()
    await rename(file('disk'), file('away'))
    const end = move.run()
    await failed()
    move.cancel()
    expect(await end).toBe('kept')
    await rename(file('away'), file('disk'))
    expect(await readdir(target)).not.toEqual([])
    await mover().move.start(target)
  })

  it('cancels a copy, and leaves no part of it', async () => {
    const { move, states } = await start()
    const end = move.run()
    move.cancel()
    expect(await end).toBe('kept')
    expect(states).toContain('stops')
    expect(existsSync(target)).toBe(false)
    expect(existsSync(join(old, 'data/mysql-1/table'))).toBe(true)
  })

  it('continues at the next start after a quit', async () => {
    const { move } = await start()
    await choice().saveMove(await pending())
    const end = move.run()
    move.quit()
    expect(await end).toBe('quit')
    const next = await choice().pendingMove()
    expect(await new FolderMove(choice(), next!, COMPANION!).run()).toBe('moved')
  })
})
