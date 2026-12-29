import { Notification } from 'electron'
import type { Note } from './notices'

const MAX_BODY = 240
/** Without a reference, a click on a notification does nothing after some time. */
const MAX_OPEN = 20
const open = new Set<Notification>()

/** Shows a notification of the system. `click`: the user selected it. */
export function notify({ title, body }: Pick<Note, 'title' | 'body'>, click: () => void): void {
  if (!Notification.isSupported()) return
  const n = new Notification({ title, body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY - 1)}…` : body })
  open.add(n)
  for (const old of [...open].slice(0, -MAX_OPEN)) open.delete(old)
  n.on('click', () => {
    open.delete(n)
    click()
  })
  n.show()
}
