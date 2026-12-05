#!/usr/bin/env bash
# 一键发布星火内核到 semgravio-eu-1：
#   同步服务器输入 → 远端前置检查 → 本地在要上线的镜像里跑测试 → 打包（记录 HEAD revision）→ 上传
#   → 服务器解包（不覆盖现网 env 与证书）→ 镜像构建启动 → 共享 nginx 配置/证书经门禁安装 → 就绪等待 → HTTPS 冒烟。
# 仓库根执行：deploy/release.sh（PowerShell 里：bash deploy/release.sh）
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
# 服务器侧日常运维（看状态/日志/重启/冒烟/备份/Codex 登录）用 deploy/server.sh。
#
# 服务器一次性输入（都不入 Git、不进部署包）——本机有就自动上传，本机没有就沿用服务器上现有的：
#   .env.production   服务器环境值（模板 deploy/env.app.example）
#   deploy/certs/     证书与私钥，沿用证书商原文件名；用其中哪两个文件以 deploy/nginx/starforge-kernel.conf 为准
# 续证书＝用同名新文件覆盖本机 deploy/certs/ 下的旧文件，重跑本脚本（镜像层有缓存，很快）。
# 数据（SQLite 数据库＋媒体文件）的导入不归本脚本：首次发布后跑一次 deploy/import-data.sh。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
REMOTE_DIR="${REMOTE_DIR:-starforge-kernel}"
INFRA_DIR="${INFRA_DIR:-semgravio-infra}"
SERVICE=starforge-kernel
REMOTE="${SERVER_USER}@${SERVER_HOST}"
CONF=deploy/nginx/starforge-kernel.conf
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$REMOTE")

echo "== 0/8 本地前置：密钥与站点配置 =="
[ -f "$SSH_KEY" ] || { echo "错误：找不到密钥 $SSH_KEY（可用 SSH_KEY=... 覆盖）"; exit 1; }
# 域名与证书文件名都以站点配置为准：换域名、换证书文件名只改那一个文件
DOMAIN=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
CERT_NAMES=$(grep -oE "/etc/nginx/certs/$SERVICE/[^;[:space:]]+" "$CONF" | sed 's#.*/##' | sort -u | tr '\n' ' ')
[ -n "$DOMAIN" ] && [ -n "$CERT_NAMES" ] || { echo "错误：从 $CONF 读不出 server_name 或证书路径"; exit 1; }

echo "== 1/8 SSH 连通 =="
"${SSH[@]}" -o ConnectTimeout=15 true

echo "== 2/8 同步服务器一次性输入（本机有才上传；没有则沿用服务器上现有的） =="
"${SSH[@]}" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
mkdir -p "$APP_PATH/deploy/certs"
REMOTE
if [ -f .env.production ]; then
  scp -q -i "$SSH_KEY" .env.production "$REMOTE:$REMOTE_DIR/.env.production"
  echo "   ✓ 已上传 .env.production"
else
  echo "   本机没有 .env.production，沿用服务器上现有的"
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
if [ -f "$APP_PATH/.env.production" ]; then chmod 600 "$APP_PATH/.env.production"; fi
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
# webnet（应用容器与共享 nginx 的共联网络）
if ! docker network inspect webnet >/dev/null 2>&1; then
  echo "   ✗ 网络 webnet 缺失"
  bad=1
else
  echo "   ✓ webnet 存在"
fi

# 服务器环境值：后台自动化开关的取值要合法。只报开关状态，不回显密钥
ENV_FILE="$APP_PATH/.env.production"
if [ ! -f "$ENV_FILE" ]; then
  echo "   ✗ 缺 $ENV_FILE（模板 deploy/env.app.example；本机仓库根放一份 .env.production 会自动上传）"
  bad=1
else
  env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true; }
  automation=$(env_value KERNEL_BACKGROUND_AUTOMATION_ENABLED)
  case "$automation" in
    0) echo "   ○ 后台自动化关闭（验收模式：生成、渲染、流水线与自动修复队列不运行；页面与接口的读写不受影响）" ;;
    1) echo "   ○ 后台自动化开启" ;;
    *) echo "   ✗ KERNEL_BACKGROUND_AUTOMATION_ENABLED 必须显式写 0 或 1（留空等于开启，服务器上不要留空）"; bad=1 ;;
  esac
  if [ "$(env_value KERNEL_DISTRIBUTION_AUTOMATION_ENABLED)" != "0" ]; then
    echo "   ✗ KERNEL_DISTRIBUTION_AUTOMATION_ENABLED 必须是 0：发行中心依赖 Windows 浏览器，服务器上跑不了"
    bad=1
  fi
  if [ "$(env_value KERNEL_JIMENG_AUTO_TAKEOVER)" = "1" ]; then
    echo "   ✗ KERNEL_JIMENG_AUTO_TAKEOVER 不能是 1：即梦网页视频的浏览器接管依赖 Windows 浏览器，服务器上跑不了（不写即关闭）"
    bad=1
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

