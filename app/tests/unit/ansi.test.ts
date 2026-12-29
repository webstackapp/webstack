import { describe, expect, it } from 'vitest'
import { ansiSpans } from '../../src/renderer/ansi'

const E = '\u001b'

describe('the colours of program output (PROC-6)', () => {
  it.each([
    ['plain  text', [{ text: 'plain  text', style: {} }]],
    ['', []],
    [`${E}[32m➜${E}[39m  ${E}[1mLocal${E}[22m`, [
      { text: '➜', style: { color: '#4ade80' } }, { text: '  ', style: {} }, { text: 'Local', style: { 'font-weight': '700' } },
    ]],
    [`${E}[1;91;44mx${E}[my`, [{ text: 'x', style: { 'font-weight': '700', color: '#0a0a0a', 'background-color': '#60a5fa' } }, { text: 'y', style: {} }]],
    [`${E}[38;5;196ma${E}[38;5;244mb${E}[38;2;1;2;255mc${E}[48;5;9md`, [
      { text: 'a', style: { color: '#ff0000' } }, { text: 'b', style: { color: '#808080' } }, { text: 'c', style: { color: '#0102ff' } },
      { text: 'd', style: { color: '#0102ff', 'background-color': '#fca5a5' } },
    ]],
    // A code that is cut or not known changes nothing.
    [`${E}[38;5ma${E}[38;2;1mb${E}[73mc`, [{ text: 'a', style: {} }, { text: 'b', style: {} }, { text: 'c', style: {} }]],
    // Cursor codes, a title and a link.
    [`${E}[2K${E}[1Ga${E}]0;title\u0007b${E}]8;;https://a.org${E}\\c${E}]8;;${E}\\`, [{ text: 'a', style: {} }, { text: 'b', style: {} }, { text: 'c', style: {} }]],
    // Inverse colours, with and without colours of their own.
    [`${E}[7ma${E}[31mb${E}[27mc`, [
      { text: 'a', style: { color: '#0a0a0a', 'background-color': '#e5e5e5' } }, { text: 'b', style: { color: '#0a0a0a', 'background-color': '#f87171' } }, { text: 'c', style: { color: '#f87171' } },
    ]],
    // Only dark text is easy to read on the basic colours. Other colours stay.
    [`${E}[30;42ma${E}[39mb${E}[97mc${E}[38;2;1;2;3md`, [
      { text: 'a', style: { color: '#0a0a0a', 'background-color': '#4ade80' } }, { text: 'b', style: { color: '#0a0a0a', 'background-color': '#4ade80' } },
      { text: 'c', style: { color: '#0a0a0a', 'background-color': '#4ade80' } }, { text: 'd', style: { color: '#010203', 'background-color': '#4ade80' } },
    ]],
    [`${E}[30ma${E}[48;2;0;220;130mb${E}[37;40mc`, [
      { text: 'a', style: { color: '#71717a' } }, { text: 'b', style: { color: '#0a0a0a', 'background-color': '#00dc82' } }, { text: 'c', style: { color: '#e4e4e7', 'background-color': '#71717a' } },
    ]],
    // Only the last state of a progress bar.
    ['10%\r50%\r100%\r', [{ text: '100%', style: {} }]],
  ])('%j', (line, spans) => expect(ansiSpans(line)).toEqual(spans))
})
