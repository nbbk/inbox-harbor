# 运维手册

[首次部署](deployment.md) · [连接邮箱](oauth.md) · [备份与灾难恢复](recovery.md)

## 日常操作

| 任务 | 入口 | 完成检查 |
|---|---|---|
| 查看版本 | 管理后台 → 系统版本 → 检查更新 | 核对运行提交、主分支、正式发布和签名。合并 main 不会自动部署 |
| 收信异常 | 邮箱账户 → 异常账户，管理后台 → 自动收信 | 查看最近成功、下次执行、授权和同步开关，单独重试。授权到期请用户重新连接 |
| 列表为空 | 邮件中心 → 重置筛选 | 核对发件人、邮箱、分类和日期，刷新列表只读取本站数据，取件才访问服务商 |
| 多用户 | 管理后台 → 成员、邀请及配额 | 先小范围邀请，普通成员按本人授权访问。暂停新增连接时保留已有刷新凭据账户的重授权 |
| 功能开关 | 管理后台 → 全站功能开关 | 先查看差异。停止发信或预约后，恢复开关不会补发，用户需重新预约 |
| 备份与告警 | 管理后台 → 加密备份、WebDAV、系统监控与诊断 | 每日检查最近自动包、异地回读及磁盘。每月做一次隔离还原 |
| 通知 | 通知渠道 → 测试、规则预览、发送记录 | 先核对免打扰和规则，再检查渠道权限。真实测试会外发通知，默认仅提醒 |
| 故障反馈 | 管理后台 → 系统监控与诊断 | 下载脱敏汇总，附时间、版本和重现步骤，不附邮件原文、密钥、原始日志或 .env |

网页能用时优先从这些入口处理。首次安装、反代和证书、宿主机磁盘、环境密钥、公钥轮换、升级器维护、离线恢复和站点完全无法访问仍需服务器权限。

## Owner 后台配置与验收

更新后先刷新旧标签页，再以 Owner 身份打开管理后台。保存前核对当前站点域名，在其他页面有未保存内容时先记录草稿。出现版本冲突时，不要反复点击保存。先用另一标签页核对服务器当前值，保留需要的改动，再重新读取和提交。重新读取可能替换草稿。以下操作无需登录服务器。

### 公开注册和邀请

1. 找到「公开注册」，核对当前状态、来源和更新时间。新站默认关闭。仅供自己或小团队使用时，保留关闭状态，按需在「成员」区域创建邀请。
2. 确需向所有访问者开放时，开启「允许公开注册」并确认。用无痕窗口打开登录页，检查「创建账号」入口。取消确认不会写入配置。
3. 停止开放时关闭开关或点「恢复默认关闭」。刷新无痕窗口核对入口消失。服务端在写入账号前再次检查设置，已经创建的成员不会被删除。
4. 「撤销注册设置」仅撤销上一次有效更改。若撤销将重新开放注册，须再次确认。公开注册与邀请独立，若需要暂停所有新成员加入，还要在「全站功能开关」关闭创建及接受邀请。重新开启邀请前核对仍有效的旧邀请。

### 站点品牌和公开运营信息

1. 在「站点品牌」输入站点名称并保存。留空恢复 InboxHarbor。Logo 单独选择 PNG、JPEG 或 WebP 图片，最大 128 KB。预览后点「保存 Logo」。核对侧边栏、浏览器标题与无痕窗口登录页。
2. 名称与 Logo 分别保存、重新读取和撤销。恢复默认 Logo 显示 IH。两项同时修改时，确认各自显示保存成功。撤销只恢复相应字段上一次的值。
3. 在「公开运营信息」填写真实运营者名称及可用联系邮箱。这些内容将公开展示，不会修改登录账号。名称和邮箱成对保存。恢复默认前请核对确认框里的地址是否由你管理，其他部署请使用自己的联系邮箱。
4. 复制应用首页、隐私权政策和服务条款地址，用未登录窗口逐一打开。核对 HTTPS 域名、站点名称、运营者与可点击的邮箱地址。提交 OAuth 审核前确认页面无需登录即可访问。
5. 误改后使用「撤销运营信息修改」，核对即将公开的名称和联系邮箱再确认。重新打开 /privacy 和 /terms 验证。公开接口仅返回当前运营信息。为支持单步撤销，旧值可能保存在数据库及独立备份中。

