import { StringStream } from '@codemirror/language'
import { expect, it } from 'vitest'
import { apache } from '../../src/renderer/editor/apache'

function tokens(text: string): string[] {
  const state = apache.startState!(4)
  return text.split('\n').flatMap((line) => {
    const stream = new StringStream(line, 4, 4)
    const found: string[] = []
    while (!stream.eol()) {
      stream.start = stream.pos
      const token = apache.token(stream, state)
      expect(stream.pos).toBeGreaterThan(stream.start)
      if (token) found.push(`${token}:${stream.current()}`)
    }
    return found
  })
}

it('gives Apache config its colours', () => {
  expect(tokens('  # note "x"\nTimeout 60\n<Directory "/a b">\n  Require all granted # no comment\n</Directory>')).toEqual([
    'comment:# note "x"', 'keyword:Timeout', 'number:60', 'tagName:<Directory', 'string:"/a b"', 'tagName:>',
    'keyword:Require', 'atom:all', 'atom:granted', 'tagName:</Directory', 'tagName:>',
  ])
  expect(tokens('RewriteCond %{HTTP_HOST} \\\n  ^www\\.$ [NC]\nEnd')).toEqual(['keyword:RewriteCond', 'variableName:%{HTTP_HOST}', 'operator:\\', 'keyword:End'])
  expect(tokens("SetEnv A 'open\nNext \"x")).toEqual(['keyword:SetEnv', "string:'open", 'keyword:Next', 'string:"x'])
})
