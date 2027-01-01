import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

const pythonHarness = String.raw`
import importlib.util
import io
import os
import sys
import tarfile

scanner_path, archive_path, scenario = sys.argv[1:]
spec = importlib.util.spec_from_file_location("archive_scanner", scanner_path)
scanner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scanner)

with tarfile.open(archive_path, "w:gz") as archive:
    if scenario == "compression-ratio":
        info = tarfile.TarInfo("repo/data.bin")
        info.size = 1024 * 1024
        archive.addfile(info, io.BytesIO(b"0" * info.size))
    elif scenario == "member-count":
        for number in range(3):
            info = tarfile.TarInfo(f"repo/file-{number}")
            info.size = 0
            archive.addfile(info, io.BytesIO(b""))
    elif scenario == "single-file":
        info = tarfile.TarInfo("repo/large.bin")
        info.size = 1024
        archive.addfile(info, io.BytesIO(b"x" * info.size))
    elif scenario == "path-length":
        info = tarfile.TarInfo("repo/" + "x" * 129)
        info.size = 0
        archive.addfile(info, io.BytesIO(b""))
    elif scenario == "path-traversal":
        info = tarfile.TarInfo("repo/../../outside")
        info.size = 0
        archive.addfile(info, io.BytesIO(b""))
    elif scenario == "symlink":
        info = tarfile.TarInfo("repo/link")
        info.type = tarfile.SYMTYPE
        info.linkname = "target"
        archive.addfile(info)
    elif scenario == "special-file":
        info = tarfile.TarInfo("repo/device")
        info.type = tarfile.CHRTYPE
        info.devmajor = 1
        info.devminor = 3
        archive.addfile(info)
    elif scenario == "safe":
        info = tarfile.TarInfo("repo/src/app.ts")
        info.size = 2
        archive.addfile(info, io.BytesIO(b"ok"))

limits = {
    "total_file_bytes": 4096 if scenario == "compression-ratio" else 1024,
    "single_file_bytes": 512 if scenario == "single-file" else 2 * 1024 * 1024,
    "member_count": 2 if scenario == "member-count" else 10,
    "path_bytes": 128,
}
try:
    scanner.scan_archive(archive_path, limits=limits)
except ValueError as error:
    print(str(error))
    raise SystemExit(3)
`

function scanScenario(scenario) {
  const tempRoot = join(process.cwd(), '.local-ci')
  mkdirSync(tempRoot, { recursive: true })
  const directory = mkdtempSync(join(tempRoot, 'ci-archive-test-'))
  const archivePath = join(directory, 'source.tar.gz')
  try {
    return spawnSync('python3', [
      '-c', pythonHarness,
      join(process.cwd(), 'ops/ci/scan-local-ci-archive.py'),
      archivePath,
      scenario,
    ], { encoding: 'utf8', timeout: 10_000 })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('流式扫描在高压缩比文件超过总解压大小预算时拒绝归档', () => {
  const result = scanScenario('compression-ratio')
  assert.equal(result.status, 3, result.stderr)
  assert.match(result.stdout, /累计文件大小超过上限/)
})

test('流式扫描限制归档成员数量', () => {
  const result = scanScenario('member-count')
  assert.equal(result.status, 3, result.stderr)
  assert.match(result.stdout, /成员数量超过上限/)
})

test('流式扫描限制单个文件大小和路径长度', () => {
  for (const [scenario, message] of [
    ['single-file', /单个文件大小超过上限/],
    ['path-length', /路径长度超过上限/],
  ]) {
    const result = scanScenario(scenario)
    assert.equal(result.status, 3, `${scenario}: ${result.stderr}`)
    assert.match(result.stdout, message)
  }
})

test('流式扫描继续拒绝路径穿越、链接和特殊文件', () => {
  for (const [scenario, message] of [
    ['path-traversal', /路径穿越/],
    ['symlink', /包含链接/],
    ['special-file', /特殊文件/],
  ]) {
    const result = scanScenario(scenario)
    assert.equal(result.status, 3, `${scenario}: ${result.stderr}`)
    assert.match(result.stdout, message)
  }
})

test('流式扫描允许普通的小型源码归档', () => {
  const result = scanScenario('safe')
  assert.equal(result.status, 0, result.stderr)
})
