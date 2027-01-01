import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

const packageJson = JSON.parse(await readFile('package.json', 'utf8'))
const localCi = await readFile('scripts/local-ci.mjs', 'utf8')
const localCiVm = await readFile('scripts/local-ci-vm.mjs', 'utf8')
const localCiCachePolicy = await readFile('scripts/local-ci-cache-policy.mjs', 'utf8')
const localCiShell = await readFile('ops/ci/run-local-ci-vm.sh', 'utf8')
const cacheIsolation = await readFile('ops/ci/test-cache-overlay-isolation.sh', 'utf8')
const archiveScanner = await readFile('ops/ci/scan-local-ci-archive.py', 'utf8')
const localCiGuest = await readFile('ops/ci/run-local-ci-guest.sh', 'utf8')
const localDev = await readFile('scripts/local-dev-stack.mjs', 'utf8')
const localConfig = await readFile('scripts/local-dev-config.mjs', 'utf8')

test('GitHub 仅托管仓库，不再含有活动 Actions workflow', async () => {
  const entries = await readdir('.github/workflows')
  assert.deepEqual(entries.filter((entry) => /\.(yml|yaml)$/i.test(entry)), [])
  assert.match(await readFile('.github/workflows/README.md', 'utf8'), /ADR 0046/)
})

test('package scripts 提供固定 main、分支临时服务和本地 CI 入口', () => {
  assert.equal(packageJson.scripts['dev:main'], 'node scripts/local-dev-stack.mjs main')
  assert.equal(packageJson.scripts['dev:branch'], 'node scripts/local-dev-stack.mjs branch')
  assert.equal(packageJson.scripts['ci:local'], 'node scripts/local-ci-vm.mjs')
  assert.equal(packageJson.scripts['ci:local:guest'], 'node scripts/local-ci.mjs --guest')
})

test('main 端口固定，分支端口动态分配并避开 main/E2E 端口', () => {
  assert.match(localDev, /web: 5173, api: 8787/)
  assert.match(localDev, /findAvailablePort\(reservedPorts\)/)
  assert.match(localDev, /4174, 8788, 8790, 8791/)
  assert.match(localDev, /mode === 'main' && branch !== 'main'/)
  assert.match(localDev, /mode === 'branch' && branch === 'main'/)
})

test('Web 可从服务器网络接口访问，API 仅监听 loopback', () => {
  assert.match(localDev, /const webHost = '0\.0\.0\.0'/)
  assert.match(localDev, /const apiHost = '127\.0\.0\.1'/)
  assert.match(localDev, /--strictPort/)
  assert.match(localDev, /body\.database === 'ok'/)
})

