# 远程界面部署：页面在公网，执行在本机

## 为什么要这样

星火内核原本是"本机应用"：SQLite、素材文件、PowerShell、FFmpeg、Python、即梦浏览器都在执行机上。
把整套内核搬到一台普通云主机上并不现实——那台机器没有你的浏览器登录态、没有 GPU/媒体工具链，
也不该由它来支付生图/生视频费用。

所以生产形态定为：

```
浏览器（任何地方）
      │  HTTPS
      ▼
静态页面（Cloudflare Pages / Vercel / 任意静态托管）   ← 只有 web 构建产物
      │  HTTPS + Bearer 令牌
      ▼
隧道（cloudflared 等）→ 本机内核 http://127.0.0.1:8788   ← 真正执行
```

页面只是界面；生成、渲染、字幕、即梦提交全部在本机执行。

## 一、执行机（本机）

1. 在 `C:\Starforge\shared\production.env` 增加：

```ini
KERNEL_PUBLIC_TOKEN=换成一串足够长的随机值
# 可选：只允许指定页面来源；不写则允许任意来源（仍由令牌把关）
KERNEL_PUBLIC_ORIGINS=https://你的页面域名
```

2. 重启内核服务（supervisor），确认：

```powershell
# 健康检查匿名可访问
curl.exe http://127.0.0.1:8788/api/health
# 其它接口需要令牌
curl.exe -H "Authorization: Bearer <令牌>" http://127.0.0.1:8788/api/dramas
```

未设置 `KERNEL_PUBLIC_TOKEN` 时行为与以前完全一致（本机直连、不需要令牌）。

## 二、构建页面

必须从**真实路径**构建（`C:\Starforge\current` 是 junction，Vite 会算错相对路径）：

```powershell
cd C:\Starforge\releases\<当前发布目录>
npm run build:web        # 产物：dist/web
```

`dist/web/config.json` 默认是：

```json
{ "apiBase": "", "requireToken": true }
```

- `apiBase` 为空：页面与内核同源（本机直接打开 `http://127.0.0.1:8788`）；
- `apiBase` 指向隧道地址：页面托管在外部时使用。

## 三、建隧道并写入页面配置

```powershell
node scripts/public-web.mjs --web-dir dist/web
```

脚本会：确认本机内核在线 → 启动 cloudflared 临时隧道 → 把
`https://xxxx.trycloudflare.com` 写进 `dist/web/config.json`。

注意：临时隧道地址每次启动都会变；要固定地址请用 cloudflared 命名隧道并自己维护 `config.json`。

## 四、上传静态页面

把 `dist/web` 整个目录上传到静态托管（Cloudflare Pages / Vercel / 对象存储 + CDN 均可）。
页面打开后会要求"连接执行机"，粘贴 `KERNEL_PUBLIC_TOKEN` 即可；令牌只保存在该浏览器的 localStorage。

## 五、安全边界

- 令牌只放在执行机的 `production.env` 和浏览器 localStorage，不写进 `config.json`；
- 除 `GET /api/health` 外所有 `/api/*` 默认要求令牌，未配置令牌时不启用；
- `KERNEL_PUBLIC_ORIGINS` 可进一步限制允许的页面来源；
- 页面能力与执行机能力一致：页面上看到"缺少 powershell / worker 已关闭"说明连错了机器——
  这是执行机（本机）的健康状态，不是页面服务器的问题。

## 六、常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面提示 `UNAUTHORIZED` | 令牌缺失或与执行机不一致 | 重新粘贴；确认执行机已设置并重启 |
| 页面提示 `ORIGIN_NOT_ALLOWED` | `KERNEL_PUBLIC_ORIGINS` 不含该域名 | 补上来源或留空 |
| 页面能打开但数据全空 | `config.json` 的 `apiBase` 指到了错误的机器 | 改成隧道地址并重新上传 |
| 提示缺少 powershell / worker 关闭 | 连到了一个"没有执行能力"的内核实例 | 把 `apiBase` 指回本机内核；不要在其他机器上再跑一份内核 |
| 隧道地址失效 | 临时隧道重启 | 重跑 `scripts/public-web.mjs` 并重传 `config.json` |

