// App settings, `<data>/settings.json` (functional spec 14.4, architecture.md 3.3).
// Only settings that the app uses now. Later settings get a default, so they
// need no new schema number.
import { z } from 'zod'
import { EDITOR_CHOICES, GIT_CLIENT_CHOICES, TERMINAL_CHOICES } from './apps'
import { checkHostname } from './hostname'
import { PACKAGE_MANAGERS } from './tools'

export const SETTINGS_SCHEMA = 1

const line = z.string().regex(/^\d+(\.\d+)?$/)
/** A version of the app. */
const version = z.string().regex(/^\d[0-9A-Za-z.+-]{0,63}$/).nullable().default(null)
/** A command line that starts a program of the user. */
const command = z.string().max(4096).refine((s) => !/[\0\r\n]/.test(s)).nullable().default(null)

export const settingsSchema = z.object({
  schema: z.literal(SETTINGS_SCHEMA),
  general: z
    .object({
      theme: z.enum(['system', 'light', 'dark']).default('system'),
      /** The user completed or closed the first setup (APP-20). */
      setup_done: z.boolean().default(false),
      /** The app and the projects continue when the main window closes (APP-11). */
      close_to_tray: z.boolean().default(true),
      /** The projects that start with the app: the ones with "autostart", or the ones that ran before (PRJ-36). */
      start_projects: z.enum(['marked', 'previous']).default('marked'),
      /** Tell the user about a new version of the app (UPD-1). */
      check_updates: z.boolean().default(true),
      /** The version that a notification told, and the version whose notice the user closed. */
      update_told: version,
      update_closed: version,
      /** The user saw what occurs when the window closes: with a tray, and on a desktop without one. */
      close_note: z.boolean().default(false),
      no_tray_note: z.boolean().default(false),
      /** The user saw that the app is not tested on Windows 10. */
      windows_10_note: z.boolean().default(false),
      /**
       * Command that opens a database, with the words `{url}`, `{host}`, `{port}`,
       * `{user}`, `{password}` and `{database}`. Null: the system opens the URL (SVC-31).
       */
      database_client: command,
    })
    .prefault({}),
  /** Applications of the user (APP-32). Null: the first one that the app finds. */
  apps: z
    .object({
      editor: z.enum(EDITOR_CHOICES).nullable().default(null),
      /** For `custom`, with the words `{path}` and `{line}` (CLI-30). */
      editor_command: command,
      git_client: z.enum(GIT_CLIENT_CHOICES).nullable().default(null),
      /** For `custom`, with the word `{path}` (GIT-8). */
      git_client_command: command,
      terminal: z.enum(TERMINAL_CHOICES).nullable().default(null),
      /** For `custom`, with the words `{folder}` and `{command}` (CLI-1). */
      terminal_command: command,
    })
    .prefault({}),
  /** Notifications of the system, while the window is closed or minimized (LOG-5). */
  notifications: z
    .object({
      project: z.boolean().default(true),
      /** The front router cannot use its ports. */
      port: z.boolean().default(true),
      download: z.boolean().default(true),
      certificate: z.boolean().default(true),
      update: z.boolean().default(true),
    })
    .prefault({}),
  defaults: z
    .object({
      /** `null`: `<home>/Projects`. */
      projects_folder: z.string().max(4096).nullable().default(null),
      tld: z.string().refine((t) => checkHostname(`x.${t}`).ok, 'not a valid TLD').default('test'),
      php_line: line.nullable().default(null),
      node_line: z.string().regex(/^\d+$/).nullable().default(null),
      package_manager: z.enum(PACKAGE_MANAGERS).default('npm'),
      server: z.enum(['nginx', 'apache']).default('nginx'),
      https: z.boolean().default(true),
    })
    .prefault({}),
  network: z
    .object({
      http_port: z.number().int().min(1).max(65535).default(80),
      https_port: z.number().int().min(1).max(65535).default(443),
      /** Range for internal ports. */
      port_min: z.number().int().min(1024).max(65535).default(20_000),
      port_max: z.number().int().min(1024).max(65535).default(29_999),
      /** The app writes the hostnames to the system hosts file (DOM-16). */
      hosts_file: z.boolean().default(true),
    })
    .refine((n) => n.port_min <= n.port_max, 'the port range is empty')
    .refine((n) => n.http_port !== n.https_port, 'the router ports must be different')
    .prefault({}),
  logs: z
    .object({
      /** The largest size of a log file (LOG-4). */
      max_mb: z.number().int().min(1).max(1000).default(10),
    })
    .prefault({}),
  /** The groups of commands that work in each terminal (CLI-11). */
  shims: z.object({ php: z.boolean().default(true), node: z.boolean().default(true), database: z.boolean().default(false) }).prefault({}),
})

export type Settings = z.infer<typeof settingsSchema>

export type SettingsPatch = {
  general?: Partial<Settings['general']>
  apps?: Partial<Settings['apps']>
  notifications?: Partial<Settings['notifications']>
  defaults?: Partial<Settings['defaults']>
  network?: Partial<Settings['network']>
  logs?: Partial<Settings['logs']>
  shims?: Partial<Settings['shims']>
}
