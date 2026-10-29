# 控制面登录页

试点账户和节点配对有一个最小页面。它是现有 Vite 应用里的另一个入口 `web/control.html`，由内核一起提供，不是第二套前端，也不改制作工作台。

页面只做这些事：

1. `POST /api/v1/auth/register` 与 `POST /api/v1/auth/login`（邮箱 + 密码，请求头 `X-Starforge-Protocol: 1`）
2. `GET /api/v1/me` 显示当前身份
3. `POST /api/v1/auth/logout`
4. `POST /api/v1/nodes/pairings` 签发一次性配对码，并给出可直接粘贴的 PowerShell：`KERNEL_DATA_DIR` 写成试点布局 `C:\Starforge\pilot\shared\data`，启动命令是 `npm.cmd run node:agent`（调用 `npm.cmd`，不加载 `npm.ps1`，因此不用放宽执行策略）

会话 bearer 记在本标签页的 `sessionStorage`（键 `starforge.control.session`）。请求同时带 cookie，因此 API 已经设置的 HttpOnly `starforge_session` 在没有 bearer 时仍然有效。带了错误的 `Authorization` 时，API 不会改读 cookie；页面遇到 401 会丢掉这份 bearer 再试一次 cookie。密码、bearer 和配对码不进日志。

不做 SSO、密码重置、邀请、账单或媒体界面。生产 `8788` 仍然不要设置 `KERNEL_CONTROL_AUTH` 或 `KERNEL_CONTROL_TOKEN`。页面可以跟着前端构建出现，但账户路由保持关闭，注册会得到 401。

## 对着本地 8790 打开

先构建前端，再在试点进程上打开静态页。数据目录用现有的 `KERNEL_DATA_DIR`。

```powershell
npm run build:web
$env:HOST = '127.0.0.1'
$env:PORT = '8790'
$env:KERNEL_DATA_DIR = 'C:\Starforge\pilot\shared\data'
$env:KERNEL_CONTROL_AUTH = '1'
$env:KERNEL_SERVE_WEB = '1'
npm start
```

浏览器打开 <http://127.0.0.1:8790/control> （或 `/control.html`）。

1. 注册邮箱和至少 8 位的密码。
2. 页面用 `GET /api/v1/me` 显示邮箱、用户 ID 和租户 ID。
3. origin 默认是当前页面的源。8790 上保持 `http://127.0.0.1:8790`。
4. 生成配对码。码只显示这一次，约 5 分钟内有效。把它贴进节点的 `KERNEL_CONTROL_PAIRING_CODE`。
5. 退出后再登录，身份仍然来自 `/me`。

开发时也可以让 Vite 代理到已经开着的试点：

```powershell
$env:KERNEL_API = 'http://127.0.0.1:8790'
npm run web
```

打开 <http://127.0.0.1:4173/control>。这时页面源是 `4173`。节点若要直接打试点，把 origin 改成 `http://127.0.0.1:8790`，或打开 `http://127.0.0.1:4173/control?origin=http://127.0.0.1:8790`。

`KERNEL_CONTROL_BASE_URL` 与 `KERNEL_CONTROL_ORIGIN` 必须和这枚配对码上的 origin 一致。页面复制出来的片段把当次配对码填进 `KERNEL_CONTROL_PAIRING_CODE`，数据目录用上面的试点路径，末行是 `npm.cmd run node:agent`。bash 把 `$env:NAME = 'value'` 换成 `export NAME='value'`，并把 `npm.cmd` 换成 `npm`。其余变量见 [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)。

## 测试

```powershell
node --import ./scripts/test-runtime-isolation.mjs --test web/src/control-client.test.ts
node --import ./scripts/test-runtime-isolation.mjs --test src/control-plane.test.ts
```

客户端测试覆盖注册正文、协议头、过期 bearer 回退到 cookie，以及在 `KERNEL_CONTROL_AUTH=1` 的控制面上走通注册 → `/me` → 配对码 → 退出 → 再登录。未打开账户路由时不创建用户。

## 相关文档

- [账户会话](ARCHITECTURE_CONTROL_AUTH.md)
- [薄控制面 BFF](ARCHITECTURE_CONTROL_BFF.md)
- [节点轮询客户端](ARCHITECTURE_NODE_AGENT.md)
