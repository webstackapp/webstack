// The project model (functional spec 5 and 7.4, architecture.md 3.3).
// The schemas check files from disk and values from the renderer. Values go
// into server configs later, so no field accepts control characters.
import { z } from 'zod'
import { checkHostname } from './hostname'
import { attachmentSchema } from './service'
import { PACKAGE_MANAGERS } from './tools'

export const PROJECT_SCHEMA = 1

/** Project IDs are folder names. Only this form may be used in a path. */
export const PROJECT_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
const text = (max: number) => z.string().max(max).refine((s) => !CONTROL.test(s), 'control characters are not allowed')

const port = z.number().int().min(1).max(65535)
const line = z.string().regex(/^\d+(\.\d+)?$/, 'not a version line')

const hostname = z.string().transform((value, ctx) => {
  const r = checkHostname(value)
  if (r.ok) return r.hostname
  ctx.addIssue({ code: 'custom', message: r.reason })
  return z.NEVER
})

/** Relative to the project root. It cannot leave the root. */
const insideRoot = text(1024).refine(
  (p) => !/^([/\\]|[A-Za-z]:)/.test(p) && !p.split(/[/\\]/).includes('..'),
  'must be a folder inside the project',
)

/** A URL path that is safe in a server config without quotes. */
const urlPath = z.string().max(1024).regex(/^\/[A-Za-z0-9\-._~!&()*+,=:@%/]*$/, 'not a valid URL path')

/** ID of a process or a task. It is a part of file names. */
const commandId = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/)

/** Two entries for one path are an error in nginx. */
const unique = <T>(key: (v: T) => string) => (list: T[]) => new Set(list.map(key)).size === list.length

