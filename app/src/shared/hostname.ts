// Hostname rules (functional spec 8.1). No Node imports: the UI uses them too.

export type HostnameCheck = { ok: true; hostname: string } | { ok: false; reason: string }

/** Checks a hostname (DOM-3) and returns it in lower case, in ASCII form. */
export function checkHostname(input: string): HostnameCheck {
  const raw = input.trim().toLowerCase()
  if (raw === '') return { ok: false, reason: 'The hostname is empty.' }
  if (raw.includes('*')) return { ok: false, reason: 'Wildcard hostnames are not supported.' }
  if (/[\s/\\:@?#%[\]]/.test(raw)) return { ok: false, reason: `"${input}" is not a valid hostname.` }
  let host: string
  try {
    // Converts international names to their ASCII form.
    host = new URL(`http://${raw}/`).hostname
  } catch {
    return { ok: false, reason: `"${input}" is not a valid hostname.` }
  }
  const labels = host.split('.')
  if (host.length > 253 || !labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    return { ok: false, reason: `"${input}" is not a valid hostname.` }
  }
  if (/^\d+$/.test(labels.at(-1)!)) return { ok: false, reason: 'An IP address is not a hostname.' }
  if (host === 'localhost') return { ok: false, reason: '"localhost" belongs to the system.' }
  return { ok: true, hostname: host }
}

export type HostnameWarning = 'local-tld' | 'https-only-tld' | 'public-domain'

// TLDs in the browsers' HSTS preload list.
const HTTPS_ONLY = new Set([
  'android', 'app', 'bank', 'boo', 'channel', 'chrome', 'dad', 'day', 'dev', 'eat', 'esq', 'fly', 'foo', 'gle',
  'gmail', 'google', 'hangout', 'ing', 'insurance', 'meet', 'meme', 'mov', 'new', 'nexus', 'page', 'phd', 'play',
  'prof', 'rsvp', 'search', 'youtube', 'zip',
])

// Names that are never real public domains.
const PRIVATE = new Set(['test', 'example', 'invalid', 'localhost', 'local', 'internal', 'lan', 'home', 'corp'])

/** Warnings that do not block the hostname (DOM-4). */
export function hostnameWarnings(hostname: string): HostnameWarning[] {
  const labels = hostname.split('.')
  const tld = labels.at(-1)!
  const out: HostnameWarning[] = []
  if (tld === 'local') out.push('local-tld')
  if (HTTPS_ONLY.has(tld)) out.push('https-only-tld')
  if (labels.length > 1 && !PRIVATE.has(tld) && !hostname.endsWith('.home.arpa')) out.push('public-domain')
  return out
}
