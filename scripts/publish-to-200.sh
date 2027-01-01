#!/usr/bin/env bash
set -euo pipefail

# 参数和令牌只用于本次上传，不将凭证写入仓库、临时文件或输出。
usage() {
  cat >&2 <<'USAGE'
用法：publish-to-200.sh --channel prod|prerelease|dev --version <v> --platform macos-arm64|macos-x64|windows-x64|linux-x64 --file <path> --sha <git-sha> [--notes <text>] [--url <base-url>]
USAGE
  exit 2
}

channel=
version=
platform=
file_path=
commit_sha=
notes=
base_url="http://${SELLYOND_DEV_HOST:-127.0.0.1}:8088"

while (($#)); do
  case "$1" in
    --channel|--version|--platform|--file|--sha|--notes|--url)
      (($# >= 2)) || usage
      option=$1
      value=$2
      shift 2
      case "$option" in
        --channel) channel=$value ;;
        --version) version=$value ;;
        --platform) platform=$value ;;
        --file) file_path=$value ;;
        --sha) commit_sha=$value ;;
        --notes) notes=$value ;;
        --url) base_url=$value ;;
      esac
      ;;
    *) usage ;;
  esac
done

# 先校验发布元数据和文件，避免把不完整请求发送到上传服务。
case "$channel" in prod|prerelease|dev) ;; *) usage ;; esac
case "$platform" in macos-arm64|macos-x64|windows-x64|linux-x64) ;; *) usage ;; esac
[[ -n "$version" && -n "$file_path" && -f "$file_path" ]] || usage
[[ "$commit_sha" =~ ^[[:xdigit:]]{7,40}$ ]] || { echo '错误：--sha 必须是 7 到 40 位十六进制 Git SHA。' >&2; exit 2; }
[[ "$base_url" =~ ^https?://[^/]+(:[0-9]+)?/?$ ]] || { echo '错误：--url 必须是 HTTP(S) base URL。' >&2; exit 2; }
base_url=${base_url%/}

if [[ -n "${PORTAL_UPLOAD_TOKEN:-}" ]]; then
  token=$PORTAL_UPLOAD_TOKEN
else
  # 令牌文件采用单行原始文本；sed 仅去掉行尾空白，不解析或回显内容。
  token_file="${HOME:?HOME 未设置}/.config/sellyond-portal/token"
  [[ -f "$token_file" && -r "$token_file" ]] || { echo "错误：PORTAL_UPLOAD_TOKEN 未设置且 token 文件不可读：$token_file" >&2; exit 1; }
  token=$(sed 's/[[:space:]]*$//' "$token_file")
fi
[[ -n "$token" ]] || { echo '错误：上传 token 为空。' >&2; exit 1; }

# macOS 与 Linux 分别优先使用其常见的 SHA-256 命令。
if command -v sha256sum >/dev/null 2>&1; then
  file_sha256=$(sha256sum "$file_path" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  file_sha256=$(shasum -a 256 "$file_path" | awk '{print $1}')
else
  echo '错误：需要 sha256sum 或 shasum。' >&2
  exit 1
fi

# 上传使用 Bearer 鉴权和 multipart 表单，端点固定追加 /api/upload。
curl --fail-with-body --show-error --silent \
  --request POST \
  --header "Authorization: Bearer $token" \
  --form-string "channel=$channel" \
  --form-string "version=$version" \
  --form-string "platform=$platform" \
  --form-string "git_sha=$commit_sha" \
  --form-string "sha256=$file_sha256" \
  --form-string "note=$notes" \
  --form "file=@$file_path" \
  "$base_url/api/upload"
