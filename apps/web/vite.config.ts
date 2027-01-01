import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import { assertBuildDeploymentSha } from './src/deployment-sha.js'

const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8787'}`

// 构建期只接受完整提交 SHA；本地开发不设置该变量时使用 local 占位。
assertBuildDeploymentSha(process.env.VITE_DEPLOYMENT_SHA, process.env.NODE_ENV !== 'production')

// 桌面侧栏版本信息只在构建期注入，开发包读取独立 Tauri 配置；SHA 按指定优先级回退。
const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const desktopConfigPath = process.env.VITE_APP_CHANNEL === 'dev' ? '../desktop/tauri.dev.conf.json' : '../desktop/tauri.conf.json'
const desktopMetadata = JSON.parse(readFileSync(new URL(desktopConfigPath, import.meta.url), 'utf8')) as { version: string; identifier: string }
const appCommit = process.env.VITE_APP_COMMIT || process.env.GITHUB_SHA || (() => {
  try { return execFileSync('git', ['-C', repositoryRoot, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim() }
  catch { return 'unknown' }
})()

// https://vite.dev/config/
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(desktopMetadata.version),
    __APP_COMMIT_SHA__: JSON.stringify(appCommit || 'unknown'),
    __APP_CHANNEL__: JSON.stringify(process.env.VITE_APP_CHANNEL === 'dev' ? 'dev' : 'stable'),
    __TAURI_IDENTIFIER__: JSON.stringify(desktopMetadata.identifier),
  },
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    proxy: {
      '/api': { target: apiOrigin, xfwd: true },
      '/.well-known': { target: apiOrigin, xfwd: true },
      '/oauth/authorize': { target: apiOrigin, xfwd: true },
      '/oauth/token': { target: apiOrigin, xfwd: true },
      '/oauth/revoke': { target: apiOrigin, xfwd: true },
    },
  },
})
