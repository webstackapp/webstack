// The sections of the app settings. A new section is one line here and one component.
import type { Component } from 'vue'
import DefaultsForm from '../../components/DefaultsForm.vue'
import { text } from '../../text'
import AboutSection from './AboutSection.vue'
import AppsSection from './AppsSection.vue'
import CommandLineSection from './CommandLineSection.vue'
import DiskSection from './DiskSection.vue'
import GeneralSection from './GeneralSection.vue'
import NetworkSection from './NetworkSection.vue'

const t = text.settings.sections

export const SECTIONS: readonly { id: string; label: string; icon: string; component: Component }[] = [
  { id: 'general', label: t.general, icon: 'i-lucide-settings-2', component: GeneralSection },
  { id: 'new-projects', label: t.newProjects, icon: 'i-lucide-folder-plus', component: DefaultsForm },
  { id: 'command-line', label: t.commandLine, icon: 'i-lucide-terminal', component: CommandLineSection },
  { id: 'other-apps', label: t.otherApps, icon: 'i-lucide-app-window', component: AppsSection },
  { id: 'network', label: t.network, icon: 'i-lucide-network', component: NetworkSection },
  { id: 'disk', label: t.disk, icon: 'i-lucide-hard-drive', component: DiskSection },
  { id: 'about', label: t.about, icon: 'i-lucide-info', component: AboutSection },
]