### 暂停自动投递

进入「全站功能开关」，先查看保存前的差异与影响提示。功能变更后刷新已打开的页面。已经开始的请求可能完成。

| 目的 | 关闭的开关 | 恢复前检查 |
|---|---|---|
| 暂停预约和自动通知，保留人工操作 | 自动投递 | 待发预约停止且不会自动补发。已有通知重试会恢复，暂停期间的新邮件不补推 |
| 只暂停预约 | 允许定时发送 | 用户从定时发件箱转为草稿，核对已发送目录后重新预约 |
| 暂停手动和定时发信 | 邮箱发信及测试发送 | SMTP 通知渠道仍由通知开关控制 |
| 连同通知测试一并暂停 | 通知推送、测试和重试 | 核对通知规则、接收地址、免打扰和待重试记录 |

自动投递开关不控制后台收信、备份和个人邮件分类。回退到没有自动投递开关的旧版前，若需保持暂停，先分别关闭定时发送和通知，核对保存成功。

### 邮件分类排查

在「邮件中心 → 分类规则」检查本人的规则，也可从收件阅读区选择「按发件人分类」。发件人地址优先于完整域名，域名不自动包含子域。相同条件更新原分类，改变地址或匹配类型后旧规则仍保留。检查历史邮件时先重置列表筛选。垃圾规则和单封手动分类优先，必要时先解除误拦截，再在邮件分类下拉框选择「恢复自动分类」。本站分类不会移动服务商邮箱里的邮件。回退到没有管理入口但支持规则的版本时，旧规则仍会生效，如需停用请提前删除。

### 自建管理脚本升级

旧脚本需要更新。使用当前 Owner 会话在同源环境先 GET 再 PUT，冲突返回 409 时重新比对，不要自动覆盖。未经授权不要在日志中记录会话、运营信息或图片内容。

| 路径 | 保存时携带的字段 |
|---|---|
| `/api/auth/settings/public-registration` | `revision` 和布尔值 `enabled`，字符串无效 |
| `/api/v1/branding` | `siteName` 或 `logoDataUrl`，以及 `revisions` 对象。将 GET 的 `fields.siteName.revision` 放到 `revisions.siteName`，Logo 同理。两项一起写入时需提供两个版本 |
| `/api/v1/legal-settings` | `revision`、`operatorName` 和 `contactEmail`，两项同时提交 |

## 多用户与恢复码

首次 Owner 初始化、公开注册和接受邀请都会**仅显示一次**恢复码。立即复制到离线密码管理器；服务不会保存明文恢复码。登录后可在“个人中心”输入当前密码重新生成，旧码立即失效。忘记密码时在登录页选择“忘记密码”，提交邮箱、一个恢复码和新密码；该码单次消费且所有会话会退出。

Owner 可邀请成员或管理员；管理员可管理普通成员，不能修改 Owner。公开注册默认关闭，只有 Owner 可在管理后台开启。普通成员可删除自己的账户；Owner 删除成员必须输入自己的密码。两种删除都会清除该用户邮件、账户、通知、共享链接、恢复码和会话。

## 更新前检查

在实际安装目录执行。旧站可能在 /www/wwwroot/InboxHarbor。先记录当前镜像 ID、项目名、数据卷及版本，确认最近一次加密包能通过校验、已下载到卷外，原密钥可取回。另保存 .env 和部署文件。检查排队发信并安排维护窗口。

