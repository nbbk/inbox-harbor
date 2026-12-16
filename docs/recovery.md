# 备份与灾难恢复

| 备份来源 | 还原工具 | 内容及风险 |
|---|---|---|
| 后台下载的 .ihb | snapshot.js | 加密数据库。必须另备原主密钥，恢复后会清理部分登录和自动任务状态 |
| 停机执行 npm run backup | npm run backup -- --restore | 带 manifest.json 的目录。可能包含主密钥、管理口令和旧 data.json，按敏感原件保管 |

两种格式不能互换。卷内备份无法应对整机损坏。始终另存异地副本，并将主密钥与加密包分开保管。不要把密钥放在代码目录、工单、聊天、截图或构建上下文。

## 保存密钥

先检查实际部署的密钥来源。以下为普通 Compose 项目目录内的命令。受控部署使用[对应 Compose 文件](operations.md#受控升级)。以下只打印来源。

```sh
docker compose exec -T inboxharbor node -e 'console.log(process.env.INBOXHARBOR_MASTER_KEY ? "environment" : "file")'
```

- environment 模式从原密钥管理系统安全导出同一密钥。另备 .env 和实际注入的管理口令，权限限制为仅管理员可读。不要使用新的随机值代替。
- file 模式可以在服务器管理员的私有终端执行以下命令。核实复制出的文件是 32 字节，将整个私密目录转存到独立加密介质并验证可读取。不要把二进制 key 当成文本复制。

```sh
secret_dir=$(mktemp -d /root/inboxharbor-secrets-XXXXXXXX) &&
docker compose cp inboxharbor:/data/inboxharbor.key "$secret_dir/inboxharbor.key" &&
chmod 600 "$secret_dir/inboxharbor.key" &&
test "$(wc -c < "$secret_dir/inboxharbor.key")" -eq 32 &&
printf '%s\n' "$secret_dir"
```

若管理口令也来自文件，可另存 /data/inboxharbor.admin-token。服务端口令与 Owner 登录密码、恢复码、TOTP 密钥用途不同。

### 启动提示已有数据库缺少原主密钥

发现 inboxharbor.db（包括空文件）但没有环境密钥或密钥文件时，程序会在打开数据库前停止，不会生成替代密钥。首次空目录安装和仅有旧 data.json 的导入仍可自动生成密钥。

1. 停止重复启动，核对挂载卷和数据目录。保留原卷及备份，不要删除数据库或随机生成新密钥。
2. 按上节记录的来源恢复原密钥。环境模式恢复原部署的注入配置并重建应用容器，文件模式在停机状态下将原 32 字节文件放回数据目录，确认运行用户可读、权限为 600。环境变量优先，排除意外覆盖。
3. 在隔离环境启动并核对原账户和邮件。此检查只判断缺失，不能验证格式正确的密钥是否匹配。若解密失败，保持停机并核对备份与密钥配对。只有 .ihb 而没有对应主密钥无法还原。

## 日常在线备份

1. Owner 打开管理后台的加密备份，选择立即备份。确认生成和校验成功，下载 .ihb 到受控存储，记录服务器时间、运行版本、提交和数据库版本。
2. 自动计划默认关闭，默认保留 7 份。按需选择 6、12、24 或 168 小时，保留 1–30 份。保存后下次调度检查生效，无需重启。列表刷新保留修改，出现版本冲突时先记下草稿，重新读取再调整。恢复默认会关闭计划。撤销只能回到上一步设置，不能找回已轮换删除的文件。旧标签页须刷新，脚本客户端保存时传入 GET 返回的 policy.revision 作为 revision。
3. 可选 WebDAV 使用公网 HTTPS 域名、443 端口和专用目录。保存地址、用户名和应用密码后，先选一份手动上传并确认回读校验。需要自动上传时另勾选并保存。配置保存不代表已验证。远端保留由存储端管理。
4. 最近一次上传与最新自动包是两个状态。失败时检查目录、读写权限、配额和同名文件。自动上传失败后保留本地包，最早 15 分钟后在原配置下重试最新自动包。新周期到期优先生成新包，关闭计划会暂停重试。远端同名文件不会被覆盖。每分钟调度，繁忙时可能延后。
5. 定期点击校验、恢复预览，比较 Owner、邮箱、邮件、会话和待发数量。预览不会切换实例。核对验证器是否变化。空间不足、密钥不匹配或校验错误时保留原件，查后台失败阶段与错误码，另选已验证副本。

若显示“加密包已生成并校验，但审计写入失败”，请先按时间核对列表，必要时刷新，使用「校验」和「恢复预览」确认该包。保留已有备份，检查数据库锁、磁盘和写权限。审计未完成时升级流程会停止。处理故障后再重新预检，不要连续点击立即备份。

## 从 WebDAV 远端备份恢复（后台暂存、重启生效）

1. Owner 在管理后台 → WebDAV 异地备份点击「列出远端备份」，只列出符合本站命名规则的 .ihb 包。点「下载并校验」会把远端包下载到本地备份目录并做解密校验；本地已有同名包时不重复下载。
2. 点「恢复此备份」并输入当前 Owner 密码后，系统先做恢复预览、再生成一份当前状态的手动备份，然后把恢复暂存。**重启服务时**才替换当前数据库；重启前可在同一面板取消暂存，当前数据库不受影响。
3. 恢复包必须能用当前主密钥解密（轮换过主密钥时，旧包需先按旧密钥隔离恢复，见下）。暂存包在启动时校验失败会被隔离改名并继续使用现有数据库，不会半恢复；交换过程本身由恢复 journal 保护，中断后下次启动自动收尾。
4. 恢复后会话、邀请、分享链接、恢复码、备份计划与 WebDAV 配置会被清除，待发邮件转为不确定状态。重新登录后重新配置备份与通知，并核对已发送记录再决定是否重约。

## 主密钥轮换

- 密钥文件模式：Owner 在管理后台 → WebDAV 异地备份下方点「轮换主密钥」，输入当前密码确认。系统先生成一份当前备份，再把数据库内全部加密数据在一个事务内改用新主密钥重加密；任一记录解密失败会整体回滚，数据库保持旧密钥不变。
- 环境变量模式后台不能轮换：停服后运行 `INBOXHARBOR_NEW_MASTER_KEY=<新密钥> node scripts/rotate-master-key.js`，再把 `INBOXHARBOR_MASTER_KEY` 更新为新密钥后启动。脚本拒绝在服务运行时执行，新密钥不写命令行参数、不打印。
- **已有 .ihb 备份仍使用旧主密钥解密**，轮换不会改写异地副本。请保留旧密钥直至旧备份过期或全部重新生成；后台只显示密钥来源与指纹，不显示密钥本身。
- `npm run credentials` 默认只报告管理口令与 OAuth/主密钥的配置状态，不打印口令；确需在本机终端查看时加 `--reveal`。

## 从 .ihb 还原到新目录

在有对应版本源码、Node 24 和依赖的**隔离 Linux 环境**中演练，禁止对外发信或推送。以下命令从项目根目录执行。/safe 是受限目录，先准备加密包和密钥。目标 /safe/new-data 必须不存在。两种密钥方式二选一。

文件密钥模式先确认未设置环境密钥。

```sh
test -z "${INBOXHARBOR_MASTER_KEY:-}" &&
node snapshot.js /safe/archive.ihb /safe/new-data /safe/inboxharbor.key &&
install -m 600 /safe/inboxharbor.key /safe/new-data/inboxharbor.key
```

环境密钥模式先向当前进程安全注入原 INBOXHARBOR_MASTER_KEY。独立 CLI 不会自动读取 Compose 的 .env。

```sh
test -n "${INBOXHARBOR_MASTER_KEY:-}" &&
node snapshot.js /safe/archive.ihb /safe/new-data
```

CLI 只写数据库。先确认运行账户可读写新目录。隔离演练可在项目目录用 `DATA_DIR=/safe/new-data HOST=127.0.0.1 PORT=5556 npm start`，只允许本机访问。核对旧密码、快照时的验证器、成员隔离、邮箱及邮件正文，随后停止演练进程。正式切换应从原包重新还原到另一个全新目录，避免带入演练会话。

## 切换与回退

1. 进入维护窗口，关闭公网访问，隔离出站网络以防止收发和推送（只绑定本机地址无法阻止出站），停止升级任务，保存当前数据库和对应密钥。记下原镜像 ID、卷名、项目名和 .env，停掉原实例。任何检查失败都不要继续切换。
2. 准备独立空卷，禁止覆盖原卷。以下示例仅适用于普通 Compose 和默认容器用户。先将上节重新还原的生产目录准备在 /safe/production-data。确认目录内只有预期数据库及必要密钥，使用原环境密钥的实例要保留对应 .env。

```sh
set -eu
test -f /safe/production-data/inboxharbor.db
vol="ih-recovered-$(date -u +%Y%m%dT%H%M%SZ)-$$"
cid=$(docker compose ps -aq inboxharbor)
image=$(docker inspect --format '{{.Image}}' "$cid")
test "$(docker inspect --format '{{.State.Running}}' "$cid")" = false
test "$(docker image inspect --format '{{.Id}}' inboxharbor:local)" = "$image"
mounted() {
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$1"
}
test "$(mounted "$cid")" = inboxharbor-data
existing=$(docker volume ls -q --filter "name=^$vol$")
test -z "$existing"
docker volume create "$vol"
docker run --rm --network none --user 0 --entrypoint sh \
  --mount "type=volume,src=$vol,dst=/target,volume-nocopy" \
  --mount type=bind,src=/safe/production-data,dst=/source,readonly \
  "$image" -ec 'entries=$(ls -A /target); test -z "$entries" || exit 42; cp -a /source/. /target/; chown -R node:node /target; chmod 700 /target'
override="/root/$vol.yaml"
(umask 077; set -C; printf 'volumes:\n  inboxharbor-data:\n    name: %s\n    external: true\n' "$vol" > "$override")
printf '%s\n' "$override"
docker compose -f compose.yaml -f "$override" up -d --force-recreate --no-build --pull never --wait --wait-timeout 100
newcid=$(docker compose -f compose.yaml -f "$override" ps -q inboxharbor)
test "$(mounted "$newcid")" = "$vol"
test "$(docker inspect --format '{{.Image}}' "$newcid")" = "$image"
```

3. 此示例要求原项目仍有已停止的容器，且 inboxharbor:local 与记录的健康版本一致。新卷切换后，所有 Compose 管理命令都要保留该覆盖文件，持久记录其路径。普通脚本和独立升级器不适用于自定义卷。需要回退时先停止新实例并保存新增数据，再使用原 Compose 配置及原密钥启动原卷。禁止两个实例同时收发。
4. .ihb 还原会清空会话、邀请、分享、恢复码、备份计划、WebDAV 和回收站清理策略，暂停部分待发任务。密码与验证器可能回到快照时状态。重新生成恢复码、核对成员与权限、重新配置备份和通知，检查原邮箱已发送目录后再决定是否重约。验证完成后才开放访问。

### 需要回切原卷时

以下命令仅用于上述普通 Compose 切换，沿用当前 shell 的函数、变量、项目和原密钥。新会话须从维护记录恢复这些值。确认新卷新增数据已另存，回切不会自动合并。若容器已不存在或检查失败，保持隔离，先人工核实卷、镜像和密钥。

```sh
set -eu
current=$(docker compose -f compose.yaml -f "$override" ps -aq inboxharbor)
test "$(mounted "$current")" = "$vol"
test "$(docker image inspect --format '{{.Id}}' inboxharbor:local)" = "$image"
docker volume inspect inboxharbor-data >/dev/null
docker compose -f compose.yaml -f "$override" stop inboxharbor
docker compose -f compose.yaml up -d --force-recreate --no-build --pull never --wait --wait-timeout 100
original=$(docker compose -f compose.yaml ps -q inboxharbor)
test "$(mounted "$original")" = inboxharbor-data
test "$(docker inspect --format '{{.Image}}' "$original")" = "$image"
```

原卷保留原来的登录会话和定时任务，旧会话可能重新有效。开放访问前复核并撤销不再可信的会话，检查快照后新增的邮箱和邮件、备份计划、待发队列及通知。保留两个卷及覆盖文件供核对，回切后恢复使用原配置。

## 停机目录快照与旧版回滚

适用于仍持有原数据目录的维护窗口。先停止服务，保留容器。不要使用带删除卷参数的 down 命令。

```sh
docker compose stop inboxharbor
docker compose run --rm --no-deps inboxharbor npm run backup
```

从输出 path 记录实际目录名。下面示例需要替换 SNAP。独立保存校验和与导出目录，导出后若不立即恢复，执行 `docker compose start inboxharbor`。

```sh
SNAP='migration-backup-替换为实际时间戳'
dest=$(mktemp -d /root/ih-export-XXXXXXXX) &&
docker compose cp "inboxharbor:/data/$SNAP" "$dest/$SNAP" &&
(cd "$dest" && sha256sum "$SNAP/manifest.json" > manifest.sha256 && sha256sum -c manifest.sha256)
```

恢复时使用同一 DATA_DIR 路径和原环境密钥。先对当前状态另做快照，确认已停服。若卷内该快照已不存在，可先在导出目录核对校验和，再由管理员把完整目录复制回卷内同名空位置，核实容器用户可读且路径无链接。不可合并两个快照目录或编辑 manifest。核对 SNAP 后执行：

```sh
docker compose run --rm --no-deps inboxharbor npm run backup -- --restore "$SNAP" &&
docker compose start inboxharbor
```

目录还原会检查清单、文件长度、哈希和解密结果，不能假设会执行 .ihb 的会话清理。保持隔离，复核会话、邀请、分享、凭据、旧计划和定时发信。若遇锁或恢复日志错误，保留暂存目录和原数据，停止重复操作并检查日志。

## WebDAV 下载与恢复（后台）

除上传外，Owner 可直接在后台从 WebDAV 拉回备份，不必先手动下载文件再走离线恢复：

1. 管理后台 WebDAV 面板列出远端备份（只显示符合本站命名规则的 `.ihb`，含大小与修改时间）。远端目录里混有其他文件不会被列出，也不会被动。
2. 逐项点「下载并校验」：包先流式下载到临时文件，校验文件头、长度与 SHA-256 后原子落入本地备份列表，并自动走既有校验；坏包会被拒绝并清理临时文件，不进入列表。
3. 需要恢复时点「恢复」：确认并输入 Owner 密码后，系统先生成一份当前状态手动备份，再把目标包暂存为待恢复状态；**重启容器后**在打开数据库前应用恢复（解密、清理会话/邀请/分享/恢复码/备份计划/WebDAV 配置等与离线恢复一致）。暂存状态可在后台查看或取消，取消后重启不恢复。
4. 暂存包在重启校验失败时会被隔离改名并继续使用现有数据库，不会半恢复；此时保留隔离文件排查，不要反复暂存同一坏包。
5. 本地已下载的 `.ihb` 同样可在后台发起同样的暂存恢复。无论哪条路径，恢复前确认对应主密钥在手、当前状态手动备份已生成并下载到卷外；恢复后重新生成恢复码、核对成员与通知、重新配置备份计划与 WebDAV，再开放访问。

WebDAV 连接仍要求公网 HTTPS 域名、443 端口、有效证书与 Basic 认证（应用密码）；真实服务商的目录列举方言差异可能导致列举失败，此时改用服务商网页/客户端手动下载 `.ihb` 再走离线恢复。

## 主密钥轮换

主密钥长期不变的风险是单点泄露即全部凭据暴露。轮换把全部加密记录换到新密钥，数据库内容与成员密码不变：

- **文件模式（默认）**：Owner 在管理后台主密钥面板查看来源、指纹与上次轮换时间，点轮换并输入当前密码确认。轮换前自动生成手动备份（备份失败不轮换）；全部加密信封在单事务内旧密钥解密、新密钥重加密并回读比对，任一失败整体回滚，数据库与密钥文件保持旧密钥。成功后密钥文件原子替换，立即把新密钥按上文「保存密钥」独立保管。
- **环境变量模式**：后台拒绝在线轮换。停服后在隔离终端用离线脚本，新密钥只通过环境变量传入、不打印到终端：

  ```sh
  docker compose stop inboxharbor
  # 在能访问数据卷的受控环境中设置 INBOXHARBOR_NEW_MASTER_KEY 后执行
  node scripts/rotate-master-key.js
  ```

  完成后先把部署的 `INBOXHARBOR_MASTER_KEY` 更新为新密钥，再启动服务；顺序颠倒会因密钥不匹配启动失败。脚本有实例锁防并发，不要在服务运行时执行。
- **旧备份**：轮换前生成的 `.ihb` 仍只能用旧密钥解密。保留旧密钥（与旧备份分开保管）到旧备份全部过期或被新备份替代后再销毁，并在运维记录中标注每份备份对应的密钥指纹。
- 轮换不改变管理口令、成员密码、恢复码与 TOTP；疑似泄露时还要同步更换管理口令并审查审计日志，见[运维手册场景六](operations.md#场景六主密钥疑似泄露或丢失)。
