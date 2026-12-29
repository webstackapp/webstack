// The tabs of a project and the sections of its settings (APP-2). A new screen
// is one line here and one component, which gets `project`.
import type { Component } from 'vue'
import type { Project } from '@shared/project'
import { text } from '../../text'
import OverviewTab from './OverviewTab.vue'
import ProcessesTab from './ProcessesTab.vue'
import ServicesTab from './ServicesTab.vue'
import AddressSection from './settings/AddressSection.vue'
import FilesSection from './settings/FilesSection.vue'
import NodeSection from './settings/NodeSection.vue'
import PhpSection from './settings/PhpSection.vue'
import VariablesSection from './settings/VariablesSection.vue'
import WebSection from './settings/WebSection.vue'

const t = text.project

/** The tabs without a component are part of the project screen. */
export const TABS: readonly { value: string; label: string; icon: string; component?: Component }[] = [
  { value: 'overview', label: t.tabs.overview, icon: 'i-lucide-activity', component: OverviewTab },
  { value: 'processes', label: t.tabs.processes, icon: 'i-lucide-square-terminal', component: ProcessesTab },
  { value: 'services', label: t.tabs.services, icon: 'i-lucide-database', component: ServicesTab },
  { value: 'logs', label: t.tabs.logs, icon: 'i-lucide-scroll-text' },
  { value: 'settings', label: t.tabs.settings, icon: 'i-lucide-sliders-horizontal' },
]

export const SECTIONS: readonly { id: string; label: string; icon: string; component: Component; note?: (project: Project) => string }[] = [
  { id: 'web', label: t.sections.web, icon: 'i-lucide-server', component: WebSection, note: (p) => text.server[p.server.type] },
  { id: 'php', label: t.sections.php, icon: 'i-lucide-file-code', component: PhpSection, note: (p) => (p.mode === 'php' && p.php?.line) || t.unused },
  { id: 'node', label: t.sections.node, icon: 'i-lucide-hexagon', component: NodeSection, note: (p) => p.node?.line ?? t.unused },
  { id: 'address', label: t.sections.address, icon: 'i-lucide-globe', component: AddressSection },
  { id: 'variables', label: t.sections.variables, icon: 'i-lucide-braces', component: VariablesSection },
  { id: 'files', label: t.sections.files, icon: 'i-lucide-file-cog', component: FilesSection },
]
