// The colour codes in the output of programs (PROC-6).
export interface Span {
  text: string
  style: Record<string, string>
}

/** The usual colours of a terminal with a dark background: 8 normal, then 8 bright. */
const COLOURS = ['#71717a', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#e879f9', '#22d3ee', '#e4e4e7', '#a1a1aa', '#fca5a5', '#86efac', '#fde047', '#93c5fd', '#f0abfc', '#67e8f9', '#ffffff']

// Colour codes, other control sequences, and titles or links.
// eslint-disable-next-line no-control-regex
const CODE = /\u001b\[([0-9;:]*)m|\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\^_]|[\u0000-\u0008\u000b-\u001f\u007f]/g

/** Not a CSS property: `shown` changes it to the two colours. */
const INVERSE = 'inverse'
const [TEXT, BACKGROUND] = ['#e5e5e5', '#0a0a0a']

const hex = (n: number): string => n.toString(16).padStart(2, '0')

/** One of the 256 colours: 16 basic ones, a cube of 6 x 6 x 6, and 24 greys. */
function indexed(n: number): string | undefined {
  if (n < 16) return COLOURS[n]
  if (n > 255) return undefined
  if (n >= 232) return `#${hex(8 + (n - 232) * 10).repeat(3)}`
  const level = (v: number): string => hex(v === 0 ? 0 : 55 + v * 40)
  const i = n - 16
  return `#${level(Math.floor(i / 36))}${level(Math.floor(i / 6) % 6)}${level(i % 6)}`
}

function apply(codes: number[], old: Record<string, string>): Record<string, string> {
  const style = { ...old }
  const set = (key: string, value: string | undefined): void => {
    if (value === undefined) delete style[key]
    else style[key] = value
  }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!
    if (c === 0) for (const key of Object.keys(style)) delete style[key]
    else if (c === 1) set('font-weight', '700')
    else if (c === 2) set('opacity', '0.7')
    else if (c === 3) set('font-style', 'italic')
    else if (c === 4) set('text-decoration', 'underline')
    else if (c === 7) set(INVERSE, '1')
    else if (c === 27) set(INVERSE, undefined)
    else if (c === 22) {
      set('font-weight', undefined)
      set('opacity', undefined)
    } else if (c === 23) set('font-style', undefined)
    else if (c === 24) set('text-decoration', undefined)
    else if (c === 38 || c === 48) {
      const key = c === 38 ? 'color' : 'background-color'
      if (codes[i + 1] === 5) set(key, indexed(codes[(i += 2)] ?? 256))
      else if (codes[i + 1] === 2) {
        const rgb = codes.slice(i + 2, i + 5)
        if (rgb.length === 3 && rgb.every((v) => v < 256)) set(key, `#${rgb.map(hex).join('')}`)
        i += 4
      }
    } else if (c === 39) set('color', undefined)
    else if (c === 49) set('background-color', undefined)
    else if (c >= 30 && c < 38) set('color', COLOURS[c - 30])
    else if (c >= 40 && c < 48) set('background-color', COLOURS[c - 40])
    else if (c >= 90 && c < 98) set('color', COLOURS[c - 82])
    else if (c >= 100 && c < 108) set('background-color', COLOURS[c - 92])
  }
  return style
}

function shown({ [INVERSE]: inverse, ...style }: Record<string, string>): Record<string, string> {
  if (inverse) style = { ...style, color: style['background-color'] ?? BACKGROUND, 'background-color': style['color'] ?? TEXT }
  const [color, ground] = [style['color'], style['background-color']]
  if (!ground || ground === COLOURS[0]) return style
  // All basic colours are light, so only dark text is easy to read on them. Black text is grey only without a background.
  const hard = color === COLOURS[0] || (COLOURS.includes(ground) && (!color || COLOURS.includes(color)))
  return hard ? { ...style, color: BACKGROUND } : style
}

/** The parts of a line, each with its style. Codes that are not for colours have no effect. */
export function ansiSpans(line: string): Span[] {
  // A progress bar writes the line again and again.
  const text = line.replace(/\r+$/, '').split('\r').at(-1)!
  const out: Span[] = []
  let style: Record<string, string> = {}
  let from = 0
  const add = (to: number): void => {
    if (to > from) out.push({ text: text.slice(from, to), style: shown(style) })
  }
  for (const m of text.matchAll(CODE)) {
    add(m.index)
    from = m.index + m[0].length
    if (m[1] !== undefined) style = apply(m[1].split(/[;:]/).map(Number), style)
  }
  add(text.length)
  return out
}
