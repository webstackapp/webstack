// The settings without the texts that the user wrote: a command can contain a
// password, and a folder the name of a person or a company.
import type { Settings } from '@shared/settings'

const SET = '<set>'

export function publicSettings({ general, apps, defaults, ...rest }: Settings): unknown {
  const hide = (text: string | null): string | null => text && SET
  return {
    ...rest,
    general: { ...general, database_client: hide(general.database_client) },
    apps: { ...apps, editor_command: hide(apps.editor_command), git_client_command: hide(apps.git_client_command), terminal_command: hide(apps.terminal_command) },
    defaults: { ...defaults, projects_folder: hide(defaults.projects_folder) },
  }
}
