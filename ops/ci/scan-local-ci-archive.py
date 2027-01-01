#!/usr/bin/env python3
"""在受限资源内流式检查不可信的 PR 源码归档。"""

import os
import resource
import sys
import tarfile


# 这些上限同时约束归档内容；进程级限制还覆盖 tar/PAX 元数据解析成本。
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
MAX_TOTAL_FILE_BYTES = 512 * 1024 * 1024
MAX_SINGLE_FILE_BYTES = 128 * 1024 * 1024
MAX_MEMBER_COUNT = 20_000
MAX_PATH_BYTES = 4_096
MAX_ADDRESS_SPACE_BYTES = 256 * 1024 * 1024
MAX_CPU_SECONDS = 20


def _apply_process_limits():
    """限制 Python/tarfile 解析器可能使用的宿主内存和 CPU 时间。"""
    resource.setrlimit(resource.RLIMIT_AS, (MAX_ADDRESS_SPACE_BYTES, MAX_ADDRESS_SPACE_BYTES))
    resource.setrlimit(resource.RLIMIT_CPU, (MAX_CPU_SECONDS, MAX_CPU_SECONDS + 1))


def scan_archive(archive_path, *, limits=None):
    """顺序扫描成员，不保留 TarInfo 列表，也不解包归档。"""
    configured = {
        "total_file_bytes": MAX_TOTAL_FILE_BYTES,
        "single_file_bytes": MAX_SINGLE_FILE_BYTES,
        "member_count": MAX_MEMBER_COUNT,
        "path_bytes": MAX_PATH_BYTES,
    }
    if limits:
        configured.update(limits)

    member_count = 0
    total_file_bytes = 0
    try:
        # 流模式避免完整成员列表将所有元数据累计到宿主内存。
        with tarfile.open(archive_path, mode="r|gz") as archive:
            for member in archive:
                member_count += 1
                if member_count > configured["member_count"]:
                    raise ValueError("成员数量超过上限")

                try:
                    path_bytes = len(member.name.encode("utf-8", errors="strict"))
                except UnicodeEncodeError as error:
                    raise ValueError("成员路径不是有效 UTF-8") from error
                if path_bytes > configured["path_bytes"]:
                    raise ValueError("成员路径长度超过上限")

                path_parts = member.name.split("/")
                if (
                    not member.name
                    or member.name.startswith("/")
                    or "\\" in member.name
                    or ".." in path_parts
                ):
                    raise ValueError("归档包含绝对路径或路径穿越")
                if any(
                    part == ".env"
                    or part.startswith(".env.")
                    or part in {".local-ci", "node_modules"}
                    for part in path_parts
                ):
                    raise ValueError("归档包含私有环境文件或运行产物")
                if member.issym() or member.islnk():
                    raise ValueError("归档包含链接")
                if not (member.isfile() or member.isdir()):
                    raise ValueError("归档包含特殊文件")

                if member.isfile():
                    if member.size < 0 or member.size > configured["single_file_bytes"]:
                        raise ValueError("单个文件大小超过上限")
                    total_file_bytes += member.size
                    if total_file_bytes > configured["total_file_bytes"]:
                        raise ValueError("归档累计文件大小超过上限")
    except (OSError, tarfile.TarError) as error:
        raise ValueError("归档格式无效或扫描资源受限") from error


def main():
    if len(sys.argv) != 2:
        print("用法：scan-local-ci-archive.py <archive.tar.gz>", file=sys.stderr)
        return 2
    try:
        archive_size = os.path.getsize(sys.argv[1])
        if archive_size <= 0 or archive_size > MAX_ARCHIVE_BYTES:
            raise ValueError("压缩归档为空或超过 512 MiB")
        _apply_process_limits()
        scan_archive(sys.argv[1])
    except (OSError, ValueError, MemoryError) as error:
        print(f"CI 源码归档检查失败：{error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
