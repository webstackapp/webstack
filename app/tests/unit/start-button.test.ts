import { afterEach, expect, it } from 'vitest'
import { START_HEADERS } from '../../src/main/config/types'
import { StartButton } from '../../src/main/runtime/start-button'

let button: StartButton
afterEach(() => button.close())

const press = async (start: () => Promise<void>, wait: number) => {
  button = new StartButton(start, wait)
  await button.listen()
  const { port, key } = button.target!
  const origin = `http://127.0.0.1:${port}`
  const headers = { origin, referer: `${origin}/a?b=1`, [START_HEADERS.project]: 'shop', [START_HEADERS.key]: key }
  const res = await fetch(`${origin}/.webstack/start`, { method: 'POST', redirect: 'manual', headers })
  return { status: res.status, location: res.headers.get('location')?.replace(origin, '') }
}

it('answers after a quick start, and shows a quick failure', async () => {
  expect(await press(() => Promise.resolve(), 60_000)).toEqual({ status: 303, location: '/a?b=1' })
  button.close()
  expect((await press(() => Promise.reject(new Error('no')), 60_000)).status).toBe(500)
})

it('does not keep the browser on the page of a stopped project during a slow start', async () => {
  let fail = (): void => undefined
  const slow = new Promise<void>((_, reject) => (fail = () => reject(new Error('later'))))
  expect(await press(() => slow, 10)).toEqual({ status: 303, location: '/a?b=1' })
  // A failure after the answer must not be an unhandled rejection.
  fail()
  await new Promise((resolve) => setTimeout(resolve, 10))
})
