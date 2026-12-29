// Draws the icon of the app in app/build and the icons of the tray in
// app/resources/tray. Run it again only after a change of the drawing. It needs
// a browser for Playwright:
//   pnpm --filter @webstack/app exec playwright install chromium
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scripts = dirname(fileURLToPath(import.meta.url))
const app = join(scripts, '../app')
const { chromium } = createRequire(join(app, 'package.json'))('@playwright/test')
const out = join(app, 'resources/tray')

// Small sizes have their own drawings, with each edge on a pixel. All values are
// pixels: `at` is the free space around the mark, `gap` the width of a joint,
// `rows` the heights of the three blocks, `rise` the height of a key, `keys` the
// distance of the two keys from the left edge, and `key` their width.
const TILE = {
  16: { at: 2, gap: 1, rows: [4, 3, 3], rise: 2, keys: [2, 7], key: 3 },
  20: { at: 3, gap: 1, rows: [4, 4, 4], rise: 2, keys: [2, 8], key: 4 },
  24: { at: 3, gap: 1, rows: [6, 5, 5], rise: 3, keys: [3, 10], key: 5 },
}
const TRAY = {
  16: { at: 1, gap: 1, rows: [4, 5, 3], rise: 2, keys: [3, 8], key: 3, badge: 4 },
  18: { at: 1, gap: 1, rows: [5, 5, 4], rise: 2, keys: [3, 9], key: 4, badge: 4 },
  20: { at: 1, gap: 1, rows: [5, 6, 5], rise: 3, keys: [3, 10], key: 5, badge: 5 },
  24: { at: 2, gap: 1, rows: [6, 6, 6], rise: 3, keys: [3, 11], key: 5, badge: 6 },
}
// GNOME makes this icon smaller, and then a line of one pixel is too pale on a light bar.
const LINUX_IDLE = { 24: { at: 1, gap: 2, rows: [7, 7, 4], rise: 2, keys: [4, 12], key: 5, badge: 6 } }

/** The drawing for a size, or for half of it. A size of 40 or more in a tile uses the master. */
const gridOf = (grids, size) => (grids[size] ? size : grids[size / 2] ? size / 2 : undefined)

/** Three blocks. Each joint has a key at a different place. */
function blocks(size, { at, gap, rows, rise, keys, key }) {
  const end = size - at
  const [left, right] = keys.map((k) => at + k)
  const joint1 = at + rows[0]
  const joint2 = joint1 + gap + rows[1]
  /** The lower edge of a block, from right to left, with the notch for a key. */
  const under = (y, x) => `V${y}H${x + key + gap}V${y - rise}H${x - gap}V${y}H${at}Z`
  /** The upper edge of a block, from left to right, with its key. */
  const over = (y, x) => `M${at} ${y}H${x}V${y - rise}H${x + key}V${y}H${end}`
  return [
    `M${at} ${at}H${end}${under(joint1, left)}`,
    `${over(joint1 + gap, left)}${under(joint2, right)}`,
    `${over(joint2 + gap, right)}V${end}H${at}Z`,
  ]
}

/** A mask that leaves only the joints and a frame around the blocks. */
function outline(size, grid) {
  const { at, gap } = grid
  const square = (from) => `<rect x="${from}" y="${from}" width="${size - 2 * from}" height="${size - 2 * from}" fill="#fff"/>`
  return `<clipPath id="i">${square(at + gap)}</clipPath><mask id="o">${square(at)}<path d="${blocks(size, grid).join('')}" fill="#000" clip-path="url(#i)"/></mask>`
}

