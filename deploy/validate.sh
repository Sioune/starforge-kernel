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

DOCKERFILE='deploy/app.Dockerfile'
WEB_COMPOSE='deploy/web.compose.yml'
WEB_DOCKERFILE='deploy/web.Dockerfile'
WEB_TEMPLATE='deploy/web/nginx.conf.template'
CONF='deploy/nginx/starforge-kernel.conf'
ENV_WEB='deploy/env.web.example'
WEB_VERIFY='deploy/verify-web-image.sh'
BUNDLE_SH='deploy/build-bundle.sh'
REL='deploy/release.sh'
OPS='deploy/server.sh'
SMOKE='deploy/smoke-remote.sh'

echo '== A. 内核镜像（只在本机构建、用来跑项目的测试；不上线） =='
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
# 构建自检是防止「测试环境又出问题」的第一道保险：镜像里的工具不满足代码要求时，构建直接失败，测试结果才可信
check 'Dockerfile FFmpeg 自检：实际用 -enc_time_base filter 编码一段（FFmpeg 7 起才支持，成片渲染在用）' "$DOCKERFILE" '-enc_time_base:v filter'
check 'Dockerfile FFmpeg 自检：代码点名用到的编码器逐项确认' "$DOCKERFILE" 'encoder=libx264 encoder=libx265 encoder=aac encoder=flac encoder=alac encoder=pcm_s16le encoder=libwebp'
check 'Dockerfile FFmpeg 自检：字幕烧录与文字滤镜逐项确认' "$DOCKERFILE" 'filter=ass filter=drawtext'
check 'Dockerfile FFmpeg 自检：缺任何一项就构建失败' "$DOCKERFILE" 'FFmpeg 缺少 \$item.*>&2; exit 1'
check 'Dockerfile apt 源可用构建参数替换，默认官方源（本地网络不通时换镜像）' "$DOCKERFILE" '^ARG DEBIAN_MIRROR=http://deb\.debian\.org$'
check 'Dockerfile 装 Python 依赖清单' "$DOCKERFILE" '-r requirements-face-grid.txt -r requirements-reference-upload.txt'
check 'Dockerfile 把 tools 带进镜像（src 运行时直接 import tools/jimeng/scripts）' "$DOCKERFILE" '^COPY --from=builder --chown=node:node /app/tools \./tools$'
check 'Dockerfile 把 web 源码带进镜像（镜像内测试要用：web 下的测试、服务端测试 import 的共享模块与样图）' "$DOCKERFILE" '^COPY --from=builder --chown=node:node /app/web \./web$'
check 'Dockerfile 数据目录归 node' "$DOCKERFILE" 'chown node:node /home/runner/starforge-data'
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

echo '== A2. 页面镜像与页面容器编排（线上唯一的容器） =='
check '页面镜像：按锁文件装依赖，安装时跳过安装脚本（内核的 postinstall 只为 Windows 服务，页面构建用不到）' "$WEB_DOCKERFILE" '^RUN npm ci --ignore-scripts$'
check '页面镜像：构建前端' "$WEB_DOCKERFILE" '^RUN npm run build:web$'
check '页面镜像：nginx 模板放进官方镜像的模板目录（入口脚本启动时渲染）' "$WEB_DOCKERFILE" '^COPY deploy/web/nginx\.conf\.template /etc/nginx/templates/default\.conf\.template$'
check '页面镜像：只带前端构建产物，不带内核与数据' "$WEB_DOCKERFILE" '^COPY --from=build /src/dist/web /usr/share/nginx/html$'
check '页面镜像：监听 8080' "$WEB_DOCKERFILE" '^EXPOSE 8080$'
check '页面编排显式项目名' "$WEB_COMPOSE" '^name: starforge-kernel-web$'
check '页面编排显式镜像名' "$WEB_COMPOSE" '^[[:space:]]+image: starforge-kernel-web:'
check '页面编排容器名 starforge-kernel-web（即站点配置里的上游名）' "$WEB_COMPOSE" '^[[:space:]]+container_name: starforge-kernel-web$'
check '页面编排用 deploy/web.Dockerfile 构建' "$WEB_COMPOSE" 'dockerfile: deploy/web\.Dockerfile'
check '页面编排：执行机地址必填（缺了不起容器）' "$WEB_COMPOSE" 'KERNEL_UPSTREAM_URL: \$\{KERNEL_UPSTREAM_URL:\?'
check '页面编排：令牌必填（缺了不起容器）' "$WEB_COMPOSE" 'KERNEL_UPSTREAM_TOKEN: \$\{KERNEL_UPSTREAM_TOKEN:\?'
check '页面编排仅接入 external webnet' "$WEB_COMPOSE" '^[[:space:]]+external: true$'
check '页面编排不映射宿主端口（对外只经共享 nginx）' "$WEB_COMPOSE" '^[[:space:]]+ports:' invert=1
check '页面编排重启策略 unless-stopped' "$WEB_COMPOSE" '^[[:space:]]+restart: unless-stopped$'
check '页面容器模板：/api 转发到执行机' "$WEB_TEMPLATE" '^    location /api/ \{$'
check '页面容器模板：/ref 转发到执行机（自建图床，匿名可读）' "$WEB_TEMPLATE" '^    location /ref/ \{$'
# 两条数量断言：转发到执行机的恰好是 /api 与 /ref；带令牌的恰好只有 /api（/ref 不能带，令牌不能漏给图床的访问方）
if [ -f "$WEB_TEMPLATE" ] && [ "$(grep -c 'proxy_pass ${KERNEL_UPSTREAM_URL};' "$WEB_TEMPLATE")" = 2 ]; then
  ok '页面容器模板：转发到执行机地址的恰好是 /api 与 /ref 两处'
