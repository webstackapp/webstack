// The pages that the front router shows itself. They have no
// scripts and no remote content.

const escape = (s: string): string =>
  // Caddy replaces `{name}` in a response, so braces are escaped too.
  s.replace(/[&<>"'{}]/g, (c) => `&#${c.charCodeAt(0)};`)

const STYLE =
  ':root{color-scheme:light dark}' +
  'body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:18vh auto 0;padding:0 1.5rem}' +
  'header{font-weight:600;opacity:.6}' +
  'h1{font-size:1.5rem;line-height:1.3;margin:1rem 0 .5rem}' +
  'p{margin:0;opacity:.8}' +
  'button{font:inherit;margin-top:1.5rem;padding:.4rem 1.2rem}'

/**
 * No remote content, and no other website can show a page in a frame, because
 * it could then make the user click the button.
 */
export const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
}

/** The "Start" button sends its request here, on the hostname of the project. */
export const START_PATH = '/.webstack/start'

function html(title: string, text: string, more = '', head = ''): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width"><title>Webstack</title>' +
    head +
    `<style>${STYLE}</style></head><body><header>Webstack</header><h1>${title}</h1><p>${text}</p>${more}</body></html>`
  )
}

/** `button`: the page can start the project (WEB-7). */
export const stoppedPage = (project: string, button: boolean): string => {
  const title = `The project “${escape(project)}” is stopped.`
  if (!button) return html(title, 'Start it in Webstack, then load this page again.')
  return html(title, 'You can start it here or in Webstack.', `<form method="post" action="${START_PATH}"><button>Start</button></form>`)
}

/** The browser loads it again each second, until the project answers. */
export const startingPage = (project: string): string =>
  html(`The project “${escape(project)}” starts.`, 'This page opens the project when it is ready.', '', '<meta http-equiv="refresh" content="1">')

export const startFailedPage = (): string =>
  html('The project did not start.', 'Open the project in Webstack to see the cause.')

/** `{http.request.host}` is a placeholder of Caddy. A browser refuses a hostname with HTML in it. */
export const unknownPage = (): string =>
  html('No project uses {http.request.host}.', 'Add this hostname to a project in Webstack.')

export const unreachablePage = (project: string, server: string): string =>
  html(`“${escape(project)}” is running, but ${escape(server)} does not answer.`, 'Open the project in Webstack to see the cause.')