# 打包之前先验证：用与服务器同一份 Dockerfile 在本机构建生产镜像，在镜像里跑项目测试。
# 镜像里的 FFmpeg、字体、Python 依赖与代码的要求不匹配时，启动和健康检查都正常，只有真正渲染成片才失败，
# 上线后的冒烟发现不了，所以放在发布流程里而不是靠人记得去跑。
if [ "${SKIP_IMAGE_TESTS:-0}" = "1" ]; then
  echo "== 4/8 本地：镜像内测试已跳过（SKIP_IMAGE_TESTS=1）——本次发布没有经过测试验证 =="
else
  echo "== 4/8 本地：在要上线的镜像里跑测试（deploy/verify-image.sh） =="
  DEBIAN_MIRROR="${DEBIAN_MIRROR:-http://deb.debian.org}" bash deploy/verify-image.sh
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
scp -q -i "$SSH_KEY" "$BUNDLE" "$REMOTE:"

echo "== 7/8 服务器：解包 → 构建启动 → 门禁安装 → 就绪等待 → 冒烟 =="
"${SSH[@]}" \
  "BUNDLE_FN=$BASENAME REMOTE_DIR=$REMOTE_DIR INFRA_DIR=$INFRA_DIR SERVICE=$SERVICE DOMAIN=$DOMAIN bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then cd "$REMOTE_DIR"; else cd "$HOME/$REMOTE_DIR"; fi
if [ "${INFRA_DIR:0:1}" = "/" ]; then INFRA_PATH="$INFRA_DIR"; else INFRA_PATH="$HOME/$INFRA_DIR"; fi

echo "-- 解包 $BUNDLE_FN（git archive 产物＋REVISION，不含 .env.production/certs——现网 env 与证书不被覆盖）"
tar -xzf "$HOME/$BUNDLE_FN" --strip-components=1
rm "$HOME/$BUNDLE_FN"
echo "   REVISION: $(cat REVISION)"
# 双保险：解包后现网输入必须仍在（前置检查已验过它们在）
for f in .env.production deploy/certs; do
  [ -e "$f" ] || { echo "   ✗ 解包后 $f 丢失——立即人工排查"; exit 1; }
done

echo "-- 构建并启动（compose 显式 name/image/container_name，重复执行不误伤其他服务容器）"
# 构建会把 latest 标签挪到新镜像上，旧镜像随即变成没有标签的镜像，一次镜像清理就找不回来。
# 先另存一个标签：新版本起不来时，上一版镜像还在，才能按部署文档的回滚步骤换回去。
if docker image inspect "$SERVICE:latest" >/dev/null 2>&1; then
  docker tag "$SERVICE:latest" "$SERVICE:previous"
  echo "   上一版镜像已另存为 $SERVICE:previous"
fi
docker compose --env-file .env.production -f deploy/app.compose.yml up -d --build

echo "-- 共享 nginx 配置与证书经门禁安装（撞车即拒/语法门禁/失败回滚；conf.d 挂载热更）"
"$INFRA_PATH/install-nginx-conf.sh" "$SERVICE" "$PWD/deploy/nginx/$SERVICE.conf" "$PWD/deploy/certs"

echo "-- 等应用就绪（经共享 nginx 探 HTTPS 首页，最长 120s）"
# 不加 -k：必须由本站自己的证书应答才算就绪。门禁刚 reload 的瞬间，新连接还可能落到正在退出的旧进程上，
# 那时不校验证书的话，别的站点的默认配置会替本站回一个 200，后面的冒烟就会打到旧配置。
i=0
until [ "$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/")" = "200" ]; do
  i=$((i+1))
  [ "$i" -ge 60 ] && { echo "应用 120s 未就绪；查日志：deploy/server.sh logs"; exit 1; }
  sleep 2
done

echo "-- 冒烟（与 deploy/server.sh smoke 同一脚本 deploy/smoke-remote.sh；实际状态码如实输出）"
DOMAIN="$DOMAIN" ENV_FILE=.env.production bash deploy/smoke-remote.sh
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E "$SERVICE|semgravio-nginx" || true
REMOTE

echo "== 完成：$BASENAME 已上线，https://$DOMAIN =="
