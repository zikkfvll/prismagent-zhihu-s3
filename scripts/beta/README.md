# 邀请内测部署（独立 ECS 进程）

旧域、旧 worker、旧数据目录和旧站点块均不改，不迁移访客。只允许独立新库和一个 API 实例。不要把本目录的配置指向旧服务。以下为获批后的人工操作，不包含远程连接、自动推送或 DNS 修改。

## 1. 在开发机准备

使用 Node 24.21、npm ci 安装的锁定依赖。根目录执行：

```sh
bash scripts/beta/package.sh
mkdir -m 700 /私有路径/team
node scripts/beta/manage.mjs invite /私有路径/team 5
```

## 公开提交入口

在支持 `public` 的版本上线后，关闭写入并原子替换权限为 0600 的控制文件，将 `stage` 设为 `public`，保留 `version` 和已授权的历史成员摘要。新环境可从 `{"enabled":false,"version":"v1","stage":"public","invites":[]}` 开始。用 `ops.sh open` 开启服务。公开模式无需创建或分发邀请。匿名 `GET /api/p1/access` 应返回 `open`，同源 `POST /api/p1/session` 分配独立访客，未经会话访问个人数据仍应返回 401。暂停时新访客看到暂停提示，已有访客只读。回退至不认识 `public` 的旧版本前，先恢复关闭状态的原控制文件。

以浏览器 Cookie 识别访客。每个访客前两个新事项由团队付费，同一事项续聊不重复计数。换浏览器或清除 Cookie 会产生新身份。保留团队每日预算、IP 限流与并发限制。线上使用 systemd 加密凭据提供 `DEEPSEEK_API_KEY` 与独立的 `MODEL_CREDENTIAL_KEY`，禁止将它们写入前端或发布包。通过 `PUBLIC_ENTRY=1` 运行 `web/tests/beta-wire-pages.mjs` 可走公开入口的本机模拟流程。

脚本用同一个 Git 提交构建前后端，未提交的页面和 API 改动不会进入发布包。发布包为 `output/beta-<12位提交号>.tar.gz`，不含 `.git`、本地依赖、测试输出、凭证或旧 worker 实现。只传发布包与 `control.json`，后者只存摘要，默认关闭。以下邀请分发说明仅适用于受限模式。`invites.txt` 仅在本地私下分发，一人一码、一次使用，不截图、不进日志。保留浏览器 Cookie；清 Cookie 不可找回原身份。追加成员时保留原摘要和 `version`，原子替换控制文件；移除即撤权。不要在每次升级时重建控制文件。

## 2. 首装（Linux，root）

要求宿主机 systemd、Docker Compose v2、Caddy 2、openssl、gzip、flock、runuser、GNU coreutils。确认内存、磁盘、镜像可用，回环 33306、8790 未占，Caddy 在宿主机直接接收 HTTPS（无上游 CDN）。准备独立的 Node 24.21 和同版 npm，Node 二进制置于 `/opt/prismagent-api/node`，不替换旧站 Node。若 Caddy 在容器内，先解决回环可达与可信代理地址，不能直接照搬。