```sh
docker compose ps
cid=$(docker compose ps -q inboxharbor)
docker inspect --format '{{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{range .Mounts}}{{.Destination}}={{.Name}} {{end}}' "$cid"
git status --short
git log -1 --oneline
git remote get-url origin
df -h
docker system df
```

发现 /run/inboxharbor-updater 挂载、compose.active.yaml、.upgrade-state.json 或启用了独立服务时，先看下方受控升级。自定义卷、多个 Compose 文件或已改造镜像应按原部署清单操作。

## 普通源码更新

1. 确认 origin 为预期仓库，分支为 main，目录由可信部署用户持有且无未提交修改。所有权报错先检查文件归属，使用原部署用户操作。不要全局信任所有仓库。
2. 在项目根目录执行下方命令。旧版本可能尚未包含安全检查，首次升级先拉取新脚本。拉取前审阅版本差异和数据库迁移说明，保留旧镜像及停机快照。

```sh
git fetch origin main
git log --oneline HEAD..origin/main
```

确认目标后再执行，任一步失败即停止。

```sh
git switch main && git merge --ff-only origin/main &&
INBOXHARBOR_REVISION=$(git rev-parse HEAD) docker compose up -d --build --wait --wait-timeout 120
docker compose ps
```

3. 后续可直接执行 `sh scripts/update-linux.sh`。修改普通部署的 .env 后用 `docker compose up -d --no-build --pull never --force-recreate --wait`，单纯 restart 不会读取新环境。核对版本、登录、收信、权限、备份计划及通知。
4. 普通更新没有自动回滚。若新版本启动失败，先限制访问，确认数据库结构、旧镜像兼容性及原环境变量。仅在兼容时使用已记录的本地旧镜像。将下方 OLD_ID 替换为完整实际 ID，在项目目录执行。回退覆盖文件仅本次生效，记录并保留到修复完成。

```sh
OLD_ID='sha256:替换为升级前完整镜像ID'
docker image inspect "$OLD_ID" >/dev/null &&
docker tag "$OLD_ID" inboxharbor:manual-recovery &&
printf '%s\n' 'services:' '  inboxharbor:' '    image: inboxharbor:manual-recovery' |
docker compose -f compose.yaml -f - up -d --no-build --pull never --wait
```

如数据库结构已变化或不确定，停止服务，在独立环境按[恢复手册](recovery.md)验证旧镜像与对应快照。回到快照会丢失其后写入，需先保存当前副本并核对发信记录。

### 签名升级演练范围

GitHub 托管测试在临时 Git 仓库递增版本并构建候选镜像。它使用一次性 Ed25519 密钥和正式签名命令签署 Buildx 输出的镜像摘要，验证发布清单被修改、标签指向错误提交、缺少签名或请求摘要不符时，升级器均在准备镜像前停止。通过验签后检查实际容器的版本、提交、数据库结构与健康状态，再分别演练主动回切和切换失败后的自动回滚。

测试以本地响应代替 GitHub Release 查询，以本地构建镜像代替 GHCR 拉取。它不发布标签、镜像或版本，也不使用正式签名密钥。生产启用前仍须核对正式公钥、仓库拉取权限和真实发布版本，在隔离实例执行一次升级并确认版本、登录、数据和回退结果。

## 受控升级

### 正式版本发布与信任配置