else
  bad '页面容器模板里转发到执行机地址（proxy_pass ${KERNEL_UPSTREAM_URL}）的地方应当恰好是 /api 与 /ref 两处'
fi
if [ -f "$WEB_TEMPLATE" ] && [ "$(grep -c 'proxy_set_header Authorization' "$WEB_TEMPLATE")" = 1 ]; then
  ok '页面容器模板：注入访问令牌的只有 /api 一处'
else
  bad '页面容器模板里注入访问令牌（proxy_set_header Authorization）的地方应当只有 /api 一处'
fi
check '页面容器模板：请求体上限与外层站点配置一致（nginx 默认只允许 1MB，上传图片会 413）' "$WEB_TEMPLATE" 'client_max_body_size 300m;'
check '页面容器模板：隧道域名在运行时解析（proxy_pass 用变量，走 Docker 内置 DNS）' "$WEB_TEMPLATE" '^resolver 127\.0\.0\.11 '
check '页面容器模板：监听端口与站点配置里的上游端口一致' "$WEB_TEMPLATE" '^    listen 8080;$'

echo '== B. 构建上下文与打包清单一致 =='
check '.dockerignore 是白名单（先整体忽略）' .dockerignore '^\*$'
check '.dockerignore 不放行 node_modules（本机是 Windows 二进制，不能进 Linux 镜像）' .dockerignore '^!node_modules' invert=1
check '.dockerignore 不放行 .env*（密钥不进镜像）' .dockerignore '^!\.env' invert=1
check '.dockerignore 不放行证书目录（私钥不进镜像）' .dockerignore '^!deploy/certs' invert=1
# 打包白名单里的构建输入，.dockerignore 必须逐项放行——本机的页面镜像检查与服务器构建才用同一份内容；
# 反过来 .dockerignore 放行的路径也必须在打包清单里，否则服务器上会缺文件
include_block=$(sed -n '/^INCLUDE=(/,/^)/p' "$BUNDLE_SH")
n_total=0; n_ok=0
for p in $(printf '%s\n' "$include_block" | grep -oE '^  [a-zA-Z0-9._-]+$' | tr -d ' ' | grep -vx deploy); do
  n_total=$((n_total + 1))
  if grep -qx -- "!$p" .dockerignore; then n_ok=$((n_ok + 1)); else bad ".dockerignore 未放行打包清单里的构建输入 $p"; fi