```bash
set -euo pipefail
base=/opt/prismagent-api
etc=/etc/prismagent-api
sha=替换为包名中的提交号
useradd --system --user-group --home-dir /var/lib/prismagent-api --shell /usr/sbin/nologin prismagent-api
install -d -m 755 "$base/releases" "$base/releases/$sha"
install -d -m 750 -g prismagent-api "$etc"
install -d -m 750 -g prismagent-api /var/lib/prismagent-api
install -d -m 700 -o prismagent-api -g prismagent-api /var/lib/prismagent-api/{journal,control}
install -d -m 700 /var/backups/prismagent-api
umask 022
tar --no-same-owner -xzf "/root/beta-$sha.tar.gz" -C "$base/releases/$sha"
cd "$base/releases/$sha"
npm ci --include=dev --ignore-scripts --no-audit --no-fund
chmod 755 .
chmod -R a+rX pages
runuser -u prismagent-api -- test -r "$PWD/apps/api/src/serve.ts"
runuser -u caddy -- test -r "$PWD/pages/index.html"  # 若服务账户另有命名，使用实际账户
install -m 644 scripts/beta/runtime.env.example "$etc/runtime.env"
install -m 600 -o prismagent-api -g prismagent-api /root/control.json /var/lib/prismagent-api/control/control.json
install -m 600 scripts/beta/compose.yaml "$etc/"
install -m 644 scripts/beta/init.sql "$etc/"
umask 077
printf 'P1_DB_PASSWORD=%s\n' "$(openssl rand -hex 32)" > "$etc/secrets.env"
cp "$etc/secrets.env" "$etc/mysql.env"
printf 'MYSQL_ROOT_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> "$etc/mysql.env"
install -m 644 scripts/beta/*.service scripts/beta/*.timer /etc/systemd/system/
systemctl daemon-reload
bash scripts/beta/ops.sh db
bash scripts/beta/ops.sh activate "$sha"
systemctl enable prismagent-api.service
systemctl enable --now prismagent-api-backup.timer
```

`db` 只启动 `prismagent-db`，从本机容器读取 MySQL 公钥供 mysql2 固定校验。首次启动自动迁移主库和评测库。私密配置由 systemd 注入，不能打开 shell 跟踪或打印 `docker compose config`。若需要手动判断，首次启动前在 `runtime.env` 显式设 `FEATURE_DECISIONS=true`；其余 `FEATURE_*` 都关闭。默认 `MODEL_MODE=fake` 不带供应商密钥，只验证协议；真实聊天需另获费用许可后设置 `MODEL_MODE=live`，由受限环境文件 `secrets.env` 注入 `DEEPSEEK_API_KEY`，执行 `ops.sh restart`。禁止把供应商密钥放进 mysql.env 或静态构建。内测的主答、守卫、旁路、改写、任务及其派生模型全部关闭思考。`P2_MAX_ACTIVE_CHATS` 控制全站同时处理的对话数（1 至 4），超出时 429，按提示稍后重试。

## 3. 选择入口并验收

默认把 `beta.prism.dayjufen.top` 单独解析到 ECS，开放 80/443，Caddy 自动签证。无 DNS 时，先改 `runtime.env`：`P2_TEMPORARY_IP=true`、`P2_ORIGIN=https://实际公网IPv4:9443`，安全组只对队员开放该独立端口。仅使用专用可信 IP，Cookie 不隔离同一 IP 的不同端口。`site` 生成 `tls internal`，通过可信渠道分发并核验 Caddy 根证书公钥指纹，队员安装信任后再访问，不跳过 TLS 校验，绝不分发私钥。换域名不共享 Cookie，需要新邀请。

```bash
cd /opt/prismagent-api/current
bash scripts/beta/ops.sh health
bash scripts/beta/ops.sh site > /etc/caddy/Caddyfile.beta.new
chmod 644 /etc/caddy/Caddyfile.beta.new
mv /etc/caddy/Caddyfile.beta.new /etc/caddy/Caddyfile.beta
```

只在主 Caddyfile 顶层新增一次 `import /etc/caddy/Caddyfile.beta`，避免重复通配导入；保留其他站点。`caddy validate --config /etc/caddy/Caddyfile` 通过后 `systemctl reload caddy`。核对 `curl -fsS https://beta.prism.dayjufen.top/api/health` 为 ok、ready、预期模型，`/api/p1/access` 为 legacy，`/api/internal/drain` 为 404；临时入口换成 IP 地址，curl 需 `--cacert` 指定已核验的根证书。然后：

```bash
bash scripts/beta/ops.sh open
```

确认未登录 `access` 为 invite。用专用测试码建事项、聊两轮、点引用、改答，点右上进度查看记忆。开判断时展开「确认路线与保存判断」，确认两条路线、保存草稿、确认存版，刷新核对。普通 fake 不保证产生账本内容；浏览器验收使用专用 fake 模型经过实际解析与入库。没有真实剖面、实验室、时间机器、换题、撤回、个人 API、知乎检索或长期档案入口。所有写入都需服务端授权。

