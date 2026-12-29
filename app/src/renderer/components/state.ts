// How the states of projects, parts and system rows look. Each state has its
// own icon, so it does not depend on the colour alone.
import type { ProjectState } from '@shared/status'

export type UiState = ProjectState | 'missing'

export const STATE_STYLE = {
  running: { icon: 'i-lucide-circle-check', color: 'success', tint: 'text-success' },
  degraded: { icon: 'i-lucide-triangle-alert', color: 'warning', tint: 'text-warning' },
  starting: { icon: 'i-lucide-loader', color: 'neutral', tint: 'text-muted motion-safe:animate-spin' },
  stopping: { icon: 'i-lucide-loader', color: 'neutral', tint: 'text-muted motion-safe:animate-spin' },
  stopped: { icon: 'i-lucide-circle', color: 'neutral', tint: 'text-dimmed' },
  missing: { icon: 'i-lucide-folder-x', color: 'error', tint: 'text-error' },
} as const satisfies Record<UiState, object>
