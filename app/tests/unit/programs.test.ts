import { expect, it } from 'vitest'
import { APACHE, CADDY, CGI, COMPANION, FPM, NGINX } from '../helpers/programs'

// CI sets TEST_CADDY. The tests with real programs must not be skipped there.
it.runIf(process.env['TEST_CADDY'])('the real programs are installed', () => {
  for (const p of [APACHE, CADDY, CGI, COMPANION, FPM, NGINX]) expect(p).toBeTruthy()
})
