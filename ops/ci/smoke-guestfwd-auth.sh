#!/usr/bin/env bash
set -euo pipefail
set +x

# 用与真实 JIT 相同的数据库配置重定向和 guestfwd 通道，在一次性 VM 中完成 SCRAM 登录与只读 SQL。
# 凭证仅经 0600 临时文件及只读 seed 盘传入，任何命令都不得打印连接串或密码。
base_dir="${BASE_DIR:-/opt/sellyond-actions-runner}"
config_file="${LOCAL_DATABASE_ENV_FILE:-$base_dir/local-test-database.env}"
image_file="${TEMPLATE_IMAGE:-$base_dir/images/noble-ci-template.qcow2}"
source_archive="${CI_SOURCE_ARCHIVE:-}"
lock_file="$base_dir/ci-vm.lock"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
smoke_cpus=2
smoke_memory_mib=2048
smoke_disk=12G

for command in cloud-localds flock nc node pgrep qemu-img qemu-system-x86_64 scp ssh ssh-keygen; do
  command -v "$command" >/dev/null 2>&1 || {
    printf '缺少数据库认证 smoke 命令：%s\n' "$command" >&2
    exit 2
  }
done
[[ -r "$image_file" && -r "$config_file" ]] || {
  echo 'CI 模板或私有本机数据库配置不可读。' >&2
  exit 2
}
[[ ! -L "$config_file" ]] || { echo '数据库私有配置不能是符号链接。' >&2; exit 2; }
if [[ -n "$source_archive" ]]; then
  [[ -r "$source_archive" && ! -L "$source_archive" ]] || {
    echo 'CI 源码归档不可读或为符号链接。' >&2
    exit 2
  }
  archive_size="$(stat -c '%s' "$source_archive")"
  [[ "$archive_size" =~ ^[0-9]+$ ]] && (( archive_size <= 104857600 )) || {
    echo 'CI 源码归档超过 100 MiB。' >&2
    exit 2
  }
  smoke_cpus=4
  smoke_memory_mib=5734
  smoke_disk=16G
fi
[[ -e /dev/kvm && -r /dev/kvm && -w /dev/kvm ]] || {
  echo '当前执行账号没有可用的 KVM 权限。' >&2
  exit 2
}

# 使用与 JIT 相同的 VM 锁并保守拒绝任何活动 QEMU 或未清理状态。
exec 8>"$lock_file"
flock -n 8 || { echo '另一个 VM 任务正在运行。' >&2; exit 75; }
for state_file in "$base_dir/vm.json" "$base_dir/vm.pid" "$base_dir/persistent/runtime/vm.json"; do
  [[ ! -e "$state_file" ]] || {
    printf '存在 VM 状态文件，拒绝启动认证 smoke：%s\n' "$state_file" >&2
    exit 3
  }
done
if pgrep -f '^qemu-system-x86_64' >/dev/null; then
  echo '检测到其他 QEMU VM，拒绝并发启动认证 smoke。' >&2
  exit 3
fi

