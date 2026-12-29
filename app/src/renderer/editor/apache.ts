// Colours for Apache config. CodeMirror has no mode for it.
import type { StreamParser } from '@codemirror/language'

interface State {
  /** The directive of the line is done, and its arguments follow. */
  args: boolean
  /** In `<...>`. */
  tag: boolean
}

export const apache: StreamParser<State> = {
  name: 'apache',
  startState: () => ({ args: false, tag: false }),
  token(stream, state) {
    if (stream.eatSpace()) return null
    if (!state.args) {
      if (stream.peek() === '#') {
        stream.skipToEnd()
        return 'comment'
      }
      state.args = true
      state.tag = stream.match(/^<\/?/) !== null
      stream.match(/^[^\s>]+/)
      return end(stream, state, state.tag ? 'tagName' : 'keyword')
    }
    if (stream.match(/^\\$/)) return 'operator'
    if (state.tag && stream.match(/^>\s*$/)) return end(stream, state, 'tagName')
    if (stream.match(/^"(?:[^"\\]|\\.)*"?|^'(?:[^'\\]|\\.)*'?/)) return end(stream, state, 'string')
    if (stream.match(/^[$%]\{[^}]*\}/)) return end(stream, state, 'variableName')
    if (stream.match(/^\d+(?=[\s>]|$)/)) return end(stream, state, 'number')
    if (stream.match(/^(?:on|off|all|none|granted|denied)(?=[\s>]|$)/i)) return end(stream, state, 'atom')
    if (!stream.match(/^[^\s>"'$%\\]+/)) stream.next()
    return end(stream, state, null)
  },
  languageData: { commentTokens: { line: '#' } },
}

/** A new line starts a new directive, but not after a `\`. */
function end(stream: Parameters<typeof apache.token>[0], state: State, token: string | null): string | null {
  if (stream.eol()) state.args = false
  return token
}
