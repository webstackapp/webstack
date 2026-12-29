// The text editor of the config editor window: CodeMirror 6.
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, indentOnInput, indentUnit, StreamLanguage, syntaxHighlighting, type StreamParser } from '@codemirror/language'
import { nginx } from '@codemirror/legacy-modes/mode/nginx'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { lintGutter, setDiagnostics } from '@codemirror/lint'
import { unifiedMergeView } from '@codemirror/merge'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { isGenerated, type ConfigFileId } from '@shared/config-file'
import { apache } from './apache'

export interface CodeEditor {
  /** Replaces the text. The user can undo it. */
  set(text: string): void
  /** Marks a line with a message, or removes the mark. */
  mark(error: { line: number; message: string } | null): void
  /** Shows the difference from a text in the editor. `null` ends it. */
  compare(original: string | null): void
  find(): void
  focus(): void
  destroy(): void
}

export interface CodeEditorOptions {
  file: ConfigFileId
  label: string
  text: string
  changed: (text: string) => void
}

const colours = HighlightStyle.define([
  { tag: tags.comment, color: 'var(--ui-text-muted)', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.tagName, tags.definition(tags.propertyName), tags.heading], color: 'var(--app-link)' },
  { tag: [tags.string, tags.quote], color: 'var(--ui-success)' },
  { tag: [tags.number, tags.atom, tags.bool], color: 'var(--ui-warning)' },
  { tag: [tags.variableName, tags.special(tags.variableName)], color: 'var(--ui-error)' },
])

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--ui-bg)', color: 'var(--ui-text)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '13px', lineHeight: '1.5' },
  '.cm-content': { userSelect: 'text', caretColor: 'var(--ui-text)' },
  '.cm-cursor': { borderLeftColor: 'var(--ui-text)' },
  '.cm-gutters': { backgroundColor: 'var(--ui-bg-muted)', color: 'var(--ui-text-muted)', borderRight: '1px solid var(--ui-border)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--ui-bg-elevated) 60%, transparent)' },
  '.cm-panels': { backgroundColor: 'var(--ui-bg-muted)', color: 'var(--ui-text)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--ui-border)' },
  // The search bar looks like the fields and buttons of Nuxt UI.
  '.cm-panel.cm-search': { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', padding: '8px 40px 8px 16px', fontFamily: 'var(--font-sans)', fontSize: '12px' },
  '.cm-panel.cm-search br': { flexBasis: '100%', height: '0', content: '""' },
  '.cm-panel.cm-search label': { display: 'inline-flex', alignItems: 'center', gap: '4px', margin: '0 4px', fontSize: '12px' },
  '.cm-panel.cm-search input[type=checkbox]': { accentColor: 'var(--ui-primary)', margin: '0' },
  '.cm-panel.cm-search [name=close]': { top: '8px', right: '12px', width: '28px', height: '28px', borderRadius: '6px', fontSize: '18px', color: 'var(--ui-text-muted)', cursor: 'default' },
  '.cm-textfield, .cm-button': { margin: '0', height: '28px', padding: '0 10px', fontSize: '12px', backgroundImage: 'none', backgroundColor: 'var(--ui-bg)', color: 'var(--ui-text)', border: '1px solid var(--ui-border-accented)', borderRadius: '6px' },
  '.cm-textfield': { width: '14rem' },
  '.cm-textfield:focus-visible, .cm-button:focus-visible': { outline: '2px solid var(--ui-primary)', outlineOffset: '-1px' },
  '.cm-button': { textTransform: 'capitalize', fontWeight: '500' },
  '.cm-button:hover, .cm-button:active, .cm-panel.cm-search [name=close]:hover': { backgroundImage: 'none', backgroundColor: 'var(--ui-bg-elevated)' },
})

function language(file: ConfigFileId): StreamParser<unknown> {
  // Redis config is like Apache config: a name, its values, and comments with "#".
  if (file.startsWith('apache/') || file.startsWith('redis/')) return apache as StreamParser<unknown>
  return (file.startsWith('nginx/') ? nginx : properties) as StreamParser<unknown>
}

export function createEditor(parent: HTMLElement, o: CodeEditorOptions): CodeEditor {
  const merge = new Compartment()
  const dark = new Compartment()
  const scheme = window.matchMedia('(prefers-color-scheme: dark)')

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: o.text,
      extensions: [
        lineNumbers(),
        lintGutter(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        history(),
        bracketMatching(),
        indentOnInput(),
        indentUnit.of('    '),
        highlightSelectionMatches(),
        search({ top: true }),
        StreamLanguage.define(language(o.file)),
        syntaxHighlighting(colours),
        theme,
        dark.of(EditorView.darkTheme.of(scheme.matches)),
        merge.of([]),
        EditorState.readOnly.of(isGenerated(o.file)),
        EditorView.contentAttributes.of({ 'aria-label': o.label }),
        keymap.of([
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) o.changed(u.state.doc.toString())
        }),
      ],
    }),
  })
  const onScheme = (): void => view.dispatch({ effects: dark.reconfigure(EditorView.darkTheme.of(scheme.matches)) })
  scheme.addEventListener('change', onScheme)
  view.focus()

  return {
    set(text) {
      // Changes only the part that differs, so the cursor and the scroll position stay.
      const old = view.state.doc.toString()
      let from = 0
      while (from < old.length && old[from] === text[from]) from++
      let end = 0
      while (end < Math.min(old.length, text.length) - from && old.at(-1 - end) === text.at(-1 - end)) end++
      if (old !== text) view.dispatch({ changes: { from, to: old.length - end, insert: text.slice(from, text.length - end) } })
    },
    mark(error) {
      const { doc } = view.state
      if (!error) return view.dispatch(setDiagnostics(view.state, []))
      const line = doc.line(Math.min(Math.max(error.line, 1), doc.lines))
      view.dispatch(setDiagnostics(view.state, [{ from: line.from, to: line.to, severity: 'error', message: error.message }]))
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'nearest', yMargin: 40 }) })
    },
    compare(original) {
      view.dispatch({ effects: merge.reconfigure(original === null ? [] : unifiedMergeView({ original, mergeControls: false })) })
    },
    find: () => void openSearchPanel(view),
    focus: () => view.focus(),
    destroy() {
      scheme.removeEventListener('change', onScheme)
      view.destroy()
    },
  }
}
