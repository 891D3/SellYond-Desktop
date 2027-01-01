import { copyFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import baseConfig from './vite.config.ts'

const previewPath = '/previews/item410-product-master/'
const publicAssets = new Set(['sellyond-globe-arrow.png', 'sellyond-wordmark-transparent.png', 'brand-mark.svg', 'favicon.svg', 'icons.svg', 'lotmi-ozon-icon.svg'])
/** 预览部署在固定子路径；本插件仅处理构建结果的入口与品牌静态资源。 */
const previewRoutes: Plugin = {
  name: 'item410-product-master-preview-routes',
  configurePreviewServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === previewPath.slice(0, -1)) {
        response.statusCode = 302
        response.setHeader('Location', `${previewPath}${url.search}`)
        response.end()
        return
      }
      const relativePath = url.pathname.startsWith(previewPath)
        ? url.pathname.slice(previewPath.length)
        : publicAssets.has(url.pathname.slice(1)) ? url.pathname.slice(1) : null
      if (relativePath === null) return next()
      try {
        const filePath = resolve(import.meta.dirname, 'dist-item410-product-master-preview', relativePath || 'index.html')
        const content = await readFile(filePath)
        const extension = relativePath ? relativePath.split('.').at(-1) : 'html'
        const contentType = extension === 'html' ? 'text/html' : extension === 'js' ? 'text/javascript' : extension === 'css' ? 'text/css' : extension === 'png' ? 'image/png' : extension === 'svg' ? 'image/svg+xml' : extension === 'woff2' ? 'font/woff2' : 'application/octet-stream'
        response.statusCode = 200
        response.setHeader('Content-Type', contentType)
        response.end(content)
      } catch {
        next()
      }
    })
  },
}
const rootEntry: Plugin = {
  name: 'item410-product-master-preview-root-entry',
  /** 同时保留根入口供 Vite preview 诊断使用，实际访问路径仍在指定子目录。 */
  async closeBundle() {
    const output = resolve(import.meta.dirname, 'dist-item410-product-master-preview')
    await copyFile(resolve(output, 'item410-product-master-preview/index.html'), resolve(output, 'index.html'))
  },
}

export default defineConfig({
  ...baseConfig,
  plugins: [...(baseConfig.plugins ?? []), previewRoutes, rootEntry],
  base: previewPath,
  build: { outDir: resolve(import.meta.dirname, 'dist-item410-product-master-preview'), emptyOutDir: true, cssMinify: false, rollupOptions: { input: { index: resolve(import.meta.dirname, 'item410-product-master-preview/index.html') } } },
})