/** A project that runs fills the blocks. The badge has a free ring around it. */
function tray({ state, main, badge, mark, size, grids = TRAY }) {
  const n = gridOf(grids, size)
  const grid = grids[n]
  const r = grid.badge
  const x = n - r
  const ring = `<mask id="m"><rect width="${n}" height="${n}" fill="#fff"/><circle cx="${x}" cy="${r}" r="${r + 1}" fill="#000"/></mask>`
  const top = Math.round(r * 0.3)
  const bar = Math.ceil(r * 0.8)
  const sign = `M${x - 1} ${top}h2v${bar}h-2zM${x - 1} ${top + bar + 1}h2v${Math.floor(r / 3)}h-2z`
  const hole = `<mask id="s"><rect width="${n}" height="${n}" fill="#fff"/><path d="${sign}" fill="#000"/></mask>`
  const shape =
    state === 'idle'
      ? `<rect width="${n}" height="${n}" fill="${main}" mask="url(#o)"/>`
      : `<path d="${blocks(n, grid).join('')}" fill="${main}" ${state === 'problem' ? 'mask="url(#m)"' : ''}/>`
  const disc = `<circle cx="${x}" cy="${r}" r="${r}" fill="${badge}" ${mark ? '' : 'mask="url(#s)"'}/>${mark ? `<path d="${sign}" fill="${mark}"/>` : ''}`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${n} ${n}">
<defs>${outline(n, grid)}${ring}${hole}</defs>${shape}${state === 'problem' ? disc : ''}</svg>`
}

// The colours have a contrast of 3:1 or more on a light and on a dark taskbar.
const COLOURS = { idle: '#757580', running: '#17917f', problem: '#17917f' }
const SETS = [
  // macOS uses only the shape, and colours it for the menu bar.
  { name: (s) => `${s}Template`, base: 18, scales: [1, 2], colours: () => ({ main: '#000', badge: '#000' }) },
  { name: (s) => s, base: 16, scales: [1, 1.25, 1.5, 2], colours: (s) => ({ main: COLOURS[s], badge: '#e08a00', mark: '#fff' }) },
  { name: (s) => `${s}-linux`, base: 24, scales: [1, 2], colours: (s) => ({ main: COLOURS[s], badge: '#e08a00', mark: '#fff', ...(s === 'idle' && { grids: LINUX_IDLE }) }) },
]

const master = readFileSync(join(scripts, 'icon.svg'), 'utf8')

/** `margin`: macOS has free space around the tile (100 of 1024). */
function appIcon(size, margin = 0) {
  const n = size < 40 ? gridOf(TILE, size) : undefined
  if (!n) {
    const free = (1024 * margin) / (1024 - 2 * margin)
    const edge = 1024 + 2 * free
    return master.replace('viewBox="0 0 1024 1024"', `width="${size}" height="${size}" viewBox="${-free} ${-free} ${edge} ${edge}"`)
  }
  const colours = ['#fff', '#8fe6d0', '#35bfa2']
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${n} ${n}">
<rect width="${n}" height="${n}" rx="${n * 0.225}" fill="#135764"/>${blocks(n, TILE[n]).map((d, i) => `<path d="${d}" fill="${colours[i]}"/>`).join('')}</svg>`
}

/** An .ico file. The sizes below 256 are bitmaps, because some tools do not read a small PNG there. */
function ico(images) {
  const files = images.map(({ size, png, rgba }) => {
    if (size === 256) return png
    const header = Buffer.alloc(40)
    header.writeUInt32LE(40, 0)
    header.writeInt32LE(size, 4)
    header.writeInt32LE(size * 2, 8)
    header.writeUInt16LE(1, 12)
    header.writeUInt16LE(32, 14)
    const pixels = Buffer.alloc(size * size * 4)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const from = (y * size + x) * 4
        const to = ((size - 1 - y) * size + x) * 4
        pixels.set([rgba[from + 2], rgba[from + 1], rgba[from], rgba[from + 3]], to)
      }
    }
    // The old one-bit mask stays empty: the bitmap has its own transparency.
    return Buffer.concat([header, pixels, Buffer.alloc(Math.ceil(size / 32) * 4 * size)])
  })
  const head = Buffer.alloc(6 + 16 * files.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(files.length, 4)
  let offset = head.length
  files.forEach((file, i) => {
    const at = 6 + 16 * i
    head[at] = head[at + 1] = images[i].size % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(file.length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += file.length
  })
  return Buffer.concat([head, ...files])
}

mkdirSync(out, { recursive: true })
const browser = await chromium.launch()
const page = await browser.newPage()
const draw = async (size, picture, path) => {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${picture}`)
  return page.screenshot({ path, omitBackground: true })
}
const pixels = (png) =>
  page.evaluate(async (data) => {
    const image = await createImageBitmap(await (await fetch(data)).blob())
    const context = new OffscreenCanvas(image.width, image.height).getContext('2d')
    context.drawImage(image, 0, 0)
    return [...context.getImageData(0, 0, image.width, image.height).data]
  }, `data:image/png;base64,${png.toString('base64')}`)

await draw(1024, appIcon(1024), join(app, 'build/icon.png'))
// Linux desktops look only in the folders of the usual sizes.
for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) await draw(size, appIcon(size), join(app, `build/icons/${size}x${size}.png`))
await draw(1024, appIcon(1024, 100), join(app, 'build/icon-mac.png'))
// Windows takes the nearest size from one file.
const images = []
for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) {
  const png = await draw(size, appIcon(size))
  images.push({ size, png, rgba: await pixels(png) })
}
writeFileSync(join(app, 'build/icon.ico'), ico(images))
for (const { name, base, scales, colours } of SETS) {
  for (const state of ['idle', 'running', 'problem']) {
    for (const scale of scales) {
      const size = base * scale
      await draw(size, tray({ state, size, ...colours(state) }), join(out, `${name(state)}${scale === 1 ? '' : `@${scale}x`}.png`))
    }
  }
}
await browser.close()