- 默认只查询版本，不会自动安装。Owner 在管理后台 → 系统版本 → 检查更新查看签名状态。仅信任管理员独立配置的 Ed25519 公钥。发布说明正文不参与签名，签名覆盖版本、完整提交、固定镜像仓库和 SHA-256 摘要、平台和数据库版本。仅支持 Linux AMD64 同库结构升版。标签移动、签名重复或密钥不符均不可用于自动安装。
- 维护者首次在受控环境生成 Ed25519 密钥对，私钥使用 PKCS#8 PEM，公钥使用 SPKI PEM。在 GitHub 的 release 环境中限制仅 main、设置审批人，将私钥存入环境 Secret `RELEASE_SIGNING_KEY`，公钥存入环境变量 `RELEASE_PUBLIC_KEY`。禁止把私钥放入项目、运行实例或构建上下文。通过独立可信渠道分发公钥并核对指纹。
- 部署者在 Compose 的 .env 中用单引号包裹完整多行公钥，变量名为 `INBOXHARBOR_RELEASE_PUBLIC_KEY`，重建容器使配置生效。更换受信公钥也需部署者操作。未设置时仍可使用原有本地构建及查询功能。
- 每次发版前同步修改 package.json 和锁文件版本。迁移变化时同步调整 release-manifest.js 的 schema。合并后从 Actions → Signed release 手动选择 main，输入准确的三段版本号（不含 v）。工作流重跑测试、构建并启动容器检查、推送 GHCR、签名自检、创建标签及 Release。首次发布后检查包可见性和目标主机拉取权限。
- 若签名或发布失败，可能已留下镜像或标签。先检查摘要和标签对应的提交，勿覆盖既有正式版本。首次发布前没有可安装版本。签名只证明清单来源，无法代替部署时重新验签、备份及健康检查。

### 后台升级故障处理

提交结果未确认时，先点“刷新升级状态”，确认现场和备份记录后再检查版本。浏览器停止等待不代表宿主机任务取消。状态失联时按 5、10、20 秒间隔重查，之后可手动刷新。不要反复提交。

| 提示 | 优先处理 |
|---|---|
| 当前实例检查失败或切换前实例变化 | 运行升级预检，排除同时部署，核对容器、原卷和数据库版本 |
| 正式版本复核失败 | 重新检查版本、公钥、签名摘要和兼容性 |
| 镜像准备失败 | 核实磁盘空间、仓库网络、拉取权限及旧镜像可用性 |
| 备份复核失败 | 在后台加密备份中验证本次手动包，独立核对原主密钥 |
| 服务在切换前中断 | 确认升级服务恢复，再运行预检 |
| 回滚未确认 | 停止升级，保留卷、备份及回滚镜像，按下节检查宿主机 |

失败阶段需要同步更新宿主机独立升级服务代码并在空闲时重启升级服务。旧版服务只报告通用失败。后台不展示宿主机原始错误日志。

### 可选的独立升级服务（Linux AMD64）

默认关闭。仅适用于使用本仓库 Compose、服务名 inboxharbor、命名卷 inboxharbor-data、当前数据库与发布清单同结构的部署。宿主机需要 Node.js 24、systemd、Docker 和支持 up --wait 的 Compose v2。独立升级器拥有宿主 Docker 控制权，禁止将 Docker socket 挂入网页服务。使用前在隔离环境演练。启用后请勿混用普通源码更新脚本。

