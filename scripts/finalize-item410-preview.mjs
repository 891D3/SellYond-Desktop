import { copyFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const output = resolve('apps/web/dist-item410-preview')
const route = resolve(output, 'previews/item410-ozon-orders')
await mkdir(route, { recursive: true })
await copyFile(resolve(output, 'index.html'), resolve(route, 'index.html'))
