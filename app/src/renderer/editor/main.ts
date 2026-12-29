import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import ui from '@nuxt/ui/vue-plugin'
import '../style.css'
import { followTheme } from '../theme'
import EditorWindow from './EditorWindow.vue'

followTheme()
// The buttons of Nuxt UI are links too, so they need a router. This window has one screen.
const router = createRouter({ history: createWebHashHistory(), routes: [{ path: '/', component: EditorWindow }] })
createApp(EditorWindow).use(router).use(ui).mount('#app')