# 不 source 私有 env 文件，避免把其内容当作 shell 代码执行。
mapfile -t config_lines < "$config_file"
if (( ${#config_lines[@]} != 1 )) || [[ "${config_lines[0]:-}" != DATABASE_URL=* ]]; then
  echo '私有数据库配置格式不符合要求。' >&2
  exit 2
fi
database_url="${config_lines[0]#DATABASE_URL=}"
[[ -n "$database_url" ]] || { echo '私有数据库配置为空。' >&2; exit 2; }

umask 077
instance_dir="$(mktemp -d "$base_dir/instances/guestfwd-auth.XXXXXX")"
vm_pid=''
cleanup() {
  local attempt exit_status=$?
  if [[ -n "$vm_pid" ]] && kill -0 "$vm_pid" 2>/dev/null; then
    kill -TERM "$vm_pid" 2>/dev/null || true
    for attempt in $(seq 1 15); do
      kill -0 "$vm_pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$vm_pid" 2>/dev/null; then
      echo '认证 smoke VM 未能确认退出；保留临时目录供运维检查。' >&2
      return 0
    fi
    wait "$vm_pid" 2>/dev/null || true
  fi

  if (( exit_status != 0 )) && [[ -f "$instance_dir/serial.log" ]]; then
    printf 'guestfwd authenticated smoke failed with exit=%s; recent VM serial output follows:\n' "$exit_status" >&2
    tail -n 40 "$instance_dir/serial.log" >&2 || true
  fi

  # 仅回收本次唯一目录；QEMU 已确认退出后删除包含凭证的临时 seed。
  for file in disk.qcow2 seed.img user-data meta-data id_ed25519 id_ed25519.pub pg-auth-check.py run-ci-smoke.sh serial.log; do
    [[ ! -f "$instance_dir/$file" ]] || unlink "$instance_dir/$file"
  done
  rmdir "$instance_dir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 先用仓库同一校验器限制数据库角色、库名、主机和端口，再改写为 guestfwd 地址。
if ! DATABASE_URL="$database_url" node "$script_dir/local-test-database.mjs" "$instance_dir/database-url"; then
  unset database_url
  echo 'CI 本机数据库配置校验失败，拒绝启动 VM。' >&2
  exit 2
fi
unset database_url
guest_database_url_b64="$(base64 -w0 "$instance_dir/database-url")"
unlink "$instance_dir/database-url"

# 普通认证 smoke 使用 2 vCPU/2 GiB；完整 CI 使用与 JIT 相同的 4 vCPU/5734 MiB。
# 两种模式都要求宿主额外保留至少 512 MiB 内存与 5 GiB 磁盘。
host_cpus="$(getconf _NPROCESSORS_ONLN)"
host_memory_mib="$(awk '$1 == "MemAvailable:" { print int($2 / 1024); found=1; exit } END { if (!found) exit 1 }' /proc/meminfo)"
host_disk_mib="$(df -Pm "$base_dir" | awk 'NR == 2 { print $4 }')"
required_cpus="$smoke_cpus"
required_memory_mib=$((smoke_memory_mib + 512))
required_disk_mib=$(( ${smoke_disk%G} * 1024 + 5120 ))
if (( host_cpus < required_cpus || host_memory_mib < required_memory_mib || host_disk_mib < required_disk_mib )); then
  unset guest_database_url_b64
  echo '宿主机资源不足以安全启动 guestfwd 认证 smoke VM。' >&2
  exit 3
fi

ssh-keygen -q -t ed25519 -N '' -C sellyond-guestfwd-auth-smoke -f "$instance_dir/id_ed25519"
public_key="$(cat "$instance_dir/id_ed25519.pub")"
cat > "$instance_dir/user-data" <<USERDATA
#cloud-config
users:
  - name: runner
    groups: sudo
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $public_key
ssh_pwauth: false
write_files:
  - path: /run/sellyond-database-url
    owner: runner:runner
    permissions: '0600'
    encoding: b64
    content: $guest_database_url_b64
USERDATA
unset guest_database_url_b64
printf 'instance-id: sellyond-guestfwd-auth-%s\n' "$$" > "$instance_dir/meta-data"

# Python 仅使用标准库实现 PostgreSQL SCRAM-SHA-256 和简单查询，不安装依赖、不显示凭证。
cat > "$instance_dir/pg-auth-check.py" <<'PYTHON'
import base64
import hashlib
import hmac
import os
import secrets
import socket
import struct
from urllib.parse import unquote, urlsplit


def read_exact(connection, count):
    result = bytearray()
    while len(result) < count:
        part = connection.recv(count - len(result))
        if not part:
            raise RuntimeError("PostgreSQL closed the connection early")
        result.extend(part)
    return bytes(result)


def receive_message(connection):
    message_type = read_exact(connection, 1)
    length = struct.unpack("!I", read_exact(connection, 4))[0]
    if length < 4 or length > 1_048_576:
        raise RuntimeError("Invalid PostgreSQL message length")
    return message_type, read_exact(connection, length - 4)


def send_message(connection, message_type, body):
    connection.sendall(message_type + struct.pack("!I", len(body) + 4) + body)


def parse_fields(payload):
    result = {}
    for field in payload.split(b","):
        name, separator, value = field.partition(b"=")
        if not separator:
            raise RuntimeError("Invalid SCRAM field")
        result[name.decode("ascii")] = value.decode("ascii")
    return result


def main():
    with open("/run/sellyond-database-url", encoding="utf-8") as source:
        url = urlsplit(source.read().strip())
    username = unquote(url.username or "")
    database = unquote(url.path.lstrip("/"))
    password = unquote(url.password or "")
    if (url.scheme not in ("postgres", "postgresql") or url.hostname != os.environ.get("SELLYOND_GUEST_DB_HOST", "127.0.0.1")
            or url.port != 5432 or username != "sellyond_dev_test"
            or database != "sellyond_dev_test" or not password):
        raise RuntimeError("Unexpected isolated CI database target")

    with socket.create_connection(("${SELLYOND_GUEST_DB_HOST:-127.0.0.1}", 5432), timeout=8) as connection:
        connection.settimeout(8)
        parameters = (b"user\0" + username.encode() + b"\0database\0" + database.encode()
                      + b"\0client_encoding\0UTF8\0\0")
        startup = struct.pack("!I", 196608) + parameters
        connection.sendall(struct.pack("!I", len(startup) + 4) + startup)

        message_type, payload = receive_message(connection)
        if message_type != b"R" or len(payload) < 4 or struct.unpack("!I", payload[:4])[0] != 10:
            raise RuntimeError("PostgreSQL did not offer SASL authentication")
        mechanisms = payload[4:].rstrip(b"\0").split(b"\0")
        if b"SCRAM-SHA-256" not in mechanisms:
            raise RuntimeError("PostgreSQL did not offer SCRAM-SHA-256")

        client_nonce = base64.b64encode(secrets.token_bytes(18)).decode("ascii").rstrip("=")
        client_first_bare = f"n=,r={client_nonce}"
        client_first = "n,," + client_first_bare
        initial = b"SCRAM-SHA-256\0" + struct.pack("!I", len(client_first)) + client_first.encode()
        send_message(connection, b"p", initial)

        message_type, payload = receive_message(connection)
        if message_type != b"R" or len(payload) < 4 or struct.unpack("!I", payload[:4])[0] != 11:
            raise RuntimeError("PostgreSQL SCRAM continuation was not received")
        server_first = payload[4:].decode("ascii")
        server_fields = parse_fields(server_first.encode("ascii"))
        server_nonce = server_fields.get("r", "")
        if not server_nonce.startswith(client_nonce) or len(server_nonce) <= len(client_nonce):
            raise RuntimeError("PostgreSQL SCRAM nonce mismatch")
        salt = base64.b64decode(server_fields["s"], validate=True)
        iterations = int(server_fields["i"])
        if not 1 <= iterations <= 10_000_000:
            raise RuntimeError("PostgreSQL SCRAM iteration count is invalid")

        salted_password = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, iterations)
        client_key = hmac.new(salted_password, b"Client Key", hashlib.sha256).digest()
        stored_key = hashlib.sha256(client_key).digest()
        final_without_proof = f"c=biws,r={server_nonce}"
        auth_message = f"{client_first_bare},{server_first},{final_without_proof}".encode()
        client_signature = hmac.new(stored_key, auth_message, hashlib.sha256).digest()
        proof = bytes(left ^ right for left, right in zip(client_key, client_signature))
        server_key = hmac.new(salted_password, b"Server Key", hashlib.sha256).digest()
        expected_server_signature = base64.b64encode(
            hmac.new(server_key, auth_message, hashlib.sha256).digest()
        ).decode("ascii")
        client_final = final_without_proof + ",p=" + base64.b64encode(proof).decode("ascii")
        send_message(connection, b"p", client_final.encode())

        message_type, payload = receive_message(connection)
        if message_type != b"R" or len(payload) < 4 or struct.unpack("!I", payload[:4])[0] != 12:
            raise RuntimeError("PostgreSQL SCRAM final response was not received")
        final_fields = parse_fields(payload[4:])
        if not hmac.compare_digest(final_fields.get("v", ""), expected_server_signature):
            raise RuntimeError("PostgreSQL SCRAM server signature mismatch")

        while True:
            message_type, payload = receive_message(connection)
            if message_type == b"E":
                raise RuntimeError("PostgreSQL rejected authenticated startup")
            if message_type == b"Z":
                break
        send_message(connection, b"Q", b"SELECT current_database(), current_user;\0")

        saw_expected_row = False
        while True:
            message_type, payload = receive_message(connection)
            if message_type == b"E":
                raise RuntimeError("PostgreSQL rejected read-only identity query")
            if message_type == b"D":
                count = struct.unpack("!H", payload[:2])[0]
                cursor = 2
                values = []
                for _ in range(count):
                    size = struct.unpack("!I", payload[cursor:cursor + 4])[0]
                    cursor += 4
                    values.append(payload[cursor:cursor + size].decode())
                    cursor += size
                saw_expected_row = values == ["sellyond_dev_test", "sellyond_dev_test"]
            if message_type == b"Z":
                break
        if not saw_expected_row:
            raise RuntimeError("PostgreSQL identity did not match the isolated test role")


try:
    main()
except Exception as error:
    # 错误信息仅报告异常类型，避免任何驱动或解析错误携带凭证内容。
    print("guestfwd authenticated SQL: failed (" + type(error).__name__ + ")")
    raise SystemExit(1)
print("guestfwd authenticated SQL: ok")
PYTHON

cloud-localds "$instance_dir/seed.img" "$instance_dir/user-data" "$instance_dir/meta-data"
qemu-img create -q -f qcow2 -F qcow2 -b "$image_file" "$instance_dir/disk.qcow2" "$smoke_disk"
vm_port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

qemu-system-x86_64 -name "sellyond-guestfwd-auth-$$" -accel kvm -machine q35 -cpu host \
  -smp "$smoke_cpus" -m "$smoke_memory_mib" \
  -drive file="$instance_dir/disk.qcow2",if=virtio,format=qcow2 \
  -drive file="$instance_dir/seed.img",if=virtio,format=raw,readonly=on \
  -cdrom /usr/share/OVMF/OVMF_CODE_4M.fd \
  -netdev "user,id=net0,hostfwd=tcp:127.0.0.1:$vm_port-:22,guestfwd=tcp:${SELLYOND_GUEST_DB_HOST:-127.0.0.1}:5432-cmd:nc 127.0.0.1 5432" \
  -device virtio-net-pci,netdev=net0 -display none \
  -serial file:"$instance_dir/serial.log" -monitor none -no-reboot &
vm_pid=$!

ssh_options=(-i "$instance_dir/id_ed25519" -p "$vm_port" -o BatchMode=yes -o ConnectTimeout=3 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
ssh_ready=false
for attempt in $(seq 1 90); do
  if ssh "${ssh_options[@]}" runner@127.0.0.1 true >/dev/null 2>&1; then
    ssh_ready=true
    break
  fi
  if ! kill -0 "$vm_pid" 2>/dev/null; then
    echo 'guestfwd 认证 smoke VM 在 SSH 就绪前退出。' >&2
    tail -n 40 "$instance_dir/serial.log" >&2 || true
    exit 1
  fi
  sleep 2
done
if [[ "$ssh_ready" != true ]]; then
  echo 'guestfwd 认证 smoke VM SSH 启动超时。' >&2
  tail -n 40 "$instance_dir/serial.log" >&2 || true
  exit 124
fi

scp -q -i "$instance_dir/id_ed25519" -P "$vm_port" -o BatchMode=yes \
  -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o LogLevel=ERROR "$instance_dir/pg-auth-check.py" runner@127.0.0.1:/tmp/pg-auth-check.py
echo 'guestfwd authentication smoke VM SSH ready'
ssh "${ssh_options[@]}" runner@127.0.0.1 'python3 /tmp/pg-auth-check.py'
echo 'guestfwd authenticated SQL smoke completed; temporary seed, disk, and SSH key will be removed'

if [[ -n "$source_archive" ]]; then
  # 将无凭证源码快照送入同一 VM，逐项运行 GitHub CI 的 Linux 验证步骤。
  cat > "$instance_dir/run-ci-smoke.sh" <<'REMOTE'
#!/usr/bin/env bash
set -euo pipefail
set +x
export CI=true
export WRANGLER_SEND_METRICS=false
export HTTP_PROXY= HTTPS_PROXY= ALL_PROXY= http_proxy= https_proxy= all_proxy=
export NO_PROXY='*' no_proxy='*'
export npm_config_registry=https://registry.npmmirror.com
export PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright

project_dir="$HOME/SellYond"
mkdir -p "$project_dir"
python3 - /tmp/sellyond-ci-source.tar.gz "$project_dir" <<'PYTHON'
import pathlib
import sys
import tarfile

archive_path, destination = sys.argv[1:]
root = pathlib.Path(destination).resolve()
with tarfile.open(archive_path, "r:gz") as archive:
    members = archive.getmembers()
    if len(members) > 50_000:
        raise SystemExit("CI source archive contains too many entries")
    for member in members:
        path = pathlib.PurePosixPath(member.name)
        if path.is_absolute() or ".." in path.parts or member.issym() or member.islnk():
            raise SystemExit("CI source archive contains an unsafe path")
        if not (member.isfile() or member.isdir()):
            raise SystemExit("CI source archive contains an unsupported entry")
        if member.isfile() and member.size > 100 * 1024 * 1024:
            raise SystemExit("CI source archive contains an oversized file")
    archive.extractall(root, members=members, filter="data")
PYTHON
unlink /tmp/sellyond-ci-source.tar.gz
cd "$project_dir"

if [[ ! -s /run/sellyond-database-url ]]; then
  echo 'CI VM 缺少一次性数据库运行配置。' >&2
  exit 2
fi
DATABASE_URL="$(cat /run/sellyond-database-url)"
export DATABASE_URL
sudo unlink /run/sellyond-database-url

node --input-type=module -e 'const url = new URL(process.env.DATABASE_URL ?? ""); if (url.hostname !== (process.env.SELLYOND_GUEST_DB_HOST ?? "127.0.0.1") || url.port !== "5432" || decodeURIComponent(url.username) !== "sellyond_dev_test" || decodeURIComponent(url.pathname.slice(1)) !== "sellyond_dev_test" || !url.password) throw new Error("CI database target rejected"); console.log("CI database target: ok")'
test "$(pnpm --version)" = 12.6.0
node --version
pnpm install --frozen-lockfile
pnpm test:automation
pnpm typecheck
pnpm lint
pnpm build
pnpm check:ephemeral-api
pnpm build:worker
pnpm exec playwright install chromium
SELLYOND_E2E_ASSERTION_TIMEOUT_MS=15000 SELLYOND_E2E_MEDIA_TIMEOUT_MS=60000 pnpm test:e2e
REMOTE
  chmod 0700 "$instance_dir/run-ci-smoke.sh"
  scp -q -i "$instance_dir/id_ed25519" -P "$vm_port" -o BatchMode=yes \
    -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR "$source_archive" runner@127.0.0.1:/tmp/sellyond-ci-source.tar.gz
  scp -q -i "$instance_dir/id_ed25519" -P "$vm_port" -o BatchMode=yes \
    -o ConnectTimeout=3 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR "$instance_dir/run-ci-smoke.sh" runner@127.0.0.1:/tmp/run-ci-smoke.sh
  ssh "${ssh_options[@]}" runner@127.0.0.1 'bash /tmp/run-ci-smoke.sh'
  echo 'CI VM smoke workflow completed'
fi
