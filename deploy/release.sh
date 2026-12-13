#!/usr/bin/env bash
# 一键发布星火内核的页面容器到 semgravio-eu-1：
#   同步服务器输入 → 远端前置检查 → 本地验证（内核镜像里跑测试、检查页面镜像）→ 打包（记录 HEAD revision）→ 上传
#   → 服务器解包（不覆盖现网 env 与证书）→ 页面镜像构建启动 → 页面容器自检 → 共享 nginx 配置/证书经门禁安装
#   → 就绪等待 → HTTPS 冒烟。
# 仓库根执行：deploy/release.sh（PowerShell 里：bash deploy/release.sh）
# 线上只有一种容器：页面容器（deploy/web.compose.yml，容器 starforge-kernel-web）。服务器只托管前端页面，
# /api、/ref 转发给执行机（你电脑上）的内核；执行机的地址与令牌写在仓库根 .env.web（模板 deploy/env.web.example）。
# 生成、渲染、即梦提交都在执行机上，服务器上不跑内核。
# 应用是 infra 的普通接入方（与 aiplatform / SiounexPP 相同）：发布前检查共享基础设施（semgravio-nginx 健康、
# webnet 在），自己的 conf 经门禁（infra 的 install-nginx-conf.sh：撞车即拒、nginx -t 通过才 reload、失败自动回滚）安装。
# 本项目不用共享 PostgreSQL，发布脚本不检查它，也不碰共享库里任何数据。
# 任一阶段失败即非零退出；本脚本会改动服务器状态，只在显式执行时生效。
#
# 可覆盖变量（默认＝法兰克福现网，沿用 aiplatform / SiounexPP 的连接参数）：
#   SERVER_HOST=3.70.172.160   SERVER_USER=ubuntu   SSH_KEY=$HOME/ssh/semgravio-eu-1.pem
#   REMOTE_DIR=starforge-kernel（相对服务器 $HOME；绝对路径以 / 开头也可）
#   INFRA_DIR=semgravio-infra（相对服务器 $HOME；共享 infra 单元目录，门禁脚本所在）
#   DEBIAN_MIRROR=http://deb.debian.org   本机构建测试镜像用的 apt 源（国内网络到官方源不稳时换镜像）
# 常用开关：SKIP_BUILD=1 复用 dist/ 里最新的包只发布（续证书/应急重发同款包）；ALLOW_DIRTY=1 带脏打包；
#   SKIP_IMAGE_TESTS=1 跳过发布前的镜像内测试（本机没有 Docker 时才用；用了就没有测试验证，发布记录里要写明）。
# 服务器侧日常运维（看状态/日志/重启/冒烟/换隧道地址）用 deploy/server.sh。
#
# 服务器一次性输入（都不入 Git、不进部署包）——本机有就自动上传，本机没有就沿用服务器上现有的：
#   .env.web          执行机地址与令牌（模板 deploy/env.web.example）。令牌以本机这份为准；隧道地址以服务器上现有的为准：
#                     执行机的隧道地址一变，那边的守护脚本就更新服务器上的这份，本机的多半是旧的，
#                     所以发布时会先把服务器上的地址抄回本机这份，再上传
#   deploy/certs/     证书与私钥，沿用证书商原文件名；用其中哪两个文件以 deploy/nginx/starforge-kernel.conf 为准
# 续证书＝用同名新文件覆盖本机 deploy/certs/ 下的旧文件，重跑本脚本。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
SSH_KNOWN_HOSTS="${SSH_KNOWN_HOSTS:-C:/Starforge/shared/ssh/known_hosts}"
# Git Bash 的 $HOME 含非 ASCII 时，其 OpenSSH 无法创建 ~/.ssh；优先用 ASCII 路径的密钥与 known_hosts
if [ ! -f "$SSH_KEY" ] && [ -f "C:/Starforge/shared/ssh/semgravio-eu-1.pem" ]; then SSH_KEY="C:/Starforge/shared/ssh/semgravio-eu-1.pem"; fi
mkdir -p "$(dirname "$SSH_KNOWN_HOSTS")" 2>/dev/null || true
REMOTE_DIR="${REMOTE_DIR:-starforge-kernel}"
INFRA_DIR="${INFRA_DIR:-semgravio-infra}"
# SERVICE 是共享 nginx 里的站点名（门禁按它写 conf.d/<服务名>.conf 与 certs/<服务名>/）；
# UNIT 是页面容器（＝镜像名）
SERVICE=starforge-kernel
UNIT=starforge-kernel-web
COMPOSE_FILE=deploy/web.compose.yml
ENV_FILE=.env.web
CONF=deploy/nginx/starforge-kernel.conf
REMOTE="${SERVER_USER}@${SERVER_HOST}"
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o UserKnownHostsFile="$SSH_KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$REMOTE")

