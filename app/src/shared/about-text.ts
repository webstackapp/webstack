// Reads LICENSE and docs/privacy.md, which "About" shows.

export type TextBlock = { list: string[] } | { text: string }

/** Knows the only Markdown that these files have: a title, paragraphs and lists. */
export function parseText(markdown: string): TextBlock[] {
  const line = (s: string): string => s.trim().replace(/\s+/g, ' ')
  return markdown.trim().split(/(?:\r?\n){2,}/)
    .filter((block) => !block.startsWith('#'))
    .map((block) => (block.startsWith('- ') ? { list: block.slice(2).split(/\r?\n- /).map(line) } : { text: line(block) }))
}
