import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const requiredNames = [
  'GH_TOKEN',
  'DSH_DEPLOYMENT_URL',
  'DSH_DEPLOYMENT_SHA',
  'DSH_DEPLOYMENT_RUN_ID',
  'DSH_WORKFLOW_RUN_ID',
  'DSH_SMOKE_OUTCOME',
  'GITHUB_REPOSITORY',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_URL',
]
const optionalNames = ['DSH_TEST_EMAIL', 'DSH_TEST_PASSWORD']

/** 使用单引号拼接，确保凭证中的 $、反引号、双引号和反斜杠不会在执行时展开。 */
export function shellAssignment(name, value) {
  return `export ${name}='${value.replaceAll("'", "'\\''")}'`
}

/** 构造本轮专用环境文件和 shell 安全的赋值内容，不访问网络或项目文件。 */
export function buildDshEnvironment(environment = process.env) {
  const runnerTemp = environment.RUNNER_TEMP?.trim()
  if (!runnerTemp) throw new Error('缺少环境变量 RUNNER_TEMP')

  const entries = []
  for (const name of requiredNames) {
    const value = environment[name]?.trim()
    if (!value) throw new Error(`缺少环境变量 ${name}`)
    entries.push([name, value])
  }
  for (const name of optionalNames) {
    const value = environment[name]?.trim()
    if (value) entries.push([name, value])
  }

  return {
    outputPath: resolve(runnerTemp, 'dsh', 'env'),
    content: [
      '# Generated for this DSH run only. Do not print, upload, or commit.',
      ...entries.map(([name, value]) => shellAssignment(name, value)),
      '',
    ].join('\n'),
    count: entries.length,
  }
}

async function main() {
  const environment = buildDshEnvironment()
  await mkdir(dirname(environment.outputPath), { recursive: true, mode: 0o700 })
  await writeFile(environment.outputPath, environment.content, { mode: 0o600 })
  await chmod(environment.outputPath, 0o600)

  console.log(
    `DSH 环境文件已写入 ${environment.outputPath}（权限 600，共 ${environment.count} 项）`,
  )
}

const entryUrl = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === entryUrl) await main()
