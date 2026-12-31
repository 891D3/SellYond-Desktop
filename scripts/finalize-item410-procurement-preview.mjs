import { copyFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const output = resolve('apps/web/dist-item410-procurement-preview')
const route = resolve(output, 'previews/item410-procurement')
await mkdir(route, { recursive: true })
await copyFile(resolve(output, 'item410-procurement-preview/index.html'), resolve(route, 'index.html'))
await copyFile(resolve(route, 'index.html'), resolve(output, 'index.html'))
await rm(resolve(output, 'item410-procurement-preview'), { recursive: true, force: true })
const assets = await readdir(resolve(output, 'assets'))
const rootLogoReferences = []
for (const name of assets.filter((asset) => /\.(?:js|css)$/.test(asset))) {
  const contents = await readFile(resolve(output, 'assets', name), 'utf8')
  if (/['"`]\/(?:sellyond-globe-arrow|sellyond-wordmark-transparent)\.png/.test(contents)) rootLogoReferences.push(name)
}
if (rootLogoReferences.length) throw new Error(`Root-absolute brand assets remain in bundle: ${rootLogoReferences.join(', ')}`)
const archive = resolve('apps/web/dist-item410-procurement-preview.tar.gz')
execFileSync('tar', ['-czf', archive, '-C', output, '.'], { stdio: 'inherit' })
