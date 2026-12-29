import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import ui from '@nuxt/ui/vite'

const shared = resolve(__dirname, 'src/shared')

/** The libraries in the output, with their licences. "About" shows them (APP-36). */
const license = { fileName: 'licences.json' }

export default defineConfig({
  main: {
    resolve: { alias: { '@shared': shared } },
    build: { license },
  },
  preload: {
    resolve: { alias: { '@shared': shared } },
    build: {
      license,
      // A sandboxed preload cannot load ES modules (NFR-6).
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: {
    resolve: {
      alias: { '@shared': shared, '@': resolve(__dirname, 'src/renderer') },
    },
    plugins: [
      vue(),
      // Nuxt UI has the Tailwind plugin.
      ui({
        // The root of the renderer build is src/renderer, but the generated theme files go in node_modules of the app.
        root: __dirname,
        // The core sets the theme (APP-5), and theme.ts follows it.
        colorMode: false,
        autoImport: false,
        // components.d.ts has the types. A generated file has paths that depend on the installation.
        components: { dts: false, dirs: [] },
        theme: { defaultVariants: { size: 'sm' } },
        // All icons go in the build, because the app loads nothing from the network. The default scan has no .ts files.
        icon: { clientBundle: { scan: { globInclude: ['src/renderer/**/*.{vue,ts}'] } } },
        experimental: { componentDetection: true },
        ui: {
          colors: { primary: 'webstack', neutral: 'zinc' },
          table: { slots: { separator: 'bg-(--ui-border)' } },
          badge: { compoundVariants: [{ color: 'neutral', variant: 'subtle', class: 'ring-default' }] },
          // A switch that is off has a contrast of 3:1 too.
          switch: { slots: { base: 'data-[state=unchecked]:bg-(--ui-border-accented)' } },
        },
      }),
    ],
    build: {
      license,
      rollupOptions: {
        input: Object.fromEntries(['index', 'editor', 'move'].map((page) => [page, resolve(__dirname, `src/renderer/${page}.html`)])),
      },
    },
  },
})
