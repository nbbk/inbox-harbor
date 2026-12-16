# Shared by the Linux source deployment scripts. Run from the repository root.
# Refuse to replace the selected image or detach the updater socket.
if [ -e compose.active.yaml ] || [ -e .upgrade-state.json ] ||
   [ -e /run/inboxharbor-updater/control.sock ] || [ -n "${COMPOSE_FILE:-}" ]; then
  printf '%s\n' '发现升级器状态或自定义 Compose 文件。请按 docs/operations.md 核对当前镜像和部署方式，已停止源码部署。' >&2
  exit 1
fi
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  printf '%s\n' '请安装 Docker 与支持 up --wait 的 Compose v2。' >&2
  exit 1
fi
if ! docker compose up --help | grep -q -- '--wait-timeout'; then
  printf '%s\n' '请先更新 Compose v2 以支持 --wait-timeout。' >&2
  exit 1
fi
check_source_mode() {
  cid=$(docker compose ps -aq inboxharbor)
  if [ -n "$cid" ]; then
    mode=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/run/inboxharbor-updater"}}managed{{end}}{{end}}' "$cid")
    volume=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$cid")
    if [ "$volume" != inboxharbor-data ]; then
      printf '%s\n' '检测到自定义数据挂载。请保留原 Compose 覆盖文件，已停止。' >&2
      exit 1
    fi
    if [ -n "$mode" ]; then
      printf '%s\n' '当前容器使用受控升级，请在管理后台检查更新。' >&2
      exit 1
    fi
  fi
}
check_source_mode
