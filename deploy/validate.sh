#!/usr/bin/env bash
# 部署物静态契约检查——只读仓库文件，不构建镜像、不起容器、不连服务器。
# 每条验收标准对应一组断言；任一 FAIL 退出码为 1。改任何部署物后跑它回归（PowerShell 里：bash deploy/validate.sh）。
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

fail=0
ok() { printf 'PASS  %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
check() {
  local name="$1" file="$2" pattern="$3" invert="${4:-}"
  if [ ! -f "$file" ]; then
    bad "$name（缺文件 $file）"
    return
  fi
  if grep -Eq -- "$pattern" "$file" 2>/dev/null; then
    [ -n "$invert" ] && bad "$name" || ok "$name"
  else
    [ -n "$invert" ] && ok "$name" || bad "$name"
  fi
}
check_sh() {
  local name="$1" file="$2"
  if [ ! -f "$file" ]; then
    bad "$name（缺文件 $file）"
    return
  fi
  if bash -n "$file" 2>/dev/null; then
    ok "$name"
  else
    bad "$name（bash -n 语法错误）"
  fi
}
# Git Bash 的 grep 读文件时看不到 \r，换行符用 file 判
check_lf() {
  local name="$1" file="$2"
  if [ ! -f "$file" ]; then
    bad "$name（缺文件 $file）"
  elif file "$file" | grep -q 'CRLF'; then
    bad "$name（$file 含 CRLF）"
  else
    ok "$name"
  fi
}

APP='deploy/app.compose.yml'
DOCKERFILE='deploy/app.Dockerfile'
CONF='deploy/nginx/starforge-kernel.conf'
ENVX='deploy/env.app.example'
BUNDLE_SH='deploy/build-bundle.sh'
REL='deploy/release.sh'
OPS='deploy/server.sh'
SMOKE='deploy/smoke-remote.sh'
IMPORT='deploy/import-data.sh'
IMPORT_IN='deploy/import-data-in-container.sh'
LOCAL='deploy/local.sh'
LOCAL_APP='deploy/app-local.compose.yml'

echo '== A. 镜像与生产编排 =='
check 'Dockerfile deps 阶段（按锁文件装依赖）' "$DOCKERFILE" '^FROM node:22-trixie-slim AS deps$'
check 'Dockerfile builder 阶段（前端构建）' "$DOCKERFILE" '^FROM node:22-trixie-slim AS builder$'
check 'Dockerfile runtime 阶段只留生产依赖与产物' "$DOCKERFILE" '^FROM node:22-trixie-slim AS runner$'
check 'Dockerfile 不再使用 Debian 12 基础镜像（自带 FFmpeg 5.1，不认代码用的 -enc_time_base filter）' "$DOCKERFILE" 'bookworm' invert=1
check 'Dockerfile 固化 NODE_ENV=production' "$DOCKERFILE" 'ENV NODE_ENV=production'
check 'Dockerfile 以非 root 用户运行' "$DOCKERFILE" '^USER node$'
check 'Dockerfile 不要求登录相关的构建参数（本版本没有登录）' "$DOCKERFILE" 'CLERK' invert=1
check 'Dockerfile 带上 FFmpeg 与中文字体' "$DOCKERFILE" 'ffmpeg fonts-dejavu-core fonts-noto-cjk fonts-arphic-ukai'
check 'Dockerfile 字体映射自检（Microsoft YaHei → Noto Sans CJK SC）' "$DOCKERFILE" "fc-match .*'Microsoft YaHei' \| grep -q '\^Noto Sans CJK SC'"
check 'Dockerfile 字体映射自检（SimSun → Noto Serif CJK SC）' "$DOCKERFILE" "fc-match .*'SimSun' \| grep -q '\^Noto Serif CJK SC'"
check 'Dockerfile 字体映射自检（KaiTi → AR PL UKai CN）' "$DOCKERFILE" "fc-match .*'KaiTi' \| grep -q '\^AR PL UKai CN'"
check 'Dockerfile 思源宋体文件自检（前情回顾、下集预告的包装模板按绝对路径用它）' "$DOCKERFILE" 'test -f /usr/share/fonts/opentype/noto/NotoSerifCJK-Bold\.ttc'
check 'Dockerfile DejaVu 字体文件自检（质检缩略图的时间标签按绝对路径用它）' "$DOCKERFILE" 'test -f /usr/share/fonts/truetype/dejavu/DejaVuSans\.ttf'
# 构建自检是防止「环境又出问题」的第一道保险：基础镜像里的工具不满足代码要求时，构建直接失败，带不到线上
check 'Dockerfile FFmpeg 自检：实际用 -enc_time_base filter 编码一段（FFmpeg 7 起才支持，成片渲染在用）' "$DOCKERFILE" '-enc_time_base:v filter'
check 'Dockerfile FFmpeg 自检：代码点名用到的编码器逐项确认' "$DOCKERFILE" 'encoder=libx264 encoder=libx265 encoder=aac encoder=flac encoder=alac encoder=pcm_s16le encoder=libwebp'
check 'Dockerfile FFmpeg 自检：字幕烧录与文字滤镜逐项确认' "$DOCKERFILE" 'filter=ass filter=drawtext'
check 'Dockerfile FFmpeg 自检：缺任何一项就构建失败' "$DOCKERFILE" 'FFmpeg 缺少 \$item.*>&2; exit 1'
check 'Dockerfile apt 源可用构建参数替换，默认官方源（服务器不变；本地网络不通时换镜像）' "$DOCKERFILE" '^ARG DEBIAN_MIRROR=http://deb\.debian\.org$'
check 'Dockerfile 装 Python 依赖清单' "$DOCKERFILE" '-r requirements-face-grid.txt -r requirements-reference-upload.txt'
check 'Dockerfile 把 tools 带进镜像（src 运行时直接 import tools/jimeng/scripts）' "$DOCKERFILE" '^COPY --from=builder --chown=node:node /app/tools \./tools$'
check 'Dockerfile 把 web 源码带进镜像（发布前的镜像内测试要用：web 下的测试、服务端测试 import 的共享模块与样图）' "$DOCKERFILE" '^COPY --from=builder --chown=node:node /app/web \./web$'
check 'Dockerfile 数据目录沿用线上数据卷的路径且归 node' "$DOCKERFILE" 'chown node:node /home/runner/starforge-data'
check 'Dockerfile Codex 沙箱改用 Landlock（默认安全设置的容器里 bubblewrap 起不来）' "$DOCKERFILE" 'use_legacy_landlock = true'
check 'Dockerfile 启动命令：node scripts/start-production.mjs' "$DOCKERFILE" '^CMD \["node", "scripts/start-production\.mjs"\]$'
# package.json 有 postinstall，npm ci 会执行它：脚本要在同一个构建阶段内先于 npm ci 就位，否则构建直接失败
if grep -q '"postinstall"' package.json; then
  if awk '/^FROM / { ready = 0 } /^COPY scripts\/patch-codex-windows-hide\.mjs scripts\/$/ { ready = 1 } /^RUN npm ci/ { if (!ready) bad = 1 } END { exit bad + 0 }' "$DOCKERFILE"; then
    ok 'postinstall 脚本在同一个构建阶段内先于 npm ci 就位'
  else
    bad 'package.json 有 postinstall，但 Dockerfile 里的 npm ci 之前没 COPY scripts/patch-codex-windows-hide.mjs'
  fi
fi
check 'compose 显式项目名（防同目录多 compose 撞默认项目名）' "$APP" '^name: starforge-kernel$'
check 'compose 显式镜像名（防构建产物同名互相覆盖）' "$APP" '^[[:space:]]+image: starforge-kernel:'
check 'compose 容器名 starforge-kernel（即 nginx 配置里的上游名）' "$APP" '^[[:space:]]+container_name: starforge-kernel$'
check 'compose 不要求登录相关的构建参数' "$APP" 'CLERK' invert=1
check 'compose 仅接入 external webnet' "$APP" '^[[:space:]]+external: true$'
check 'compose 不映射宿主端口（对外只经共享 nginx）' "$APP" '^[[:space:]]+ports:' invert=1
check 'compose 经 env_file 注入环境值（../.env.production，相对 compose 文件解析）' "$APP" '^[[:space:]]+- \.\./\.env\.production$'
check 'compose 配有健康检查' "$APP" '^[[:space:]]+healthcheck:'
check 'compose 健康检查读 /api/health 的正文（应用没有登录，要看到 ok 才算健康）' "$APP" "String\(await r\.text\(\)\)\.includes\("
check 'compose 健康检查不再把 401 当健康（本版本没有登录）' "$APP" 'status === 401' invert=1
check 'compose 重启策略 unless-stopped' "$APP" '^[[:space:]]+restart: unless-stopped$'
data_dir=$(grep -E '^[[:space:]]+KERNEL_DATA_DIR: ' "$APP" | awk '{print $2}')
if [ -n "$data_dir" ] && grep -Eq -- "^      - data:${data_dir}\$" "$APP"; then
  ok "compose 数据卷挂载点与 KERNEL_DATA_DIR 一致（$data_dir）"
else
  bad 'compose 数据卷挂载点必须等于 KERNEL_DATA_DIR（数据库里的媒体路径靠它）'
fi
check 'compose 数据卷用固定名（down 不删数据）' "$APP" '^[[:space:]]+name: starforge-kernel_data$'

echo '== B. 构建上下文与打包清单一致 =='
check '.dockerignore 是白名单（先整体忽略）' .dockerignore '^\*$'
check '.dockerignore 不放行 node_modules（本机是 Windows 二进制，不能进 Linux 镜像）' .dockerignore '^!node_modules' invert=1
check '.dockerignore 不放行 .env*（密钥不进镜像）' .dockerignore '^!\.env' invert=1
check '.dockerignore 不放行证书目录（私钥不进镜像）' .dockerignore '^!deploy/certs' invert=1
# 打包白名单里的构建输入，.dockerignore 必须逐项放行——服务器构建与本地试运行才用同一份内容；
# 反过来 .dockerignore 放行的路径也必须在打包清单里，否则服务器上会缺文件
include_block=$(sed -n '/^INCLUDE=(/,/^)/p' "$BUNDLE_SH")
n_total=0; n_ok=0
for p in $(printf '%s\n' "$include_block" | grep -oE '^  [a-zA-Z0-9._-]+$' | tr -d ' ' | grep -vx deploy); do
  n_total=$((n_total + 1))
  if grep -qx -- "!$p" .dockerignore; then n_ok=$((n_ok + 1)); else bad ".dockerignore 未放行打包清单里的构建输入 $p"; fi
done
if [ "$n_total" -eq 0 ]; then bad '读不出 build-bundle.sh 的 INCLUDE 清单'; fi
if [ "$n_ok" -gt 0 ] && [ "$n_ok" -eq "$n_total" ]; then ok "打包清单里的 $n_total 项构建输入 .dockerignore 全部放行"; fi
for p in $(grep -oE '^![a-zA-Z0-9._-]+' .dockerignore | tr -d '!'); do
  if printf '%s\n' "$include_block" | grep -qx -- "  $p"; then ok ".dockerignore 放行的 $p 在打包清单里"; else bad ".dockerignore 放行的 $p 不在打包清单里（服务器上会缺这个文件）"; fi
done
# src 运行时直接 import tools/jimeng/scripts 下的模块：tools 不进包，镜像里的应用起不来
if grep -rqE "tools/jimeng/scripts/[A-Za-z0-9.-]+\.mjs['\"]" src --include='*.ts' --exclude='*.test.ts' --exclude-dir=fixtures; then
  if printf '%s\n' "$include_block" | grep -qx -- '  tools'; then
    ok 'src 运行时引用 tools/jimeng/scripts，tools 在打包清单里'
  else
    bad 'src 运行时 import 了 tools/jimeng/scripts 下的模块，但 tools 不在打包清单里（镜像里的应用起不来）'
  fi
fi

echo '== C. 共享 nginx 接入配置 =='
check '站点配置存在' "$CONF" '.'
check '不声明 default_server（归 infra 兜底）' "$CONF" 'listen.*default_server' invert=1
check '80 统一跳转 HTTPS（301，保留 URI 与查询串）' "$CONF" 'return 301 https://\$host\$request_uri;'
check '443 TLS 终止' "$CONF" 'listen 443 ssl;'
check '证书引用自己名下的门禁安装路径 certs/starforge-kernel/' "$CONF" '^[[:space:]]*ssl_certificate[[:space:]]+/etc/nginx/certs/starforge-kernel/[^;[:space:]]+;'
check '私钥引用自己名下的门禁安装路径 certs/starforge-kernel/' "$CONF" '^[[:space:]]*ssl_certificate_key[[:space:]]+/etc/nginx/certs/starforge-kernel/[^;[:space:]]+\.key;'
other_certs=$(grep -oE '/etc/nginx/certs/[^/]+' "$CONF" | grep -vx '/etc/nginx/certs/starforge-kernel' || true)
if [ -z "$other_certs" ]; then ok '证书路径只引用自己名下的 certs/starforge-kernel/（不碰别的服务）'; else bad "证书路径引用了别的服务的目录：$other_certs"; fi
check '代理传递 Host' "$CONF" 'proxy_set_header Host \$host;'
check '代理传递客户端 IP' "$CONF" 'proxy_set_header X-Real-IP \$remote_addr;'
check '代理传递转发链' "$CONF" 'proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;'
check '代理传递协议头' "$CONF" 'proxy_set_header X-Forwarded-Proto \$scheme;'
check 'resolver 收在 server 块内（http 层已有 aiplatform.conf 的 resolver，同层重复会启动失败）' "$CONF" '^[[:space:]]+resolver 127\.0\.0\.11 '
check '上游用变量形式 proxy_pass（容器重建后重新解析）' "$CONF" 'proxy_pass http://\$upstream_app:5000;'
check '上游名等于应用容器名' "$CONF" 'set \$upstream_app starforge-kernel;'
check '请求体上限 300m（应用侧回传视频单文件 250MB）' "$CONF" 'client_max_body_size 300m;'
check '大响应不落盘缓冲（视频 Range 读取）' "$CONF" 'proxy_buffering off;'
check '长请求读超时（同步型 AI 任务，对齐应用侧 30 分钟）' "$CONF" 'proxy_read_timeout 1800s;'
check_lf '站点配置恒 LF' "$CONF"
# server_name：恰好两处、单行、同一个名字（门禁按单行抽取做撞车检测；脚本从第一行读域名）
names=$(grep -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | sed -E 's/^[[:space:]]*server_name[[:space:]]+//; s/;.*$//' || true)
if [ "$(printf '%s\n' "$names" | sort -u | wc -l)" = 1 ] && [ "$(printf '%s\n' "$names" | grep -c .)" = 2 ]; then
  ok "server_name 两处一致、单行书写：$(printf '%s\n' "$names" | head -1)"
else
  bad "server_name 须恰好两行且相同（实际：$(printf '%s\n' "$names" | tr '\n' ' ')）"
fi

echo '== D. 构建输入自洽 =='
check '锁文件的下载地址全部指向公共仓库（不留内网包代理地址）' package-lock.json 'replit' invert=1
resolved_total=$(grep -c '"resolved": ' package-lock.json)
resolved_public=$(grep -c '"resolved": "https://registry\.npmjs\.org/' package-lock.json)
if [ "$resolved_total" -gt 0 ] && [ "$resolved_total" = "$resolved_public" ]; then
  ok "锁文件 $resolved_total 条下载地址全部指向公共仓库"
else
  bad "锁文件有 $(( resolved_total - resolved_public )) 条下载地址不是公共仓库（换台机器装不了）"
fi
check '后端没有登录中间件（本版本没有登录，冒烟与健康检查按无登录设计）' src/server.ts 'clerkMiddleware|@hono/clerk-auth' invert=1
check '前端入口不依赖登录组件（本版本没有登录）' web/src/main.tsx 'clerk' invert=1

echo '== E. 服务器环境变量模板 =='
check '模板默认后台自动化关闭（验收模式启动，验收后再开）' "$ENVX" '^KERNEL_BACKGROUND_AUTOMATION_ENABLED=0$'
check '模板默认关闭发行自动化（依赖 Windows 浏览器）' "$ENVX" '^KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0$'
check '模板不打开即梦浏览器接管（依赖 Windows 浏览器；不写即关闭）' "$ENVX" '^KERNEL_JIMENG_AUTO_TAKEOVER=1$' invert=1
check '模板不含登录相关的变量（本版本没有登录）' "$ENVX" 'CLERK' invert=1
check '模板里的可选供应商密钥一律留空（真实值不进 Git）' "$ENVX" '^(DEEPSEEK|IMAGE2|ARK|VIDU)_API_KEY=.+$' invert=1
check '模板不含任何真实密钥' "$ENVX" '=(sk|pk)_(test|live)_[A-Za-z0-9._+/=-]{16,}' invert=1

echo '== F. 全部脚本语法 =='
for f in deploy/*.sh; do check_sh "$f 语法（bash -n）" "$f"; done
if command -v node >/dev/null 2>&1; then
  if node --check deploy/inspect-data.mjs 2>/dev/null; then ok 'deploy/inspect-data.mjs 语法（node --check）'; else bad 'deploy/inspect-data.mjs 语法（node --check）'; fi
fi

echo '== G. 一键发布链路 =='
check '打包拒绝脏工作区' "$BUNDLE_SH" '工作区有未提交改动'
check '带脏打包逃生开关 ALLOW_DIRTY＋醒目警告' "$BUNDLE_SH" 'ALLOW_DIRTY'
check '部署包记录 HEAD revision（REVISION 文件）' "$BUNDLE_SH" 'rev-parse HEAD > .*REVISION'
check '打包走 git archive（已提交源码，恒 LF）' "$BUNDLE_SH" 'git .*archive HEAD'
check '打包按白名单导出' "$BUNDLE_SH" 'INCLUDE=\('
check '打包排除断言：证书/私钥' "$BUNDLE_SH" "-name '\\*\\.pem' -o -name '\\*\\.key'"
check '打包排除断言：数据库' "$BUNDLE_SH" "-name '\\*\\.sqlite'"
check '打包排除断言：数据包' "$BUNDLE_SH" "-name '\\*\\.tar\\.gz'"
check '打包排除断言：.env*' "$BUNDLE_SH" "-o -name '\\.env\\*'"
check 'bundle 命名 starforge-kernel-deploy-*' "$BUNDLE_SH" 'starforge-kernel-deploy-'
check '默认目标 ubuntu@3.70.172.160（沿用 aiplatform / SiounexPP）' "$REL" 'SERVER_HOST="\$\{SERVER_HOST:-3\.70\.172\.160\}"'
check '默认密钥沿用 aiplatform（semgravio-eu-1.pem）' "$REL" 'semgravio-eu-1\.pem'
check '远端应用目录 starforge-kernel（可覆盖）' "$REL" 'REMOTE_DIR="\$\{REMOTE_DIR:-starforge-kernel\}"'
check 'infra 目录 semgravio-infra（可覆盖）' "$REL" 'INFRA_DIR="\$\{INFRA_DIR:-semgravio-infra\}"'
check '域名与证书文件名取自站点配置（换域名不用改脚本）' "$REL" 'server_name.*"\$CONF"|"\$CONF".*server_name'
check '前置检查含共享 nginx 健康' "$REL" 'semgravio-nginx'
check '前置检查含 webnet' "$REL" 'docker network inspect webnet'
check '前置检查含后台自动化开关取值（必须显式 0 或 1）' "$REL" 'KERNEL_BACKGROUND_AUTOMATION_ENABLED 必须显式写 0 或 1'
check '前置检查含发行自动化必须为 0' "$REL" 'KERNEL_DISTRIBUTION_AUTOMATION_ENABLED 必须是 0'
check '前置检查含即梦浏览器接管不能为 1' "$REL" 'KERNEL_JIMENG_AUTO_TAKEOVER 不能是 1'
check '前置检查含证书文件在场（文件名取自站点配置）' "$REL" 'CERT_NAMES'
check '前置检查含门禁脚本在场' "$REL" 'install-nginx-conf\.sh'
check '解包不覆盖现网 env 与证书（git archive 产物＋解包后现网输入复核）' "$REL" '解包后 .* 丢失'
check '构建前另存上一版镜像（构建后旧镜像没有标签，会被镜像清理带走）' "$REL" 'docker tag "\$SERVICE:latest" "\$SERVICE:previous"'
check '服务器构建带 --env-file' "$REL" 'docker compose --env-file \.env\.production -f deploy/app\.compose\.yml up -d --build'
check 'conf 与证书只经门禁安装' "$REL" 'install-nginx-conf\.sh" "\$SERVICE"'
check '发布含上传步骤（scp）' "$REL" 'scp -q -i'
check 'SKIP_BUILD=1 复用现有包开关' "$REL" 'SKIP_BUILD'
check '发布前在要上线的镜像里跑测试（第二道保险，部署层面的检查发现不了工具链与代码不匹配）' "$REL" 'deploy/verify-image\.sh'
check '跳过镜像内测试必须显式写 SKIP_IMAGE_TESTS=1' "$REL" 'SKIP_IMAGE_TESTS:-0'
check '发布冒烟走共用脚本 deploy/smoke-remote.sh' "$REL" 'bash deploy/smoke-remote\.sh'
# 门禁 reload 的瞬间旧 nginx 进程还在应答；就绪探测若带 -k，别的站点会替本站回 200，冒烟就会打到旧配置
check '就绪探测不带 -k（必须由本站证书应答，别的站点冒充不了）' "$REL" "until \[ \"\\\$\(curl -s -o /dev/null -w '%\{http_code\}' --resolve"
check '运维冒烟与发布冒烟共用同一脚本（运维入口侧）' "$OPS" 'smoke-remote\.sh'
check '运维冒烟的域名同样取自站点配置' "$OPS" 'server_name.*"\$CONF"'
check '冒烟走真实 SNI（--resolve，不依赖隐式 443 兜底）' "$SMOKE" 'resolve'
check '冒烟断言 HTTP→HTTPS 301' "$SMOKE" '"301"'
check '冒烟默认用系统信任库校验证书链（只有声明自签证书才加 -k）' "$SMOKE" '^\[ "\$\{SELF_SIGNED_CERT:-0\}" = "1" \] && INSECURE="-k"$'
check '冒烟断言 /api/health 200 且 ok（应用没有登录，接口无需凭据）' "$SMOKE" "\"\\\$health_code\" = \"200\" \\] && grep -qF '\"ok\":true'"
check '冒烟断言后台自动化开关与环境值一致' "$SMOKE" 'json_bool backgroundAutomationEnabled'
check '冒烟断言发行自动化关闭' "$SMOKE" 'json_bool distributionAutomationEnabled'
check '冒烟断言即梦浏览器接管关闭' "$SMOKE" 'json_bool jimengAutoTakeoverEnabled'
check '冒烟断言镜像里的外部运行时可用（ffmpeg / ffprobe / python）' "$SMOKE" 'for tool in ffmpeg ffprobe python; do'
check '冒烟断言 FFmpeg 主版本不低于 7（成片渲染的要求，版本过低时只有渲染才失败）' "$SMOKE" '^\s*ffmpeg_major=.*"version":"ffmpeg version \[0-9\]+'
check '冒烟的 FFmpeg 版本断言在线上不满足时判失败' "$SMOKE" '"\$ffmpeg_major" -ge 7'
check '冒烟断言公开图床路由 /ref/*' "$SMOKE" '/ref/'
check '冒烟断言前端入口脚本取得到' "$SMOKE" '/assets/index-'
check '冒烟的域名由调用方传入（脚本内不重复写）' "$SMOKE" 'siounexzhao\.com|semgravio\.com' invert=1
check '数据导入上传后校验 sha256' "$IMPORT" 'sha256sum'
# 变量名后面直接跟下划线加字母时，bash 会把整个串当成另一个变量名（$SERVICE_data ≠ ${SERVICE}_data）；
# 这类错误只在服务器上执行到那一行才暴露
for f in deploy/*.sh; do
  [ "$f" = deploy/validate.sh ] && continue    # 本文件自己的注释里就有这个反例
  check "$f 没有把变量名与后缀直接拼在一起" "$f" '\$[A-Z]+_(data|codex|db|name|path|file)[[:space:]":]' invert=1
done
check '数据导入失败时现有数据保留并重启应用' "$IMPORT" '现有数据原样保留'
check '数据导入删除服务器上的数据包副本' "$IMPORT" 'rm -f "\$HOME/\$PKG_NAME"'
check '数据导入经辅助容器执行' "$IMPORT" '/deploy/import-data-in-container\.sh'
check '数据导入先解到临时目录、校验通过才替换' "$IMPORT_IN" 'inspect-data\.mjs'
check '数据导入校验失败时带走临时目录' "$IMPORT_IN" "trap 'rm -rf \"\\\$INCOMING\"' EXIT"
check '旧数据挪进 .prev-* 而不是直接删' "$IMPORT_IN" '\.prev-\$\(date'

echo '== H. 秘密值不入仓、不进镜像 =='
check '.gitignore 忽略 .env' .gitignore '^\.env$'
check '.gitignore 忽略 .env.*（含 .env.production）' .gitignore '^\.env\.\*$'
check '.gitignore 放行模板 .env.example' .gitignore '^!\.env\.example$'
check '.gitignore 忽略证书目录 deploy/certs/' .gitignore '^deploy/certs/$'
check '.gitignore 忽略本地试运行的自签证书 deploy/local/certs/' .gitignore '^deploy/local/certs/$'
check '.gitignore 忽略 SQLite 数据库' .gitignore '^\*\.sqlite$'
if command -v git >/dev/null 2>&1; then
  tracked=$(git ls-files -- deploy/certs deploy/local/certs .env .env.production '*.sqlite' 2>/dev/null || true)
  if [ -z "$tracked" ]; then ok '证书、私钥、环境值文件、数据库均未被 git 跟踪'; else bad "以下文件被 git 跟踪：$(printf '%s\n' "$tracked" | tr '\n' ' ')"; fi
fi

echo '== I. 本地运行 =='
check '本地编排存在' "$LOCAL_APP" '^name: starforge-kernel-local$'
check '本地应用容器与生产同名（站点配置可原样使用）' "$LOCAL_APP" '^[[:space:]]+container_name: starforge-kernel$'
check '本地应用用同一个 Dockerfile 构建' "$LOCAL_APP" 'dockerfile: deploy/app\.Dockerfile'
check '本地编排不要求登录相关的构建参数' "$LOCAL_APP" 'CLERK' invert=1
check '本地 nginx 用与共享 nginx 相同的镜像' "$LOCAL_APP" 'image: nginx:1\.30\.6-alpine'
check '本地 nginx 挂载的就是生产站点配置' "$LOCAL_APP" '\.\./deploy/nginx/starforge-kernel\.conf:/etc/nginx/conf\.d/starforge-kernel\.conf:ro'
check '本地 nginx 只绑回环地址' "$LOCAL_APP" '"127\.0\.0\.1:\$\{LOCAL_HTTPS_PORT:-8453\}:443"'
check '本地默认不开后台任务与依赖浏览器的自动化（避免真的去调付费接口）' "$LOCAL_APP" '^[[:space:]]+KERNEL_JIMENG_AUTO_TAKEOVER: 0$'
check '本地 nginx 主体存在' deploy/local/nginx.conf 'include /etc/nginx/conf\.d/\*\.conf;'
check 'local.sh 的 up / import-data / smoke 子命令' "$LOCAL" 'import-data\)|smoke\)|up\)'
check 'local.sh 的证书文件名取自站点配置' "$LOCAL" 'conf_cert_name'
check '本地冒烟声明自签证书（只跳过证书链校验）' "$LOCAL" 'SELF_SIGNED_CERT=1'
# 本地的后台自动化开关由 local.sh 注入容器，不一定写在 .env 里：冒烟的期望值要跟着同一个值走
check '本地冒烟的后台自动化期望值与注入容器的是同一个' "$LOCAL" 'BACKGROUND_AUTOMATION="\$\{KERNEL_BACKGROUND_AUTOMATION_ENABLED:-0\}"'

echo '== J. 换行符（部署物恒 LF） =='
for f in deploy/*.sh deploy/*.yml deploy/*.Dockerfile deploy/*.example deploy/nginx/*.conf deploy/local/nginx.conf .dockerignore; do
  check_lf "$f 恒 LF" "$f"
done

echo '== K. 运维入口 =='
for c in 'status\)' 'logs\)' 'restart\)' 'smoke\)' 'dump\)' 'dump-all\)' 'restore-db|restore-all\)' 'codex-login\)' 'sh\)'; do
  check "运维入口子命令 $c" "$OPS" "^  $c"
done
check '未知子命令用法＋非零退出' "$OPS" 'exit 64'
check '数据库备份用应用自带的一致性快照脚本' "$OPS" 'scripts/backup-database\.mjs'
check '数据库备份直接取快照子目录，备份目录下就是 kernel.sqlite（不多一层时间戳目录）' "$OPS" '^docker cp "\$SERVICE:\$root/\$\(docker exec .*"\$HOME/\$name"$'
check '数据库备份在容器里的中转目录每次唯一（上次中断的残留不会让这次取到两个子目录）' "$OPS" '^root="/tmp/kernel-backup-\$\(date \+%Y%m%d-%H%M%S\)"$'
check '完整备份无论成败都把应用拉起来' "$OPS" "trap 'docker start"
check '完整备份不含历次导入、恢复留在卷内的旧数据目录' "$OPS" "--exclude='\./\.restore-\*'"
RESTORE='deploy/restore-in-container.sh'
check '恢复经辅助容器执行 deploy/restore-in-container.sh' "$OPS" '/deploy/restore-in-container\.sh'
check '恢复失败时现有数据保留并重启应用' "$OPS" '现有数据原样保留'
check '恢复脚本：先取到临时目录并校验数据库，通过了才替换' "$RESTORE" 'inspect-data\.mjs "\$WORK/new/kernel\.sqlite" "\$DATA"'
check '恢复脚本：校验不过时带走临时目录' "$RESTORE" "trap 'rm -rf \"\\\$WORK\"' EXIT"
check '恢复脚本：换上之后取消清除，旧数据留在 old/ 供人工确认' "$RESTORE" '^trap - EXIT$'
check '恢复脚本：只恢复数据库时媒体文件不动' "$RESTORE" 'for entry in "\$DATA"/kernel\.sqlite\*; do mv'

echo '== L. 发布前在镜像里跑测试 =='
VERIFY='deploy/verify-image.sh'
IN_IMAGE='deploy/image-tests-in-container.sh'
check '宿主机脚本：本机没有 docker 或 docker 没运行时明确报错，不静默通过' "$VERIFY" '本机没有 docker'
check '宿主机脚本：构建用的是服务器上同一份 Dockerfile' "$VERIFY" 'docker build .*-f deploy/app\.Dockerfile'
check '宿主机脚本：镜像构建失败即中止' "$VERIFY" '镜像构建失败'
check '宿主机脚本：容器内脚本经标准输入传入（测的是镜像自带的代码，不挂载本机源码）' "$VERIFY" '<deploy/image-tests-in-container\.sh'
check '宿主机脚本：测试数据目录指到容器内临时目录（不写镜像的数据目录）' "$VERIFY" 'KERNEL_DATA_DIR=/tmp/kernel-test-data'
check '宿主机脚本：镜像内测试有失败即非零退出' "$VERIFY" '^exit "\$code"$'
check '容器内脚本：遍历镜像里的全部测试文件（新增的测试自动纳入）' "$IN_IMAGE" 'src/\*\*/\*\.test\.ts web/\*\*/\*\.test\.ts scripts/\*\.test\.mjs tools/\*\*/\*\.test\.mjs'
check '容器内脚本：跳过清单每条都写明原因（单行写法）' "$IN_IMAGE" '^    [^ ].*\) echo "[^"]+" ;;$'
# 多行写法：模式行的下一行必须是带原因的 echo，不能只登记文件不写原因
if awk '/^skip_reason\(\) \{/ { in_list = 1; next } in_list && /^}/ { in_list = 0 } in_list && /^    [^ ].*\)$/ { if (getline != 1 || $0 !~ /^      echo "[^"]+" ;;$/) bad = 1 } END { exit bad + 0 }' "$IN_IMAGE"; then
  ok '容器内脚本：跳过清单每条都写明原因（多行写法）'
else
  bad '容器内脚本的跳过清单里有条目没写原因'
fi
check '容器内脚本：渲染与建表相关的测试不在跳过清单里（它们正是这道检查要守的）' "$IN_IMAGE" '^    (src/assembly|src/db|src/pipeline/(delivery-checkpoint-closure|identity-decisions))' invert=1
check '容器内脚本：测试进程跑完即退出' "$IN_IMAGE" '--test-force-exit'
check '容器内脚本：全局超时是 600 秒（Node 把整个测试文件也算一个测试，最慢的文件在 ARM64 上约 150 秒，给短了会误报超时）' "$IN_IMAGE" '--test-timeout=600000'
check '发布日志重定向到文件时不会被清空（打包输出不接 tee /dev/stderr）' "$REL" '[|] *tee /dev/stderr' invert=1
check '容器内脚本：有必须通过的测试失败时退出码为 1' "$IN_IMAGE" '^\[ "\$failed" -eq 0 \]$'

echo
if [ "$fail" -eq 0 ]; then
  echo '全部静态契约检查通过（未构建、未起容器、未连服务器）。'
else
  echo '存在未通过的静态契约检查。'
fi
exit "$fail"