1. 先下载已校验备份并独立保管主密钥。核对原 Compose 项目名、卷名和环境文件。将受信的本版代码安装到 /opt/inbox-harbor，目录、父目录、脚本、Compose 和 .env 均由 root 管理，普通用户和应用容器不得写入。将原项目名设置为 .env 的 COMPOSE_PROJECT_NAME，避免创建第二个实例。已有部署迁移时安排维护窗口，先停止旧服务，不删除卷。
2. 将独立核验的发布公钥保存为 /opt/inbox-harbor/release-public.pem，同时按上文设置容器公钥。确认 GHCR 镜像可拉取，宿主机和数据卷有足够空间。服务文件使用 GID 1000，对应容器 node 用户的组，需核实该组没有其他不受信成员。服务目录只允许该组访问。若 UID 映射或组不匹配，先调整部署隔离再启用。
3. 以宿主机管理员身份进行一次安装。确认 /usr/bin/node 为 Node 24，首次启用时在项目目录执行以下命令。
```sh
cd /opt/inbox-harbor
install -m 0644 scripts/inboxharbor-updater.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now inboxharbor-updater
INBOXHARBOR_REVISION=$(git rev-parse HEAD) docker compose -f compose.yaml -f compose.upgrade.yaml up -d --build --wait
```
4. 在后台系统版本检查更新。仅在已连接升级服务、存在更高版本且验签和平台、数据库版本匹配时显示升级按钮。确认主密钥已另存后输入当前 Owner 密码。会重新检查版本、生成新的加密手动包、独立查验发布、拉取固定摘要、复核备份，再短暂停机切换。点击刷新升级状态查看进度。提交结果未确认时先刷新状态，切勿重复提交。服务中断时稍后重新打开页面。手动包不会被计划轮转。
5. 切换后核验容器健康、实际镜像 ID、版本、提交和数据库结构。失败时切回保留的本地旧镜像，不覆盖数据库。切换中断后重启升级器会尝试回退。出现回滚未确认时停止自动操作，检查 journalctl -u inboxharbor-updater、.upgrade-state.json 及 Docker 状态，核对旧镜像 ID 后由运维人员恢复。不要清理 rollback 镜像、删除数据卷或直接覆盖数据库。需要数据恢复时按隔离恢复流程执行。
6. 首次切换后日常重建须使用 `docker compose -f compose.yaml -f compose.upgrade.yaml -f compose.active.yaml up -d --no-build --pull never --wait`。升级器本身和公钥更新仍由宿主机管理员维护。若关闭服务，先确认无任务，保留当前镜像覆盖文件，停止并禁用 systemd 服务，重建时去掉 compose.upgrade.yaml。


首次启用后尚无 compose.active.yaml 时，只使用前两个文件。检查服务用 `systemctl status inboxharbor-updater`。更新过程中禁止并行重建或运行旧站。受控升级只替换应用镜像，不会同步宿主机 Git、升级脚本和 systemd 文件。

## 旧 KV 数据迁移

只有单用户旧数据仍在 KV 的站点需要这一步。已有多用户表的普通升级由启动时的数据库迁移处理。旧 data.json 必须先保留原件并置于正确的数据目录。新站必须先创建启用的 Owner，核实旧邮箱应归该用户。先对原版本停机备份。下列命令适用于普通 Compose，受控部署按上文带齐覆盖文件。

```sh
docker compose stop inboxharbor
docker compose run --rm --no-deps inboxharbor npm run backup
docker compose run --rm --no-deps inboxharbor npm run migrate:legacy -- --dry-run
```

预演会初始化存储，可能把 data.json 载入 KV，并写入 /data/migration-report.json。核对邮箱、邮件、孤立邮件、规则和通知计数。确认无误后执行：

```sh
docker compose run --rm --no-deps inboxharbor npm run migrate:legacy
docker compose start inboxharbor
```

记录 runId 和备份目录，登录抽查归属、邮件、通知目标。若需回滚，先停服并保存当前状态，用实际 runId 执行 `docker compose run --rm --no-deps inboxharbor npm run migrate:legacy -- --rollback RUN_ID`。完整核验后再启动。不要删除旧 KV、原始数据或锁文件。

## 站点打不开

1. 先检查 DNS、证书和反代，再在服务器执行 `curl -fsS -o /dev/null http://127.0.0.1:5555/`。本机成功但外网失败时核对 Host、HTTPS 根地址及反代规则。
2. 运行 `docker compose ps -a`、`docker compose logs --tail=100 inboxharbor`、`df -h`。日志可能含管理口令，禁止直接公开。数据库锁报错时排查同卷重复实例，不手工删除锁。
3. 首次设置突然重现时立即停止操作，检查卷、项目名、DATA_DIR、原密钥和容器镜像。不要创建新 Owner 覆盖排障现场。
4. 升级卡住时先查看 `journalctl -u inboxharbor-updater -n 100`，如状态为 emergency，保留旧镜像与状态文件并暂停自动操作。恢复验收前不开放公网流量。
