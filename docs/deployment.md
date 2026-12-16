# 部署指南

本指南以 Linux、Docker Engine 和 Compose v2 为例。普通安装不要求宿主机 Node.js。可使用宝塔终端或 SSH 完成首次部署。命令在服务器运行，不需要在个人电脑保存源码。

## 先确定部署模式

- 第一次安装使用下方流程。已安装请转到[运维手册](operations.md)，先确认项目名、卷和密钥。不要重新初始化 Owner。
- 需要从后台安装签名版本时，另按[受控升级](operations.md#受控升级)配置独立服务。未启用时仍可在网页查看版本。
- 默认卷名固定为 `inboxharbor-data`。同一 Docker 主机不要按本指南启动第二套实例，改目录名也会复用这个卷。

## 安装前检查

1. 准备独立域名，解析到服务器。宝塔可从软件商店安装 Docker 管理器和 Nginx。只向用户开放 HTTPS，应用端口 5555 保留回环绑定。
2. 以服务器管理员身份检查工具和空间。Compose 帮助中应有 `--wait-timeout`。如果已存在同名卷或容器，先查清来源。

```sh
git --version
docker version
docker compose version
docker compose up --help | grep -- --wait-timeout
docker volume ls --filter name=inboxharbor-data
docker ps -a --filter volume=inboxharbor-data
df -h
```

3. 将代码置于静态站点目录之外。先确认来源、分支和提交。目录已存在时停止，不覆盖旧文件。

```sh
git clone --branch main https://github.com/nbbk/inbox-harbor.git /opt/inbox-harbor
cd /opt/inbox-harbor
git remote get-url origin
git log -1 --oneline
git status --short
```

## 首次启动

先把下面示例域名替换成自己的 HTTPS 根地址。不要加路径、查询参数或尾部斜杠。首次登录会检查请求来源，不能等登录后再修正错误域名。已有 .env 时用编辑器修改，保留其他内容。

```sh
cd /opt/inbox-harbor
(umask 077; set -C; printf '%s\n' 'PUBLIC_BASE_URL=https://mail.example.com' > .env)
docker compose config --quiet
sh scripts/start-linux.sh
docker compose ps
curl -fsS -o /dev/null http://127.0.0.1:5555/
```

脚本会构建 Node 24 镜像、等待容器健康并显示管理口令。请使用私人终端，不要录屏或上传输出。干净的 Git 仓库会记录构建提交。首次构建需要能访问镜像仓库及 npm。失败时核对磁盘、容器状态及本机日志，避免清空卷重试。

默认在卷内生成主密钥和管理口令。也可在**新建数据库前**通过受保护的 .env 配置 `INBOXHARBOR_MASTER_KEY`（64 个十六进制字符或 32 字节的 Base64）和 `INBOXHARBOR_ADMIN_TOKEN`。不要在已有数据库上直接更换密钥。立即按[恢复手册](recovery.md)独立保存原密钥。

## 宝塔 / Nginx 反向代理

1. 创建域名站点并申请证书，HTTP 跳转 HTTPS。网站根目录不能指向项目、备份或数据目录。先限制访问来源，完成 Owner 初始化后再开放。
2. 宝塔反代目标为 `http://127.0.0.1:5555`，发送域名设为原访问域名。使用 Nginx 时，在对应 HTTPS server 内配置下方规则。已有 location / 时编辑已有规则，避免重复。关闭代理缓存与缓冲，保持 SSE 提醒连接。

```nginx
location / {
    proxy_pass http://127.0.0.1:5555;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 360s;
}
```

3. 在面板测试配置并重载，或使用对应 Nginx 安装的 `nginx -t`，通过后重载。用无痕窗口访问实际 HTTPS 地址，确认首页、登录、隐私政策和服务条款都能打开。不要缓存用户接口、附件或分享链接。
4. 限流按客户端 IP 计数。默认不信任转发头，应用看到的是反代地址，多人共用反代时会共用同一限流额度。确认应用端口 5555 只能经可信反代访问（默认 Compose 已把端口绑定回环地址）、且反代按上例设置 `X-Forwarded-For` 后，在项目 `.env` 中启用可信代理，再重建容器使配置生效（单纯 restart 不会读取新环境）：

```sh
printf '%s\n' 'TRUST_PROXY=true' >> .env
docker compose up -d --no-build --pull never --force-recreate --wait
```

启用后应用信任一跳转发头，用真实客户端 IP 做限流。若应用端口可被绕过反代直接访问，不要启用：直连者可伪造 `X-Forwarded-For` 绕过限流，此时保持 `TRUST_PROXY` 为空。

## 初始化与验收

1. 在登录页选择“首次设置 Owner”，输入管理口令、站点邮箱和至少 12 位的独立密码。需要重新查看口令时在项目目录运行 `docker compose exec -T inboxharbor npm run credentials`。该命令仅反映环境变量中的连接器状态。
2. 复制一次性恢复码到离线密码管理器，退出再登录。进入个人中心绑定验证器。后台填写站点名称、Logo、运营者和联系邮箱，并在未登录窗口核对公开信息。
3. Owner 按[邮箱接入](oauth.md)配置连接器，普通成员只需连接各自邮箱。邀请一个测试成员，核对其无法进入管理后台或查看 Owner 邮件。
4. 先用非敏感测试邮件验收收信、搜索、验证码、通知和可选发信。再创建手动备份，下载、校验并在隔离环境演练还原。记录运行版本与数据库版本后再正式使用。

## 非 Docker 备用方式

仅用于隔离调试。安装 Node.js 24，进入项目目录，执行 `npm ci --omit=dev`。预先设置独立、可写且不公开的 DATA_DIR，运行 `npm start`。另一个终端使用同一 DATA_DIR 执行 `npm run credentials`。前台进程会随终端退出。Compose 的 .env 不会自动成为独立 Node 进程的环境。
