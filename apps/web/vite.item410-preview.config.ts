import { resolve } from 'node:path'
import { copyFile, readFile } from 'node:fs/promises'
import { defineConfig, type Plugin } from 'vite'
import baseConfig from './vite.config.ts'

const previewPath = '/previews/item410-ozon-orders'
const assetNames = new Set(['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg'])
const previewRoutes: Plugin = {
  name: 'item410-preview-routes',
  configurePreviewServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === previewPath) {
        response.statusCode = 302
        response.setHeader('Location', `${previewPath}/${url.search}`)
        response.end()
        return
      }
      const assetPath = url.pathname.startsWith(`${previewPath}/`) ? url.pathname.slice(previewPath.length + 1) : assetNames.has(url.pathname.slice(1)) ? url.pathname.slice(1) : null
      if (assetPath === null) return next()
      const relativePath = assetPath || 'index.html'
      const filePath = resolve(import.meta.dirname, 'dist-item410-preview', relativePath)
      try {
        const content = await readFile(filePath)
        const type = relativePath.endsWith('.html') ? 'text/html' : relativePath.endsWith('.js') ? 'text/javascript' : relativePath.endsWith('.css') ? 'text/css' : relativePath.endsWith('.png') ? 'image/png' : relativePath.endsWith('.svg') ? 'image/svg+xml' : relativePath.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream'
        response.statusCode = 200
        response.setHeader('Content-Type', type)
        response.end(content)
      } catch {
        next()
      }
    })
  },
}
const rootEntry: Plugin = {
  name: 'item410-preview-root-entry',
  async closeBundle() {
    const output = resolve(import.meta.dirname, 'dist-item410-preview')
    await copyFile(resolve(output, 'item410-preview/index.html'), resolve(output, 'index.html'))
  },
}

export default defineConfig({
  ...baseConfig,
  plugins: [...(baseConfig.plugins ?? []), previewRoutes, rootEntry],
  base: '/previews/item410-ozon-orders/',
  build: { outDir: resolve(import.meta.dirname, 'dist-item410-preview'), emptyOutDir: true, cssMinify: false, rollupOptions: { input: { index: resolve(import.meta.dirname, 'item410-preview/index.html') } } },
})