echo "== 0/8 本地前置：密钥与站点配置 =="
[ -f "$SSH_KEY" ] || { echo "错误：找不到密钥 $SSH_KEY（可用 SSH_KEY=... 覆盖）"; exit 1; }
# 域名与证书文件名都以站点配置为准：换域名、换证书文件名只改那一个文件
DOMAIN=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
CERT_NAMES=$(grep -oE "/etc/nginx/certs/$SERVICE/[^;[:space:]]+" "$CONF" | sed 's#.*/##' | sort -u | tr '\n' ' ')
[ -n "$DOMAIN" ] && [ -n "$CERT_NAMES" ] || { echo "错误：从 $CONF 读不出 server_name 或证书路径"; exit 1; }
# .env.web 的两个值会原样渲染进页面容器的 nginx 配置：格式不对的在上传之前就拦下。
# 服务器上的那份在远端前置检查里按同样的规则再验一遍（那里还会验执行机在线、令牌对得上）
if [ -f "$ENV_FILE" ]; then
  # 顺手去掉行尾的 \r：这个文件多半是在 Windows 上编辑的，存成 CRLF 也不该因此判为格式不对
  env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true; }
  web_upstream=$(env_value KERNEL_UPSTREAM_URL)
  web_token=$(env_value KERNEL_UPSTREAM_TOKEN)
  printf '%s' "$web_upstream" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$' \
    || { echo "错误：$ENV_FILE 的 KERNEL_UPSTREAM_URL 要填执行机内核的根地址（https://主机名，不带路径和结尾斜杠），现在是：${web_upstream:-空}"; exit 1; }
  printf '%s' "$web_token" | grep -Eq '^[A-Za-z0-9._~+/=-]{16,}$' \
    || { echo "错误：$ENV_FILE 的 KERNEL_UPSTREAM_TOKEN 缺失、太短（至少 16 位）或含不能用的字符（只用字母、数字和 . _ ~ + / = -）；它是执行机上的 KERNEL_PUBLIC_TOKEN"; exit 1; }
  echo "   ✓ $ENV_FILE 格式正确（执行机 $web_upstream；令牌不回显）"
else
  echo "   本机没有 $ENV_FILE，沿用服务器上现有的（第一次发布前要先在本机建好：cp deploy/env.web.example .env.web）"
fi

echo "== 1/8 SSH 连通 =="
"${SSH[@]}" -o ConnectTimeout=15 true

