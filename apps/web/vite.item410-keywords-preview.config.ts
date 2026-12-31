import { copyFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import baseConfig from './vite.config.ts'

const previewPath = '/previews/item410-keywords/'
const publicAssets = new Set(['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg'])

/** 提供固定子路径 preview，并保留根入口供 Vite preview 冒烟。 */
const previewRoutes = {
  name: 'item410-keywords-preview-routes',
  configurePreviewServer(server: import('vite').PreviewServer) {
    server.middlewares.use(async (request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === previewPath.slice(0, -1)) {
        response.statusCode = 302
        response.setHeader('Location', `${previewPath}${url.search}`)
        response.end()
        return
      }
      const bareRoute = ['ozon-orders', 'procurement-orders', 'item410-ozon-orders', 'item410-procurement'].some((route) => url.pathname === `${previewPath}${route}`)
      const relativePath = bareRoute ? 'index.html' : url.pathname.startsWith(previewPath) ? url.pathname.slice(previewPath.length) : publicAssets.has(url.pathname.slice(1)) ? url.pathname.slice(1) : null
      if (relativePath === null) return next()
      try {
        const filePath = resolve(import.meta.dirname, 'dist-item410-keywords-preview', relativePath || 'index.html')
        const content = await import('node:fs/promises').then(({ readFile }) => readFile(filePath))
        const extension = relativePath ? relativePath.split('.').at(-1) : 'html'
        response.statusCode = 200
        response.setHeader('Content-Type', extension === 'html' ? 'text/html' : extension === 'js' ? 'text/javascript' : extension === 'css' ? 'text/css' : extension === 'png' ? 'image/png' : extension === 'svg' ? 'image/svg+xml' : extension === 'woff2' ? 'font/woff2' : 'application/octet-stream')
        response.end(content)
      } catch { next() }
    })
  },
}
const rootEntry: Plugin = {
  name: 'item410-keywords-preview-root-entry',
  /** 保留根入口供 Vite preview 诊断，实际应用仍从固定预览子路径加载。 */
  async closeBundle() {
    const output = resolve(import.meta.dirname, 'dist-item410-keywords-preview')
    await copyFile(resolve(output, 'item410-keywords-preview/index.html'), resolve(output, 'index.html'))
  },
}

export default defineConfig({
  ...baseConfig,
  plugins: [...(baseConfig.plugins ?? []), previewRoutes, rootEntry],
  base: previewPath,
  build: { outDir: resolve(import.meta.dirname, 'dist-item410-keywords-preview'), emptyOutDir: true, cssMinify: false, rollupOptions: { input: { index: resolve(import.meta.dirname, 'item410-keywords-preview/index.html') } } },
})