## 七、服务器部署（页面容器 + 反代）

如果你已经有一台带 nginx/共享网络的服务器（例如 siounex 那套部署），推荐用「页面容器」而不是把内核搬过去：

```bash
cp deploy/env.web.example .env.web
# 填 KERNEL_UPSTREAM_URL（本机内核的隧道/公网地址）与 KERNEL_UPSTREAM_TOKEN（production.env 里的 KERNEL_PUBLIC_TOKEN）
docker compose --env-file .env.web -f deploy/web.compose.yml up -d --build
```

接入共享 nginx（semgravio-infra，例如 siounex 那套部署）的服务器**不要手工执行上面的命令**：手工启动的页面容器
要经共享 nginx 的站点配置才对外服务。那类服务器走仓库自己的发布脚本 `deploy/release.sh`
（会连同站点配置切换、停掉原来的全量内核容器和冒烟一起做），步骤、访问控制的现状与注意事项见 `deploy/部署文档.md`。

容器只做两件事：托管 `dist/web` 静态页面；把 `/api`、`/ref` 反向代理到执行机，并自动注入
`Authorization: Bearer <token>`。浏览器面对的是同源页面，因此不需要 CORS，也不需要手动粘贴令牌。

与把整个内核跑在服务器上的做法（本仓最初接入服务器时这么部署过，编排文件 `deploy/app.compose.yml` 已在改用页面容器时移除）相比：

| | 整个内核跑在服务器上 | 页面容器（web.compose.yml） |
|---|---|---|
| 运行内容 | Node + 内核 + SQLite + 渲染 | 只有 nginx + 静态页面 |
| 需要 PowerShell/浏览器/FFmpeg | 需要（Linux 上基本不可用） | 不需要 |
| 生成/即梦提交 | 在服务器（没有登录态与工具链） | 在你电脑上 |
| 数据存在哪 | 服务器的数据卷 | 你电脑上 |
| 适合 | 有完整 Windows 执行环境的服务器 | 任意服务器/CDN |

切换到页面容器后，页面上不会再出现「缺少 powershell / 后台任务 worker 已关闭」——因为执行能力来自你本机的内核。

## 八、稳定地址：反向 SSH 隧道（推荐用于自有域名不在 Cloudflare 的情况）

域名 DNS 不在 Cloudflare 时无法使用命名隧道。改用反向 SSH，把本机内核映射到服务器 Docker 网桥地址：

```
浏览器 → 共享 nginx(443) → 页面容器 → http://172.18.0.1:18788
                                                    │ 反向 SSH（执行机主动连出）
                                                    ▼
                                       本机 127.0.0.1:8788（星火内核）
```

**服务器一次配置**（已由本次部署完成）：`/etc/ssh/sshd_config.d/10-starforge-gatewayports.conf` 写
`GatewayPorts clientspecified` 并 `systemctl reload ssh`，允许执行机把远端端口绑到 `172.18.0.1`。

**执行机**：`node scripts/reverse-tunnel.mjs run` 常驻（登录启动项 + 每 5 分钟看门狗），
断线 5 秒后自动重连，状态与日志在 `C:\Starforge\shared\state|logs\reverse-tunnel*`。

**页面容器**：`.env.web` 的 `KERNEL_UPSTREAM_URL=http://172.18.0.1:18788`（内网地址，仅 Docker 网桥可达），
改完 `docker compose -f deploy/web.compose.yml up -d` 重建即可；域名、证书、共享 nginx 都不需要动。

切换后临时隧道守护（`StarforgeExecutionMachine*` 计划任务）保持停用，避免它覆盖上游地址。
