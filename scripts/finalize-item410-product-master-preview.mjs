import { copyFile, mkdir, rmdir, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const output = resolve('apps/web/dist-item410-product-master-preview')
const route = resolve(output, 'previews/item410-product-master')
// Vite 的多页入口输出在配置目录；发布目录把入口复制到要求的无尾斜线路径目录。
await mkdir(route, { recursive: true })
await copyFile(resolve(output, 'index.html'), resolve(route, 'index.html'))
// 清掉 Vite 根据输入源码目录生成的单文件中间目录，归档不带额外顶层包装目录。
const nestedEntry = resolve(output, 'item410-product-master-preview/index.html')
await unlink(nestedEntry)
await rmdir(dirname(nestedEntry))