echo "== 2/8 同步服务器一次性输入（本机有才上传；没有则沿用服务器上现有的） =="
"${SSH[@]}" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
mkdir -p "$APP_PATH/deploy/certs"
REMOTE
if [ -f "$ENV_FILE" ]; then
  # 隧道地址以服务器上现有的为准，令牌以本机这份为准。临时隧道的地址一变，执行机上的守护脚本就把服务器上的
  # .env.web 改成新地址（deploy/server.sh upstream），本机这份多半还是旧的：照传上去会把服务器上的改成失效的地址，
  # 接着远端前置检查失败，服务器上就留下一个坏的 .env.web。所以还是同一台执行机（令牌相同）时，先把服务器上的
  # 地址抄回本机这份再上传；换了执行机（令牌跟着变）时本机这份整个作数，原样上传，由远端前置检查去验
  server_values=$("${SSH[@]}" "REMOTE_DIR=$REMOTE_DIR ENV_FILE=$ENV_FILE bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
# 只取这两个值，不回显别的行
env_value() { grep -E "^$1=" "$APP_PATH/$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true; }
echo "$(env_value KERNEL_UPSTREAM_URL) $(env_value KERNEL_UPSTREAM_TOKEN)"
REMOTE
  ) || { echo "错误：读不到服务器上的 $ENV_FILE"; exit 1; }
  read -r server_upstream server_token <<< "$server_values"
  if [ -n "$server_upstream" ] && [ "$server_token" = "$web_token" ] && [ "$server_upstream" != "$web_upstream" ]; then
    printf '%s' "$server_upstream" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$' \
      || { echo "错误：服务器上的 $ENV_FILE 里执行机地址的格式不对：$server_upstream；核对后用 deploy/server.sh upstream <地址> 改正再发布"; exit 1; }
    awk -v url="$server_upstream" '
      /^KERNEL_UPSTREAM_URL=/ { if (!done) { print "KERNEL_UPSTREAM_URL=" url; done = 1 }; next }
      { print }
      END { if (!done) print "KERNEL_UPSTREAM_URL=" url }' "$ENV_FILE" > "$ENV_FILE.new" && mv "$ENV_FILE.new" "$ENV_FILE"
    echo "   ℹ 本机 $ENV_FILE 里的执行机地址是旧的，已按服务器上现在的地址改好：$web_upstream → $server_upstream"
    web_upstream=$server_upstream
  fi
  scp -q -i "$SSH_KEY" "$ENV_FILE" "$REMOTE:$REMOTE_DIR/$ENV_FILE"
  echo "   ✓ 已上传 $ENV_FILE（执行机 $web_upstream；令牌不回显）"
else
  echo "   本机没有 $ENV_FILE，沿用服务器上现有的"
fi
if ls deploy/certs/* >/dev/null 2>&1; then
  scp -q -i "$SSH_KEY" deploy/certs/* "$REMOTE:$REMOTE_DIR/deploy/certs/"
  echo "   ✓ 已上传 deploy/certs/：$(ls deploy/certs | tr '\n' ' ')"
else
  echo "   本机 deploy/certs/ 为空，沿用服务器上现有的"
fi
"${SSH[@]}" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
# 环境值文件是秘密值（执行机内核的访问令牌在里面）：只给属主读写
if [ -f "$APP_PATH/.env.web" ]; then chmod 600 "$APP_PATH/.env.web"; fi
if ls "$APP_PATH"/deploy/certs/* >/dev/null 2>&1; then
  chmod 644 "$APP_PATH"/deploy/certs/*
  find "$APP_PATH/deploy/certs" -name '*.key' -exec chmod 600 {} +
fi
REMOTE

echo "== 3/8 远端前置检查（上传与构建之前；缺项即中止，不改任何服务器状态） =="
"${SSH[@]}" \
  "REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR SERVICE=$SERVICE DOMAIN=$DOMAIN CERT_NAMES='$CERT_NAMES' bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi

bad=0
# 共享 nginx 健康（唯一对外入口）
st=$(docker inspect -f '{{.State.Health.Status}}' semgravio-nginx 2>/dev/null || echo missing)
if [ "$st" != "healthy" ]; then
  echo "   ✗ 共享 nginx semgravio-nginx：$st"
  bad=1
else
  echo "   ✓ semgravio-nginx healthy"
fi
# webnet（页面容器与共享 nginx 的共联网络）
if ! docker network inspect webnet >/dev/null 2>&1; then
  echo "   ✗ 网络 webnet 缺失"
  bad=1
else
  echo "   ✓ webnet 存在"
fi

# 执行机内核的地址与令牌。只报检查结果，不回显令牌
ENV_FILE="$APP_PATH/.env.web"
# 从服务器上的环境值文件里取一个值（去掉两侧引号与行尾的 \r）
env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true; }
if [ ! -f "$ENV_FILE" ]; then
  echo "   ✗ 缺 $ENV_FILE（模板 deploy/env.web.example；本机仓库根放一份 .env.web 会自动上传）"
  bad=1
else
  upstream=$(env_value KERNEL_UPSTREAM_URL)
  token=$(env_value KERNEL_UPSTREAM_TOKEN)
  if ! printf '%s' "$upstream" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$'; then
    echo "   ✗ KERNEL_UPSTREAM_URL 要填执行机内核的根地址（https://主机名，不带路径和结尾斜杠），现在是：${upstream:-空}"
    bad=1
  elif ! printf '%s' "$token" | grep -Eq '^[A-Za-z0-9._~+/=-]{16,}$'; then
    echo "   ✗ KERNEL_UPSTREAM_TOKEN 缺失、太短（至少 16 位）或含不能用的字符；它是执行机上的 KERNEL_PUBLIC_TOKEN"
    bad=1
  else
    # 执行机在线：服务器（页面容器所在）能经隧道取到健康检查
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$upstream/api/health" || true)
    if [ "$code" = "200" ]; then
      echo "   ✓ 执行机内核在线：$upstream"
    else
      echo "   ✗ 从服务器访问不到执行机内核：$upstream/api/health 返回 ${code:-000}（执行机的内核在运行吗？隧道在吗？临时隧道的地址每次重启都会变）"
      bad=1
    fi
    # 执行机开着令牌校验。隧道地址本身就是一个公网入口：内核不校验令牌，等于把执行机直接公开
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$upstream/api/dramas" || true)
    if [ "${code:-000}" = "401" ]; then
      echo "   ✓ 执行机内核要求令牌（不带令牌访问接口被拒：401）"
    else
      echo "   ✗ 执行机内核没有要求令牌：不带令牌访问 $upstream/api/dramas 返回 ${code:-000}（期望 401）。在执行机的环境值里设置 KERNEL_PUBLIC_TOKEN 并重启内核，否则隧道地址就是一个不需要凭据的公网入口"
      bad=1
    fi
    # 令牌与执行机的一致
    # 登录启用后 /api/dramas 需要用户会话，带传输令牌也会 401；令牌一致性用登录白的 /api/auth/status 验证
    code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$upstream/api/auth/status" || true)
    if [ "$code" = "200" ]; then
      echo "   ✓ 令牌与执行机一致"
    else
      echo "   ✗ 执行机不接受 .env.web 里的 KERNEL_UPSTREAM_TOKEN（带令牌访问返回 ${code:-000}，期望 200）：与执行机上的 KERNEL_PUBLIC_TOKEN 不一致"
      bad=1
    fi
  fi
fi

# 证书与私钥（文件名以站点配置为准）
for f in $CERT_NAMES; do
  if [ -f "$APP_PATH/deploy/certs/$f" ]; then
    echo "   ✓ certs/$f"
  else
    echo "   ✗ 缺证书文件 $APP_PATH/deploy/certs/$f（本机 deploy/certs/ 放好后会自动上传）"
    bad=1
  fi
done

# 门禁脚本在场
if [ -x "$INFRA_PATH/install-nginx-conf.sh" ]; then
  echo "   ✓ 门禁 $INFRA_PATH/install-nginx-conf.sh"
else
  echo "   ✗ 缺门禁脚本 $INFRA_PATH/install-nginx-conf.sh（infra 未起栈或路径不对）"
  bad=1
fi
[ "$bad" = 0 ] || { echo "远端前置检查未过：按上面 ✗ 补齐后重跑"; exit 1; }
REMOTE

# 打包之前先验证代码与要上线的镜像。
# ① 内核代码：服务器上不跑内核，但执行机运行的应当是同一版代码。开发机没有 FFmpeg 这些工具，项目的测试跑不全，
#    所以用 deploy/app.Dockerfile 在本机构建一个带完整工具链的内核镜像（这个镜像只用来测试，不上线），在里面跑项目测试。
#    镜像里的 FFmpeg、字体、Python 依赖与代码的要求不匹配时，启动和健康检查都正常，只有真正渲染成片才失败，
#    靠启动检查发现不了，所以放在发布流程里而不是靠人记得去跑。
# ② 页面镜像：这次要上线的就是它。构建失败、.dockerignore 没放行它要拷贝的文件、地址或令牌让 nginx 配置出错，
#    都要在上传之前发现（服务器上构建失败不影响现网，但那时已经走到发布后半段）。
if [ "${SKIP_IMAGE_TESTS:-0}" = "1" ]; then
  echo "== 4/8 本地：镜像内测试已跳过（SKIP_IMAGE_TESTS=1）——本次发布没有经过测试验证 =="
else
  echo "== 4/8 本地：在内核镜像里跑项目测试（deploy/verify-image.sh） =="
  DEBIAN_MIRROR="${DEBIAN_MIRROR:-http://deb.debian.org}" bash deploy/verify-image.sh
fi
echo "-- 页面镜像：本机构建，并用 $ENV_FILE 的实际值渲染 nginx 配置（deploy/verify-web-image.sh）"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  bash deploy/verify-web-image.sh
else
  echo "   ⚠ 本机没有 docker（或没在运行）：页面镜像的本地检查没有做，其余步骤照常（服务器上构建失败不影响现网）"
fi

echo "== 5/8 打包（已提交源码，记录 HEAD revision） =="
if [ "${SKIP_BUILD:-0}" = "1" ]; then
  BUNDLE=$(ls -t dist/starforge-kernel-deploy-*.tar.gz 2>/dev/null | head -1 || true)
  [ -n "$BUNDLE" ] || { echo "错误：dist/ 没有现成包；去掉 SKIP_BUILD 全新打包，或先跑 deploy/build-bundle.sh"; exit 1; }
  echo "复用现有包：$BUNDLE"
else
  # 打包脚本的输出照常显示，同时取最后一行（部署包的路径）。不用 tee /dev/stderr：
  # 把本次发布的输出重定向到文件（留发布日志）时，它会清空文件里在这之前的内容
  build_output=$(deploy/build-bundle.sh 2>&1) || { printf '%s\n' "$build_output" >&2; exit 1; }
  printf '%s\n' "$build_output" >&2
  BUNDLE=$(printf '%s\n' "$build_output" | tail -n 1)
  [ -n "$BUNDLE" ] || exit 1
fi
BASENAME=$(basename "$BUNDLE")

echo "== 6/8 上传（$(du -h "$BUNDLE" | cut -f1) → $REMOTE） =="
# 部分服务器的 SFTP 子系统受限或极慢，scp 会卡住；用同一条 SSH 通道直接串流上传
"${SSH[@]}" "cat > ~/$BASENAME" < "$BUNDLE"

echo "== 7/8 服务器：解包 → 构建启动 → 自检 → 门禁安装 → 就绪等待 → 冒烟 =="
"${SSH[@]}" \
  "BUNDLE_FN=$BASENAME REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR SERVICE=$SERVICE UNIT=$UNIT COMPOSE_FILE=$COMPOSE_FILE ENV_FILE=$ENV_FILE CONF=$CONF DOMAIN=$DOMAIN bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then cd "$REMOTE_DIR"; else cd "$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi

echo "-- 解包 $BUNDLE_FN（git archive 产物＋REVISION，不含 .env.web 与 certs——现网的不被覆盖）"
tar -xzf "$HOME/$BUNDLE_FN" --strip-components=1
rm "$HOME/$BUNDLE_FN"
echo "   REVISION: $(cat REVISION)"
# 双保险：解包后现网输入必须仍在（前置检查已验过它们在）
for f in "$ENV_FILE" deploy/certs; do
  [ -e "$f" ] || { echo "   ✗ 解包后 $f 丢失——立即人工排查"; exit 1; }
done

echo "-- 构建并启动页面容器（compose 显式 name/image/container_name，重复执行不误伤其他服务容器）"
# 构建会把 latest 标签挪到新镜像上，旧镜像随即变成没有标签的镜像，一次镜像清理就找不回来。
# 先另存一个标签：新版本起不来时，上一版镜像还在，才能按部署文档的回滚步骤换回去。
if docker image inspect "$UNIT:latest" >/dev/null 2>&1; then
  docker tag "$UNIT:latest" "$UNIT:previous"
  echo "   上一版镜像已另存为 $UNIT:previous"
fi
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --build

echo "-- 页面容器自检（切流量之前；不通过时现网不变）"
# 两条都过才算：页面托管正常；页面容器经隧道取得到执行机的 /api/health
i=0
until docker exec "$UNIT" sh -c 'wget -q -O /dev/null -T 10 http://127.0.0.1:8080/ && wget -q -O - -T 20 http://127.0.0.1:8080/api/health 2>/dev/null | grep -qF "\"ok\":true"'; do
  i=$((i+1))
  if [ "$i" -ge 12 ]; then
    echo "   ✗ 页面容器 60s 内没通过自检（页面可访问，且经隧道取到执行机的 /api/health）。容器日志末尾："
    docker logs --tail 30 "$UNIT" >&2 || true
    exit 1
  fi
  sleep 5
done
echo "   ✓ 页面可访问，经隧道取到执行机的 /api/health"

echo "-- 共享 nginx 配置与证书经门禁安装（撞车即拒/语法门禁/失败回滚；conf.d 挂载热更）"
"$INFRA_PATH/install-nginx-conf.sh" "$SERVICE" "$PWD/$CONF" "$PWD/deploy/certs"

echo "-- 等应用就绪（经共享 nginx 探 HTTPS 首页，最长 120s）"
# 不加 -k：必须由本站自己的证书应答才算就绪。门禁刚 reload 的瞬间，新连接还可能落到正在退出的旧进程上，
# 那时不校验证书的话，别的站点的默认配置会替本站回一个 200，后面的冒烟就会打到旧配置。
i=0
until [ "$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")" = "200" ]; do
  i=$((i+1))
  [ "$i" -ge 60 ] && { echo "应用 120s 未就绪；查日志：deploy/server.sh logs"; exit 1; }
  sleep 2
done

# 页面容器上线后，切过来之前跑的全量内核容器 starforge-kernel 不再对外服务：还在运行就停掉（只是停，不删；
# 容器与数据卷都保留，见部署文档）。放在门禁与就绪等待之后：前面任何一步失败退出时，现网还是原样
if [ "$(docker inspect -f '{{.State.Running}}' starforge-kernel 2>/dev/null || true)" = true ]; then
  docker stop starforge-kernel >/dev/null
  echo "-- 已停掉全量内核容器 starforge-kernel（容器与数据卷原样保留）"
fi

echo "-- 冒烟（与 deploy/server.sh smoke 同一脚本 deploy/smoke-remote.sh；实际状态码如实输出）"
DOMAIN="$DOMAIN" ENV_FILE="$ENV_FILE" bash deploy/smoke-remote.sh
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E "starforge-kernel|semgravio-nginx" || true
REMOTE

echo "== 完成：$BASENAME 已上线，https://$DOMAIN =="
