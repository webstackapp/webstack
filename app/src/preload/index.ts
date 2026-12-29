// The only bridge between the renderer and the core (NFR-6).
// The renderer has no Node access. It can only call the channels in IPC_CHANNELS.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { isIpcChannel, isIpcEvent, type WebstackApi } from '@shared/ipc'

const api: WebstackApi = {
  invoke(channel, ...args) {
    if (!isIpcChannel(channel)) return Promise.reject(new Error(`unknown channel: ${String(channel)}`))
    return ipcRenderer.invoke(channel, ...args)
  },
  on(event, listener) {
    if (!isIpcEvent(event)) throw new Error(`unknown event: ${String(event)}`)
    // The renderer must not get the IPC event object.
    const forward = (_e: IpcRendererEvent, value: Parameters<typeof listener>[0]): void => listener(value)
    ipcRenderer.on(event, forward)
    return () => void ipcRenderer.off(event, forward)
  },
}

contextBridge.exposeInMainWorld('webstack', api)
