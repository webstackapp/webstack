/// <reference types="vite/client" />
import type { WebstackApi } from '@shared/ipc'

declare global {
  interface Window {
    webstack: WebstackApi
  }
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<object, object, unknown>
  export default component
}
