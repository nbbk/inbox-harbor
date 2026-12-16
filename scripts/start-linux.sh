#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
. ./scripts/source-mode.sh
revision=unknown
if [ -e .git ]; then
  revision=$(git rev-parse --verify HEAD)
  if [ -n "$(git status --porcelain)" ]; then revision=unknown; fi
fi
INBOXHARBOR_REVISION="$revision" docker compose up -d --build --wait --wait-timeout 120
printf '%s\n' 'InboxHarbor 已启动：http://localhost:5555'
printf '%s\n' '管理口令如下（以后可运行 docker compose exec inboxharbor npm run credentials 查询）：'
docker compose exec -T inboxharbor npm run credentials
