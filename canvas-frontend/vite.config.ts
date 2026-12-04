import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const tldrawLicense = readFileSync(new URL('./TLDRAW-LICENSE.md', import.meta.url), 'utf8')

export default defineConfig({
  base: '/canvas-static/',
  esbuild: { jsx: 'automatic' },
  build: {
    assetsDir: 'assets',
    // Keep locale files inside the JavaScript bundle so existing Studio
    // installers can load the canvas through their static-file allowlist.
    assetsInlineLimit: (file) => file.endsWith('.json') ? true : undefined,
    rolldownOptions: {
      output: {
        banner: `/*!\n${tldrawLicense}\n*/`,
        comments: { legal: true },
      },
    },
  },
})
