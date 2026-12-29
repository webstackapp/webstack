import type { IpcChannel, IpcInvokeMap } from '@shared/ipc'
import type { Result } from '@shared/result'
import { text } from './text'

/** Calls the core. The JSON copy removes Vue proxies, which cannot cross IPC. */
export function call<C extends IpcChannel>(channel: C, ...args: IpcInvokeMap[C]['args']): Promise<IpcInvokeMap[C]['result']> {
  return window.webstack.invoke(channel, ...(JSON.parse(JSON.stringify(args)) as typeof args))
}

/** Gives the error text of a call, or null when it worked. A thrown error is a defect, but the user must see it. */
export async function errorOf(work: Promise<Result<unknown>>): Promise<string | null> {
  try {
    const r = await work
    return r.ok ? null : r.error.message
  } catch (e) {
    return text.common.unexpected((e as Error).message)
  }
}
