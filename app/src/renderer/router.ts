import { createRouter, createWebHashHistory } from 'vue-router'
import HomeScreen from './screens/home/HomeScreen.vue'
import LogsScreen from './screens/logs/LogsScreen.vue'
import ProjectScreen from './screens/project/ProjectScreen.vue'
import RuntimesScreen from './screens/runtimes/RuntimesScreen.vue'
import ServicesScreen from './screens/services/ServicesScreen.vue'
import SettingsScreen from './screens/settings/SettingsScreen.vue'
import SetupScreen from './screens/setup/SetupScreen.vue'
import SystemScreen from './screens/system/SystemScreen.vue'

// Hash history: the packaged app loads index.html from a file URL.
export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'home', component: HomeScreen },
    { path: '/projects/:id/:tab?/:section?', name: 'project', component: ProjectScreen, props: true },
    { path: '/logs', name: 'logs', component: LogsScreen, props: (route) => ({ source: route.query.source }) },
    { path: '/runtimes', name: 'runtimes', component: RuntimesScreen, props: (route) => ({ start: route.query.tab }) },
    { path: '/services/:id?', name: 'services', component: ServicesScreen, props: true },
    { path: '/system', name: 'system', component: SystemScreen },
    { path: '/setup', name: 'setup', component: SetupScreen },
    { path: '/settings/:section?', name: 'settings', component: SettingsScreen, props: true },
  ],
})