## 4. 日常运维

从 `/opt/prismagent-api/current` 执行 `bash scripts/beta/ops.sh <命令>`。首次上线后不要重复生成数据库口令。新发布只需新建独立 `releases/<sha>`，解包、安装依赖、确认页面可读后执行 `activate <sha>`，保留上一个发布目录。

| 命令 | 行为 |
| --- | --- |
| `close` / `open` / `state` | 即时关闭、健康检查后开放、查看入口状态。关闭后新访客去旧站，现有访客只读。 |
| `restart` / `backup` | 关写入、最多等 30 秒排空、停单进程、双库冷备、启动、检查、还原原开关。排空超时保持关闭并中止，人工核对后再试。 |
| `rollback` | 一键切回上一次代码和页面，不还原数据库或环境文件。新发布健康失败也尝试自动切回；环境配置错误时先修配置。 |
| `health` | 本机检查数据库和模型模式；另需从公网核对反代与邀请状态。 |

**重启可能打断正在进行的对话。** 安排在低峰，不能双进程或滚动发布。未完成请求在重启后按中断处理，核对原话后手动重发，不批量补发。每天北京时间 04:40 冷备，保留 7 天。首次部署请执行 `backup` 并核对同一前缀的两份 gzip，检查定时器和磁盘加密。`/var/lib/prismagent-api/journal` 是独立删除清单和限流信息，须独立持久保护，绝不使用内容备份覆盖它。

只有负责人批准才可做数据恢复，会丢失备份后的新增数据。先 `close`、`backup`，确认排空后停 `prismagent-api`，保留原卷。先在隔离环境校验同一组 `primary`、`evaluation`，再将两份分别导入两个空库，保持原 journal 和 control，不对活动库直接覆盖。以下在 root bash 中执行，`stem` 指已批准的绝对路径前缀，不含 `-primary.sql.gz`：

```bash
set -euo pipefail
source /opt/prismagent-api/current/scripts/beta/ops.sh
gzip -t "$stem-primary.sql.gz" "$stem-evaluation.sql.gz"
for part in primary evaluation; do
  db=prism_p1_beta
  if [[ $part == evaluation ]]; then db+=_evaluation; fi
  gzip -dc "$stem-$part.sql.gz" | compose exec -T mysql sh -ec 'export MYSQL_PWD="$MYSQL_PASSWORD"; exec mysql -h127.0.0.1 -u prism "$1"' sh "$db"
done
systemctl start prismagent-api
manage health
```

启动自动迁移并重放清单；清单丢失或绑定不符时禁止绕过。确认删除记录不复活、无关版本与评测库正确后方可 `open`。

## 5. 本地回归

仅限本线 Lima `prism-x86`、项目 `prism-wire`、MySQL 33134，使用本线 compose（不是本目录 ECS 配置）。先 `npm run migrate:p1` 再 `npm run test:p1`。Node 24、OpenSSL 3、Playwright Chromium 就绪后，根目录执行：

```bash
export COMPOSE_PROJECT_NAME=prism-wire P1_DB_PORT=33134
export PLAYWRIGHT_BROWSERS_PATH="$HOME/Library/Caches/ms-playwright"
npm install --prefix output/playwright --no-save --ignore-scripts axe-core@4.11.1
HOME="$PWD/output/home" BETA_AXE=1 node --test web/tests/beta-wire-pages.mjs
node --test scripts/beta/ops.test.mjs web/tests/*.test.mjs
```

输出 `output/playwright/<宽度>-<状态>.png`、axe JSON，仅本地保留。恢复演练用 `apps/api/testing/restore.ts`，只允许本线 Compose 和专用 `_ci`、`_restore` 库，参见 `apps/api/ISOLATION.md`。完成后只对本线 `down --volumes`，不停虚拟机。
