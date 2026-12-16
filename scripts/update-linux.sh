#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

if ! command -v git >/dev/null 2>&1; then
  printf '%s\n' '未检测到 Git，请先安装 Git。' >&2
  exit 1
fi
. ./scripts/source-mode.sh
if [ "$(git branch --show-current)" != main ]; then
  printf '%s\n' '请核对当前分支和仓库所有者，仅支持更新 main。' >&2
  exit 1
fi
REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ "$REPO_ROOT" != "$ROOT" ]; then
  printf '%s\n' "当前目录不是预期的 InboxHarbor 仓库根目录：$ROOT" >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  printf '%s\n' '检测到本地修改或未跟踪文件，已停止更新。请先运行 git status 并妥善处理这些文件。' >&2
  exit 1
fi

git pull --ff-only origin main
# The incoming revision may change deployment files.
. ./scripts/source-mode.sh
INBOXHARBOR_REVISION=$(git rev-parse HEAD) docker compose up -d --build --wait --wait-timeout 120
docker compose ps

printf '%s\n' 'InboxHarbor 更新完成。'