export const webSchema = z.object({
  document_root: insideRoot.default(''),
  index: z.array(z.string().max(255).regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/, 'not a valid file name')).min(1).default(['index.php', 'index.html']),
  url_handling: z.enum(['none', 'front-controller', 'wordpress']).default('none'),
  max_upload_mb: z.number().int().min(1).max(102_400).default(64),
  timeout_s: z.number().int().min(1).max(86_400).default(60),
  compression: z.boolean().default(true),
  directory_listing: z.boolean().default(false),
  cors: z.boolean().default(false),
  headers: z
    .array(z.object({ name: z.string().max(255).regex(/^[A-Za-z0-9-]+$/, 'not a valid header name'), value: text(4096) }))
    .default([]),
  redirects: z
    .array(
      z.object({
        from: urlPath,
        to: z.union([urlPath, z.url({ protocol: /^https?$/ }).refine((u) => !/[\s"'\\]/.test(u), 'not a valid URL')]),
        status: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).default(302),
      }),
    )
    .refine(unique((r: { from: string }) => r.from), 'two redirects have the same path')
    .default([]),
  access_log: z.boolean().default(true),
  error_log_level: z.enum(['debug', 'info', 'notice', 'warn', 'error', 'crit']).default('warn'),
  proxy_routes: z
    .array(
      z
        .object({
          path: urlPath.refine((p) => !/^\/+$/.test(p), 'must not be "/"'),
          /** The target: a port, or a process of the project that serves HTTP. */
          port: port.optional(),
          command: commandId.optional(),
        })
        .refine((r) => (r.port === undefined) !== (r.command === undefined), 'a proxy route needs a port or a process'),
    )
    .refine(unique((r: { path: string }) => r.path.replace(/\/+$/, '')), 'two proxy routes have the same path')
    .default([]),
})

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const envSchema = z
  .array(z.object({ name: z.string().regex(ENV_NAME), value: z.string().max(65_536).refine((s) => !s.includes('\0')), secret: z.boolean().default(false) }))
  .default([])

/** A process runs with the project. A task runs on demand and ends (PROC-1). */
export const commandSchema = z.object({
  id: commandId,
  name: text(100).refine((s) => s.trim() !== '', 'the name is empty'),
  kind: z.enum(['process', 'task']),
  /** The shell of the system runs it. `{port}` is the port of `serves_http`, and `{hostname}` the primary hostname. */
  cmd: text(8000).refine((s) => s.trim() !== '', 'the command is empty'),
  cwd: insideRoot.default(''),
  env: envSchema,
  // The other fields are for processes only.
  /** It starts with the project. */
  autostart: z.boolean().default(true),
  restart: z
    .object({ policy: z.enum(['never', 'on-failure', 'always']).default('on-failure'), max_retries: z.number().int().min(0).max(100).default(5) })
    .prefault({}),
  stop_timeout_s: z.number().int().min(1).max(600).default(10),
  /** The process answers HTTP requests on a port (PROC-10). */
  serves_http: z
    .object({
      port,
      /** The user chose the port. If not, the app chooses it, and can change it. */
      fixed: z.boolean().default(false),
      /** The process must accept connections in this time (PRJ-32). */
      timeout_s: z.number().int().min(1).max(3600).default(60),
      /** Its own hostname. The router sends the requests directly to the process (PROC-16). */
      hostname: hostname.nullable().default(null),
    })
    .nullable()
    .default(null),
})
export type ProjectCommand = z.infer<typeof commandSchema>

/** A compiled extension that the user added (PHP-12). The app keeps its own copy of the file. */
export const customExtensionSchema = z.object({
  /** Name of the folder of the copy. */
  id: commandId,
  file: z.string().max(200).regex(/^[A-Za-z0-9_][A-Za-z0-9._-]*\.(so|dll)$/),
  /** `zend` loads with `zend_extension`. */
  type: z.enum(['php', 'zend']),
  /** The PHP line that the file is for. No other line can load it. */
  line,
  on: z.boolean().default(true),
})
export type CustomExtension = z.infer<typeof customExtensionSchema>

type CommandFields = z.input<typeof commandSchema>
/** A command in a change of a project. The registry ignores the port if it is not `fixed`. */
export type CommandInput = Omit<CommandFields, 'serves_http'> & {
  serves_http?: Partial<NonNullable<CommandFields['serves_http']>> | null
}

export const projectSchema = z.object({
  schema: z.literal(PROJECT_SCHEMA),
  id: z.string().regex(PROJECT_ID),
  name: text(100).refine((s) => s.trim() !== '', 'the name is empty'),
  root: text(4096),
  mode: z.enum(['php', 'proxy', 'static']),
  php: z
    .object({
      line,
      /** An exact build in place of the newest build of the line (RT-2). */
      build: z.string().regex(/^[0-9A-Za-z.+_-]+$/).nullable().default(null),
      extensions: z.record(z.string().regex(/^[a-z0-9_]+$/), z.boolean()).default({}),
      custom_extensions: z
        .array(customExtensionSchema)
        .refine(unique((e: { id: string }) => e.id), 'two extensions have the same ID')
        .default([]),
      /** `php.ini` form settings (PHP-4). */
      settings: z.record(z.string().regex(/^[a-z0-9_.]+$/), text(1024)).default({}),
      workers: z.number().int().min(1).max(64),
    })
    .nullable()
    .default(null),
  node: z
    .object({
      /** The major version (RT-2). */
      line: z.string().regex(/^\d+$/, 'not a Node version line'),
      pm: z.enum(PACKAGE_MANAGERS).default('npm'),
      /** Version line of the package manager. Null: the newest line that works with the Node line. */
      pm_line: line.nullable().default(null),
    })
    .nullable()
    .default(null),
  server: z.object({
    type: z.enum(['nginx', 'apache']),
    manual: z.boolean().default(false),
    port,
  }),
  web: webSchema,
  /** The first entry is the primary hostname (DOM-1). */
  hostnames: z.array(hostname).min(1, 'a project needs a hostname'),
  https: z.enum(['off', 'both', 'redirect']),
  /** `keep`: entries stay while stopped. `remove`: only while running (DOM-12). `off`: no entries (DOM-16). */
  hosts_mode: z.enum(['keep', 'remove', 'off']),
  env: envSchema,
  commands: z
    .array(commandSchema)
    .refine(unique((c: { id: string }) => c.id), 'two commands have the same ID')
    .default([]),
  /** The process that answers all requests in proxy mode. It is null only if no process serves HTTP. */
  proxy_command: commandId.nullable().default(null),
  /** Databases and other services that the project uses (functional spec 10). */
  services: z
    .array(attachmentSchema)
    .refine(unique((s: { instance: string }) => s.instance), 'the project uses a service twice')
    .default([]),
  autostart: z.boolean().default(false),
  pinned: z.boolean().default(false),
})

/** The web server settings of a new project. */
export const WEB_DEFAULTS: WebSettings = webSchema.parse({})

/** Defaults of the PHP form settings, for development (PHP-4). The default time zone is that of the system. */
export const PHP_DEFAULTS = {
  memory_limit: '256M',
  max_execution_time: '60',
  max_input_vars: '5000',
  display_errors: 'On',
  error_reporting: 'E_ALL',
  'opcache.enable': '1',
} as const

export type Project = z.infer<typeof projectSchema>

/** The custom extensions that PHP loads for the project, in load order. */
export const activeCustomExtensions = ({ php }: Pick<Project, 'php'>): CustomExtension[] =>
  php?.custom_extensions.filter((e) => e.on && e.line === php.line) ?? []
/** Environment variables (PROC-14). The UI does not show the value of a secret one. */
export type EnvList = Project['env']
/** The process that answers the requests of the project, null if the project server answers them. */
export const proxyCommand = ({ mode, proxy_command, commands }: Project): ProjectCommand | null =>
  (mode === 'proxy' && commands.find((c) => c.id === proxy_command)) || null

/** Default hostname of a process. */
export const devHostname = (command: string, primary: string): string => `${command}.${primary}`

/** The hostnames of the project and of its processes. */
export const allHostnames = ({ hostnames, commands }: Pick<Project, 'hostnames' | 'commands'>): string[] => [
  ...hostnames,
  ...commands.flatMap((c) => c.serves_http?.hostname ?? []),
]

export type WebSettings = z.infer<typeof webSchema>

/** Default number of PHP workers. */
export const defaultWorkers = (platform: string): number => (platform === 'win32' ? 4 : 5)

/** What the "New project" dialog sends. The core fills in the rest from the settings. */
export const newProjectSchema = z.object({
  name: projectSchema.shape.name,
  root: projectSchema.shape.root,
  mode: projectSchema.shape.mode,
  php_line: line.optional(),
  php_extensions: z.record(z.string().regex(/^[a-z0-9_]+$/), z.boolean()).optional(),
  /** Absent: in proxy mode the defaults of the settings, if they have a Node line. */
  node: projectSchema.shape.node.unwrap().optional(),
  server: projectSchema.shape.server.shape.type.optional(),
  hostnames: z.array(hostname).min(1).optional(),
  https: projectSchema.shape.https.optional(),
  web: webSchema.partial().optional(),
  commands: z.custom<CommandInput[]>(Array.isArray).optional(),
  /** Make the folder when it does not exist (PRJ-10 a). It must be empty. */
  create_folder: z.boolean().optional(),
})
export type NewProject = z.input<typeof newProjectSchema>

/** What the "Duplicate settings" dialog sends (PRJ-46). The new project has all other settings of the old one. */
export const duplicateSchema = z.object({
  name: projectSchema.shape.name,
  /** The app makes the folder if it does not exist. */
  root: projectSchema.shape.root,
  hostname,
})
export type DuplicateInput = z.input<typeof duplicateSchema>

/** Processes that have the same port in each copy, because the user selected it. */
export const fixedPorts = ({ commands }: Pick<Project, 'commands'>): { name: string; port: number }[] =>
  commands.flatMap(({ name, serves_http }) => (serves_http?.fixed ? [{ name, port: serves_http.port }] : []))

/** A change to a project. Objects merge one level deep; lists are replaced. */
export type ProjectPatch = {
  [K in Exclude<keyof Project, 'schema' | 'id' | 'root' | 'commands' | 'services'>]?: Project[K] extends unknown[] | string | boolean
    ? Project[K]
    : Partial<NonNullable<Project[K]>> | Extract<Project[K], null>
} & { commands?: CommandInput[] }

/** Defaults that the "New project" dialog shows (PRJ-12, DOM-2). */
export interface ProjectProposal {
  name: string
  root: string
  hostname: string
}

/** A project as the UI sees it. */
export interface ProjectView {
  project: Project
  /** The root folder does not exist (PRJ-48). */
  folder_missing: boolean
}

/** An extension of the PHP build of a project (PHP-6). */
export interface PhpExtensionState {
  name: string
  /** It is part of PHP, so it cannot be off. */
  always: boolean
  on: boolean
}

/** A project file that the app cannot use. The app does not change it. */
export interface ProjectProblem {
  file: string
  reason: string
}
