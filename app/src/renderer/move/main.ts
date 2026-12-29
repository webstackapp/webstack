import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import ui from '@nuxt/ui/vue-plugin'
import '../style.css'
import { followTheme } from '../theme'
import MoveWindow from './MoveWindow.vue'

followTheme()
// The buttons of Nuxt UI are links too, so they need a router. This window has one screen.
const router = createRouter({ history: createWebHashHistory(), routes: [{ path: '/', component: MoveWindow }] })
createApp(MoveWindow).use(router).use(ui).mount('#app')
