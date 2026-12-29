import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseText } from '../../src/shared/about-text'

it('reads paragraphs and lists, with the line breaks of Windows too', () => {
  const markdown = '# Title\n\nOne\ntwo.\n\n- First\n  item\n- Second\n'
  const blocks = [{ text: 'One two.' }, { list: ['First item', 'Second'] }]
  expect(parseText(markdown)).toEqual(blocks)
  expect(parseText(markdown.replaceAll('\n', '\r\n'))).toEqual(blocks)
})

it.each(['LICENSE', 'docs/privacy.md'])('shows %s without Markdown', async (name) => {
  const file = await readFile(join(import.meta.dirname, '../../..', name), 'utf8')
  const all = parseText(file).flatMap((b) => ('list' in b ? b.list : [b.text]))
  expect(all.length).toBeGreaterThanOrEqual(5)
  for (const line of all) expect(line).not.toMatch(/^[#-]|[*`[\]]/)
})