test('功能分支从本地 main worktree 读取共享私有配置并 fail closed 限制测试库', () => {
  assert.match(localConfig, /git', \['worktree', 'list', '--porcelain'\]/)
  assert.match(localConfig, /path\.join\(mainCheckout, '\.env\.local'\)/)
  assert.match(localConfig, /process\.loadEnvFile\(environmentFile\)/)
  assert.match(localConfig, /127\.0\.0\.1', 'localhost'/)
  assert.match(localConfig, /sellyond_dev_test/)
})

test('本地 CI 顺序运行自动化、类型、lint、构建、数据库和真实 E2E 检查', () => {
  for (const script of [
    'install', 'test:automation', 'typecheck', 'lint', 'build',
    'check:ephemeral-api', 'test:e2e:locked',
  ]) assert.ok(localCi.includes(script), `缺少本地 CI 步骤 ${script}`)
  assert.match(localCi, /--frozen-lockfile/)
  assert.match(localCi, /失败都立即终止/)
  assert.match(localCiVm, /run-local-ci-vm\.sh/)
  assert.match(localCi, /只能由受控的一次性本地 CI VM 启动/)
})

test('依赖与 Chromium 使用国内镜像直连，不经过代理', () => {
  assert.match(localCi, /--registry=https:\/\/registry\.npmmirror\.com/)
  assert.match(localCi, /PLAYWRIGHT_DOWNLOAD_HOST: 'https:\/\/cdn\.npmmirror\.com\/binaries\/playwright'/)
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    assert.match(localCi, new RegExp(`${name}:`))
  }
})

test('本地 CI 使用一次性 8 vCPU/8 GiB VM、16 GiB 工作盘和独立依赖缓存盘', () => {
  assert.match(localCiShell, /\$\{SELLYOND_CI_VM_CPUS:-8\}/)
  assert.match(localCiShell, /\$\{SELLYOND_CI_VM_MEMORY_MIB:-8192\}/)
  assert.match(localCiShell, /disk_size=16G/)
  assert.match(localCiShell, /cache\.qcow2/)
  assert.match(localCiShell, /--exclude=\.env/)
  assert.match(localCiShell, /--exclude=node_modules/)
  assert.match(localCiShell, /guestfwd=tcp:\$\{SELLYOND_GUEST_DB_HOST:-127\.0\.0\.1\}:5432/)
  assert.match(localCiShell, /SELLYOND_GUEST_DB_HOST:-127\.0\.0\.1/)
  assert.match(localCiShell, /local-ci-ready/)
  assert.match(localCiShell, /\\\$cache_disk/)
  assert.match(localCiGuest, /DATABASE_SSL=disable/)
  assert.match(localCiGuest, /registry\.npmmirror\.com/)
  assert.match(localCiGuest, /initial-branch=main/)
  assert.match(localCiShell, /rmdir "\$instance"/)
  assert.match(localCiShell, /scan-local-ci-archive\.py/)
  assert.match(localCiShell, /cache-v2\.base\.qcow2/)
  assert.match(localCiShell, /chmod 0400 "\$cache_base"/)
  assert.match(localCiShell, /cache-overlay\.qcow2/)
  assert.match(localCiShell, /test-cache-overlay-isolation\.sh/)
  assert.match(localCiShell, /file="\$instance\/cache-overlay\.qcow2"/)
  assert.match(localCiShell, /SELLYOND_CI_CACHE_PROMOTE/)
  assert.match(localCiShell, /qemu-img convert -f qcow2 -O qcow2/)
  assert.match(localCiShell, /qemu-img check -f qcow2/)
  assert.match(localCiVm, /refs\/remotes\/origin\/main/)
  assert.match(localCiVm, /SELLYOND_CI_CACHE_PROMOTE = '1'/)
  assert.match(localCiCachePolicy, /upstreamRef === 'origin\/main'/)
  assert.match(cacheIsolation, /first\.qcow2/)
  assert.match(cacheIsolation, /second\.qcow2/)
  assert.match(cacheIsolation, /read -P 0xa5/)
  assert.match(cacheIsolation, /read -P 0x00/)
  assert.match(cacheIsolation, /promoted\.qcow2/)
  assert.match(archiveScanner, /mode="r\|gz"/)
  assert.doesNotMatch(archiveScanner, /getmembers\(/)
  assert.match(archiveScanner, /MAX_TOTAL_FILE_BYTES = 512 \* 1024 \* 1024/)
  assert.match(archiveScanner, /MAX_SINGLE_FILE_BYTES = 128 \* 1024 \* 1024/)
  assert.match(archiveScanner, /MAX_MEMBER_COUNT = 20_000/)
  assert.match(archiveScanner, /MAX_PATH_BYTES = 4_096/)
  assert.match(archiveScanner, /RLIMIT_AS/)
  assert.match(archiveScanner, /RLIMIT_CPU/)
})

test('本地开发与 CI 不读取 GitHub token、不派发 Actions 或触发部署', () => {
  for (const source of [localCi, localCiVm, localCiShell, localDev, localConfig]) {
    assert.doesNotMatch(source, /GITHUB_TOKEN|workflow_dispatch|gh api|run-jit-vm/)
  }
})
