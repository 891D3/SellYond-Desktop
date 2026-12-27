import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import { assertBuildDeploymentSha } from './src/deployment-sha.js'

const apiOrigin = `http://127.0.0.1:${process.env.SELLYOND_E2E_API_PORT ?? '8787'}`

// 构建期只接受完整提交 SHA；本地开发不设置该变量时使用 local 占位。
assertBuildDeploymentSha(process.env.VITE_DEPLOYMENT_SHA, process.env.NODE_ENV !== 'production')

// https://vite.dev/config/
export default defineConfig({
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
