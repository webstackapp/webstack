// The global screens, in the order of the sidebar.
import { text } from '../text'

export const GLOBAL_SCREENS = [
  { name: 'runtimes', label: text.nav.runtimes, icon: 'i-lucide-package' },
  { name: 'services', label: text.nav.services, icon: 'i-lucide-database' },
  { name: 'system', label: text.nav.system, icon: 'i-lucide-shield-check' },
  { name: 'settings', label: text.nav.settings, icon: 'i-lucide-settings' },
] as const