done
if [ "$n_total" -eq 0 ]; then bad '读不出 build-bundle.sh 的 INCLUDE 清单'; fi
if [ "$n_ok" -gt 0 ] && [ "$n_ok" -eq "$n_total" ]; then ok "打包清单里的 $n_total 项构建输入 .dockerignore 全部放行"; fi
for p in $(grep -oE '^![a-zA-Z0-9._/-]+' .dockerignore | tr -d '!'); do
  top=${p%%/*}
  if printf '%s\n' "$include_block" | grep -qx -- "  $top"; then ok ".dockerignore 放行的 $p 在打包清单里"; else bad ".dockerignore 放行的 $p 不在打包清单里（服务器上会缺这个文件）"; fi
done
# 页面镜像要拷贝 nginx 模板：.dockerignore 是白名单，没放行时页面镜像构建直接失败（出过一次）
check '.dockerignore 放行页面镜像要拷贝的 nginx 模板（deploy/web/nginx.conf.template）' .dockerignore '^!deploy/web/nginx\.conf\.template$'
# src 运行时直接 import tools/jimeng/scripts 下的模块：tools 不进包，前端构建与服务端都会缺模块
if grep -rqE "tools/jimeng/scripts/[A-Za-z0-9.-]+\.mjs['\"]" src --include='*.ts' --exclude='*.test.ts' --exclude-dir=fixtures; then
  if printf '%s\n' "$include_block" | grep -qx -- '  tools'; then
    ok 'src 运行时引用 tools/jimeng/scripts，tools 在打包清单里'
  else
    bad 'src 运行时 import 了 tools/jimeng/scripts 下的模块，但 tools 不在打包清单里（前端构建与服务端都会缺模块）'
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
check '上游用变量形式 proxy_pass（容器重建后重新解析）' "$CONF" 'proxy_pass http://\$upstream_app:8080;'
check '上游名等于页面容器名' "$CONF" 'set \$upstream_app starforge-kernel-web;'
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
# 内核的令牌校验：除健康检查外都要求令牌；页面容器靠它保护执行机，冒烟按这个行为断言
check '内核的令牌校验只在配置了 KERNEL_PUBLIC_TOKEN 时启用' src/security/public-access.ts 'KERNEL_PUBLIC_TOKEN'
check '内核的令牌校验：健康检查匿名、其余接口都校验' src/api.ts 'protectedApiPath\(c\.req\.path, c\.req\.method\)'

echo '== E. 页面容器的环境值模板 =='
check '模板：有执行机地址一项，留空' "$ENV_WEB" '^KERNEL_UPSTREAM_URL=$'
check '模板：有令牌一项，留空（真实值不进 Git）' "$ENV_WEB" '^KERNEL_UPSTREAM_TOKEN=$'
check '模板不含任何真实密钥' "$ENV_WEB" '=(sk|pk)_(test|live)_[A-Za-z0-9._+/=-]{16,}' invert=1

echo '== F. 全部脚本语法 =='
for f in deploy/*.sh; do check_sh "$f 语法（bash -n）" "$f"; done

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
check '环境值文件是 .env.web' "$REL" '^ENV_FILE=\.env\.web$'
check '要发布的编排是页面容器 deploy/web.compose.yml' "$REL" '^COMPOSE_FILE=deploy/web\.compose\.yml$'
check '前置检查含共享 nginx 健康' "$REL" 'semgravio-nginx'
check '前置检查含 webnet' "$REL" 'docker network inspect webnet'
check '环境值文件会上传（本机有才上传）' "$REL" 'scp -q -i "\$SSH_KEY" "\$ENV_FILE"'
# 隧道地址只在该服务器上保持最新（执行机的守护脚本一直在更新它）：本机这份过期时照传上去，前置检查会失败，
# 服务器上还会留下一个失效的地址
check '.env.web：令牌以本机的为准，隧道地址以服务器上现有的为准' "$REL" '^  # 隧道地址以服务器上现有的为准，令牌以本机这份为准'
check '.env.web：本机的执行机地址过期时，先按服务器上的改好再上传' "$REL" '已按服务器上现在的地址改好'
check '.env.web：只有令牌相同（还是同一台执行机）且地址不同时才沿用服务器上的地址；换了执行机时本机这份整个作数' "$REL" '\[ "\$server_token" = "\$web_token" \] && \[ "\$server_upstream" != "\$web_upstream" \]'
check '.env.web：服务器上的地址格式不对就中止，不去改服务器上的文件' "$REL" '服务器上的 \$ENV_FILE 里执行机地址的格式不对'
check '.env.web 在服务器上只给属主读写' "$REL" 'chmod 600 "\$APP_PATH/\.env\.web"'
check '前置检查含执行机地址与令牌的格式（值会原样进页面容器的 nginx 配置）' "$REL" 'KERNEL_UPSTREAM_URL 要填执行机内核的根地址'
check '前置检查含执行机内核在线（从服务器访问执行机的 /api/health）' "$REL" '执行机内核在线：\$upstream'
check '前置检查含执行机内核要求令牌（隧道地址本身是公网入口）' "$REL" '执行机内核要求令牌'
check '前置检查含令牌与执行机一致' "$REL" '令牌与执行机一致'
check '前置检查含证书文件在场（文件名取自站点配置）' "$REL" 'CERT_NAMES'
check '前置检查含门禁脚本在场' "$REL" 'install-nginx-conf\.sh'
check '解包不覆盖现网 env 与证书（git archive 产物＋解包后现网输入复核）' "$REL" '解包后 .* 丢失'
check '构建前另存上一版镜像（构建后旧镜像没有标签，会被镜像清理带走）' "$REL" 'docker tag "\$UNIT:latest" "\$UNIT:previous"'
check '服务器构建带 --env-file' "$REL" 'docker compose --env-file "\$ENV_FILE" -f "\$COMPOSE_FILE" up -d --build'
check '切流量之前做页面容器自检（页面可访问，且经隧道取到执行机的 /api/health）' "$REL" '页面容器自检（切流量之前'
check '页面容器自检查的是执行机的健康检查正文' "$REL" 'wget -q -O - -T 20 http://127\.0\.0\.1:8080/api/health'
check 'conf 与证书只经门禁安装' "$REL" 'install-nginx-conf\.sh" "\$SERVICE"'
check '发布含上传步骤（scp）' "$REL" 'scp -q -i'
check 'SKIP_BUILD=1 复用现有包开关' "$REL" 'SKIP_BUILD'
check '发布前在内核镜像里跑测试（部署层面的检查发现不了工具链与代码不匹配）' "$REL" 'deploy/verify-image\.sh'
check '跳过镜像内测试必须显式写 SKIP_IMAGE_TESTS=1' "$REL" 'SKIP_IMAGE_TESTS:-0'
check '发布前检查页面镜像（deploy/verify-web-image.sh）' "$REL" 'deploy/verify-web-image\.sh'
check '发布冒烟走共用脚本 deploy/smoke-remote.sh' "$REL" 'bash deploy/smoke-remote\.sh'
# 门禁 reload 的瞬间旧 nginx 进程还在应答；就绪探测若带 -k，别的站点会替本站回 200，冒烟就会打到旧配置
check '就绪探测不带 -k（必须由本站证书应答，别的站点冒充不了）' "$REL" "until \[ \"\\\$\(curl -s -o /dev/null -w '%\{http_code\}' --resolve"
# 切过来之前跑的全量内核容器要停掉，但必须在门禁安装与就绪等待之后：前面任何一步失败时现网还是原样
if [ -f "$REL" ] \
   && [ -n "$(grep -n 'docker stop starforge-kernel' "$REL" | head -1)" ] \
   && [ "$(grep -n 'docker stop starforge-kernel' "$REL" | head -1 | cut -d: -f1)" -gt "$(grep -n 'install-nginx-conf.sh" "\$SERVICE"' "$REL" | head -1 | cut -d: -f1)" ] \
   && [ "$(grep -n 'docker stop starforge-kernel' "$REL" | head -1 | cut -d: -f1)" -gt "$(grep -n '^until \[ "\$(curl -s -o /dev/null' "$REL" | head -1 | cut -d: -f1)" ]; then
  ok '停掉旧的全量内核容器（如果还在运行）发生在门禁安装与就绪等待之后'
else
  bad 'deploy/release.sh 里停掉旧的全量内核容器（docker stop starforge-kernel）必须排在门禁安装与就绪等待之后'
fi
check '运维冒烟与发布冒烟共用同一脚本（运维入口侧）' "$OPS" 'smoke-remote\.sh'
check '运维冒烟的域名同样取自站点配置' "$OPS" 'server_name.*"\$CONF"'
check '冒烟走真实 SNI（--resolve，不依赖隐式 443 兜底）' "$SMOKE" 'resolve'
check '冒烟断言 HTTP→HTTPS 301' "$SMOKE" '"301"'
check '冒烟默认用系统信任库校验证书链（只有声明自签证书才加 -k）' "$SMOKE" '^\[ "\$\{SELF_SIGNED_CERT:-0\}" = "1" \] && INSECURE="-k"$'
check '冒烟断言 /api/health 200 且 ok（健康检查不需要凭据）' "$SMOKE" "\"\\\$health_code\" = \"200\" \\] && grep -qF '\"ok\":true'"
check '冒烟断言页面容器带令牌转发（/api/dramas）' "$SMOKE" 'https_code "/api/dramas"'
check '冒烟断言页面配置 config.json 同源（apiBase 为空）' "$SMOKE" '"apiBase":\[\[:space:\]\]\*""'
check '冒烟断言执行机对隧道地址要求令牌（不带令牌 401，带令牌 200）' "$SMOKE" '执行机对隧道地址要求令牌'
check '冒烟断言公开图床路由 /ref/*' "$SMOKE" '/ref/'
check '冒烟断言前端入口脚本取得到' "$SMOKE" '/assets/index-'
check '冒烟的域名由调用方传入（脚本内不重复写）' "$SMOKE" 'siounexzhao\.com|semgravio\.com' invert=1
# 变量名后面直接跟下划线加字母时，bash 会把整个串当成另一个变量名（$SERVICE_data ≠ ${SERVICE}_data）；
# 这类错误只在服务器上执行到那一行才暴露
for f in deploy/*.sh; do
  [ "$f" = deploy/validate.sh ] && continue    # 本文件自己的注释里就有这个反例
  check "$f 没有把变量名与后缀直接拼在一起" "$f" '\$[A-Z]+_(data|codex|db|name|path|file)[[:space:]":]' invert=1
done

echo '== H. 秘密值不入仓、不进镜像 =='
check '.gitignore 忽略 .env' .gitignore '^\.env$'
check '.gitignore 忽略 .env.*（含 .env.web）' .gitignore '^\.env\.\*$'
check '.gitignore 放行模板 .env.example' .gitignore '^!\.env\.example$'
check '.gitignore 忽略证书目录 deploy/certs/' .gitignore '^deploy/certs/$'
check '.gitignore 忽略 SQLite 数据库' .gitignore '^\*\.sqlite$'
if command -v git >/dev/null 2>&1; then
  tracked=$(git ls-files -- deploy/certs .env .env.production .env.web '*.sqlite' 2>/dev/null || true)
  if [ -z "$tracked" ]; then ok '证书、私钥、环境值文件、数据库均未被 git 跟踪'; else bad "以下文件被 git 跟踪：$(printf '%s\n' "$tracked" | tr '\n' ' ')"; fi
  # .env.web 里是执行机内核的访问令牌：确认它确实被忽略，而不只是「现在碰巧没被跟踪」
  if git check-ignore -q .env.web 2>/dev/null; then ok '.gitignore 忽略 .env.web（执行机地址与令牌）'; else bad '.gitignore 没有忽略 .env.web（执行机令牌会进 Git）'; fi
fi

echo '== I. 换行符（部署物恒 LF） =='
for f in deploy/*.sh deploy/*.mjs deploy/*.yml deploy/*.Dockerfile deploy/*.example deploy/nginx/*.conf deploy/web/nginx.conf.template .dockerignore; do
  check_lf "$f 恒 LF" "$f"
done

echo '== J. 运维入口 =='
for c in 'status\)' 'logs\)' 'restart\)' 'smoke\)' 'upstream\)' 'sh\)'; do
  check "运维入口子命令 $c" "$OPS" "^  $c"
done
check '未知子命令用法＋非零退出' "$OPS" 'exit 64'
check '运维入口作用的容器是页面容器 starforge-kernel-web' "$OPS" '^SERVICE=starforge-kernel-web$'
check '证书有效期从本机的证书正本读' "$OPS" 'openssl x509 -in "\$f" -noout -enddate'
check '换隧道地址：地址格式在本地先卡住（它会原样渲染进页面容器的 nginx 配置）' "$OPS" 'upstream <执行机内核的根地址>'
check '换隧道地址：新地址先验后改（执行机在线、要求令牌、令牌对得上）' "$OPS" '先验新地址'
check '换隧道地址后重建页面容器，不重建镜像' "$OPS" 'docker compose --env-file \.env\.web -f deploy/web\.compose\.yml up -d$'
check '换隧道地址后冒烟' "$OPS" '^    run_smoke$'

echo '== K. 发布前在内核镜像里跑测试 =='
VERIFY='deploy/verify-image.sh'
IN_IMAGE='deploy/image-tests-in-container.sh'
check '宿主机脚本：本机没有 docker 或 docker 没运行时明确报错，不静默通过' "$VERIFY" '本机没有 docker'
check '宿主机脚本：构建用的是 deploy/app.Dockerfile' "$VERIFY" 'docker build .*-f deploy/app\.Dockerfile'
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
check '容器内脚本：全局超时是 600 秒（Node 把整个测试文件也算一个测试，最慢的文件在慢机器上要一分多钟，给短了会误报超时）' "$IN_IMAGE" '--test-timeout=600000'
check '发布日志重定向到文件时不会被清空（打包输出不接 tee /dev/stderr）' "$REL" '[|] *tee /dev/stderr' invert=1
check '容器内脚本：有必须通过的测试失败时退出码为 1' "$IN_IMAGE" '^\[ "\$failed" -eq 0 \]$'

echo '== L. 发布前检查页面镜像（要上线的就是这个镜像） =='
check '页面镜像检查：本机没有 docker 或 docker 没运行时明确报错，不静默通过' "$WEB_VERIFY" '本机没有 docker'
check '页面镜像检查：构建用的是服务器上同一份 Dockerfile' "$WEB_VERIFY" 'docker build .*-f deploy/web\.Dockerfile'
check '页面镜像检查：镜像构建失败即中止' "$WEB_VERIFY" '页面镜像构建失败'
check '页面镜像检查：配置用 .env.web 的实际值渲染后过 nginx -t' "$WEB_VERIFY" '"\$IMAGE_TAG" nginx -t'
check '页面镜像检查：渲染或语法检查不过即中止' "$WEB_VERIFY" 'nginx 配置渲染或语法检查没过'
check '页面镜像检查：页面容器起得来、首页取得到' "$WEB_VERIFY" 'id="root"'
check '页面镜像检查：config.json 同源' "$WEB_VERIFY" '"apiBase":\[\[:space:\]\]\*""'
check '页面镜像检查：测试容器用完即删' "$WEB_VERIFY" 'cleanup\(\) \{ docker rm -f'
check '页面镜像检查：有断言不过即非零退出' "$WEB_VERIFY" '^exit "\$fail"$'

echo '== M. 执行机守护脚本（deploy/execution-machine.mjs，在执行机上运行） =='
MACHINE='deploy/execution-machine.mjs'
if command -v node >/dev/null 2>&1; then
  if node --check "$MACHINE" >/dev/null 2>&1; then ok '执行机守护脚本语法（node --check）'; else bad 'deploy/execution-machine.mjs 语法错误（node --check）'; fi
else
  bad '本机没有 node，检查不了 deploy/execution-machine.mjs 的语法'
fi
# 登录启动项拉起的是守护脚本；内核由仓库自带的保活进程（scripts/service-supervisor.mjs，有自己的生命周期测试）管，
# 守护脚本只管隧道和同步。两条界限守住，就不会出现两个内核，也不会打断在途的付费任务
check '保活进程经仓库自带的入口拉起（scripts/start-production-supervisor.vbs，已在运行时它自己退出）' "$MACHINE" 'join\(ROOT, "scripts", "start-production-supervisor\.vbs"\)'
check '守护脚本自己不启动内核（内核只由保活进程启动）' "$MACHINE" 'start-production\.mjs' invert=1
check '守护脚本不按进程树结束进程（会连带结束浏览器登录态和在途任务）' "$MACHINE" '"/T"' invert=1
check 'stop 走保活进程的维护停止（记住停止状态，登录后不再自动启动）' "$MACHINE" 'service\("stop"\)'
check '隧道地址经 deploy/server.sh upstream 同步（新地址先在服务器上验证，通过了才切换）' "$MACHINE" '\["deploy/server\.sh", "upstream", url\]'
check '只认临时隧道的地址（换成固定地址的隧道后不需要同步）' "$MACHINE" 'trycloudflare\\\.com'
check '同步前先确认本机内核能响应（登录时内核和隧道差不多同时启动）' "$MACHINE" 'await healthy\(`\$\{API\}/api/health`\)'
check '隧道启动后很快退出时逐次拉长重试间隔（创建临时隧道太频繁会被 Cloudflare 限流）' "$MACHINE" 'Math\.min\(TICK_MS \* 2 \*\* quickExits, 15 \* 60_000\)'
check '从外部访问不到时先区分「本机断了外网」和「隧道坏了」（断网时重建隧道没有用，还多耗一次创建额度）' "$MACHINE" '\|\| !\(await online\(\)\)'

echo
if [ "$fail" -eq 0 ]; then
  echo '全部静态契约检查通过（未构建、未起容器、未连服务器）。'
else
  echo '存在未通过的静态契约检查。'
fi
exit "$fail"
