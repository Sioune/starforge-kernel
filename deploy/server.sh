#!/usr/bin/env bash
# 服务器运维小工具（semgravio-eu-1；连接参数与 deploy/release.sh 同套默认，可同法覆盖；
# 本脚本只在本地拼命令，docker 一律在服务器侧执行），作用在线上的页面容器 starforge-kernel-web 上：
#   deploy/server.sh status      容器概览（starforge-kernel* ＋ semgravio-nginx）、执行机地址、从服务器访问执行机内核的结果、
#                                本机证书的剩余有效期
#   deploy/server.sh logs        跟页面容器日志（最近 200 行起）
#   deploy/server.sh restart     重启页面容器（不重建镜像、不动共享 nginx 配置，秒级；
#                                改 .env.web、换证书、换版本都走 deploy/release.sh，不走这里）
#   deploy/server.sh smoke       HTTPS 冒烟（与发布同一脚本 deploy/smoke-remote.sh）
#   deploy/server.sh upstream <执行机地址>
#                                隧道地址变了：改服务器上的 .env.web，重建页面容器（不重建镜像），然后冒烟。
#                                新地址先验后改：服务器访问得到执行机内核、内核要求令牌、令牌对得上，三条都过才写文件。
#                                临时隧道的地址每次重启都会变，换地址用这里，不用重跑发布；令牌也变了才重跑 deploy/release.sh
#   deploy/server.sh sh          登服务器交互 shell
# 未知子命令打印本用法并以 64 退出；help/无参打印用法并以 0 退出。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
SSH_KNOWN_HOSTS="${SSH_KNOWN_HOSTS:-C:/Starforge/shared/ssh/known_hosts}"
# Git Bash 的 $HOME 含非 ASCII 时，其 OpenSSH 无法创建 ~/.ssh；优先用 ASCII 路径的密钥与 known_hosts
if [ ! -f "$SSH_KEY" ] && [ -f "C:/Starforge/shared/ssh/semgravio-eu-1.pem" ]; then SSH_KEY="C:/Starforge/shared/ssh/semgravio-eu-1.pem"; fi
mkdir -p "$(dirname "$SSH_KNOWN_HOSTS")" 2>/dev/null || true
REMOTE="${SERVER_USER}@${SERVER_HOST}"
REMOTE_DIR="${REMOTE_DIR:-starforge-kernel}"
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o UserKnownHostsFile="$SSH_KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new "$REMOTE")
SERVICE=starforge-kernel-web
CONF=deploy/nginx/starforge-kernel.conf

# 用法就是文件头的注释块（到第一条非注释行为止）
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }

if [ "${1:-}" = logs ] && [ $# -gt 1 ]; then
  echo "用法：deploy/server.sh logs（退出码 64）" >&2
  exit 64
fi

# 本机 deploy/certs/ 是证书正本（发布时上传），有效期直接从它读；文件名以站点配置为准
cert_expiry() {
  local f end days
  f=$(grep -E '^[[:space:]]*ssl_certificate[[:space:]]' "$CONF" | grep -oE 'certs/starforge-kernel/[^;[:space:]]+' | sed 's#^certs/starforge-kernel/#deploy/certs/#')
  if [ -z "$f" ] || [ ! -f "$f" ]; then
    echo "本机 deploy/certs/ 下没有站点配置引用的证书文件，无法查看有效期"
    return
  fi
  end=$(openssl x509 -in "$f" -noout -enddate | cut -d= -f2)
  # GNU date（Linux / Git Bash）与 BSD date（macOS）解析写法不同，先试前者
  days=$(( ( $(date -d "$end" +%s 2>/dev/null || date -j -f '%b %e %H:%M:%S %Y %Z' "$end" +%s) - $(date +%s) ) / 86400 ))
  echo "证书 $f 到期：$end（剩约 $days 天；续期后同名覆盖并重跑 deploy/release.sh）"
}

# 冒烟断言与发布是同一个脚本，经标准输入送到服务器上执行；.env.web 在服务器上
run_smoke() {
  local d env_file
  d=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
  [ -n "$d" ] || { echo "错误：从 $CONF 读不出域名" >&2; exit 1; }
  case "$REMOTE_DIR" in /*) env_file="$REMOTE_DIR/.env.web" ;; *) env_file="\$HOME/$REMOTE_DIR/.env.web" ;; esac
  "${SSH[@]}" "DOMAIN=$d ENV_FILE=\"$env_file\" bash -s" < deploy/smoke-remote.sh
}

case "${1:-help}" in
  status)
    "${SSH[@]}" "REMOTE_DIR=$REMOTE_DIR bash -s" <<'REMOTE'
set -uo pipefail
docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}' | grep -E 'NAMES|starforge-kernel|semgravio-nginx' || true
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
url=$(grep -E '^KERNEL_UPSTREAM_URL=' "$APP_PATH/.env.web" 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true)
if [ -z "$url" ]; then
  echo "服务器上读不到 $APP_PATH/.env.web 的 KERNEL_UPSTREAM_URL"
else
  code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$url/api/health" || true)
  case "$code" in
    200) echo "执行机：$url  ——  从服务器访问执行机内核 /api/health：200" ;;
    *) echo "执行机：$url  ——  从服务器访问执行机内核 /api/health：${code:-000}（执行机的内核没在运行、隧道断了或地址已变；地址变了用 deploy/server.sh upstream <新地址>）" ;;
  esac
fi
REMOTE
    cert_expiry
    ;;
  logs)
    exec "${SSH[@]}" "docker logs -f --tail 200 $SERVICE"
    ;;
  restart)
    "${SSH[@]}" "docker restart $SERVICE >/dev/null && echo 已重启 $SERVICE（不重建镜像、不读入新的 .env.web；换隧道地址用 deploy/server.sh upstream <地址>，换版本走 deploy/release.sh）"
    ;;
  smoke)
    run_smoke
    ;;
  upstream)
    url="${2:-}"
    # 地址会原样渲染进页面容器的 nginx 配置：格式在这里就卡住，不让带空格或引号的值进服务器
    if [ "$#" -ne 2 ] || ! printf '%s' "$url" | grep -Eq '^https?://[A-Za-z0-9.-]+(:[0-9]+)?$'; then
      usage >&2
      echo "用法：deploy/server.sh upstream <执行机内核的根地址>（https://主机名，不带路径和结尾斜杠；退出码 64）" >&2
      exit 64
    fi
    # 临时隧道（trycloudflare）每次重启都会换地址，且常常存活不到下一次登录；
    # 2026-12-11 就曾把上游改成临时隧道，公网页面因此连到旧内核：没有登录框、/api/auth/* 全 404。
    # 生产上游必须是固定的反向隧道地址；确实要用临时隧道时才显式放行。
    case "$url" in
      *.trycloudflare.com*)
        if [ "${STARFORGE_ALLOW_EPHEMERAL_UPSTREAM:-0}" != "1" ]; then
          echo "✗ 拒绝把上游改成临时隧道地址：$url" >&2
          echo "  临时隧道重启即失效，会让公网界面连到旧内核（登录框消失、接口 404）。" >&2
          echo "  生产请用固定反向隧道：deploy/server.sh upstream http://172.18.0.1:18788" >&2
          echo "  确实需要临时隧道时：STARFORGE_ALLOW_EPHEMERAL_UPSTREAM=1 deploy/server.sh upstream <地址>" >&2
          exit 65
        fi
        ;;
    esac
    "${SSH[@]}" "REMOTE_DIR=$REMOTE_DIR SAFE_URL=$url bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
cd "$APP_PATH"
[ -f .env.web ] || { echo "✗ 服务器上没有 .env.web：先 deploy/release.sh 发布一次"; exit 1; }
old=$(grep -E '^KERNEL_UPSTREAM_URL=' .env.web | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true)
token=$(grep -E '^KERNEL_UPSTREAM_TOKEN=' .env.web | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true)
# 先验新地址，三条都过才改文件。只报结果，不回显令牌。令牌校验用 /api/auth/status：
# 启用登录后 /api/dramas 需要用户会话，带令牌也会 401，那是会话边界而不是令牌错误。
# 新隧道域名在服务器上可能被 systemd-resolved 负缓存成 NXDOMAIN：先 flush 再重试几轮
for attempt in $(seq 1 24); do
  code=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' "$SAFE_URL/api/health" || true)
  [ "$code" = "200" ] && break
  sudo -n resolvectl flush-caches >/dev/null 2>&1 || true
  sleep 10
done
[ "$code" = "200" ] || { echo "✗ 从服务器访问不到新地址上的内核：$SAFE_URL/api/health 返回 ${code:-000}；.env.web 没有改动"; exit 1; }
code=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' "$SAFE_URL/api/dramas" || true)
[ "${code:-000}" = "401" ] || { echo "✗ 新地址上的内核没有要求令牌（不带令牌返回 ${code:-000}，期望 401）：执行机要设置 KERNEL_PUBLIC_TOKEN 并重启内核；.env.web 没有改动"; exit 1; }
code=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$SAFE_URL/api/auth/status" || true)
[ "$code" = "200" ] || { echo "✗ 新地址上的内核不接受现有的 KERNEL_UPSTREAM_TOKEN（带令牌返回 ${code:-000}，期望 200）；.env.web 没有改动。令牌也变了：改本机 .env.web 后重跑 deploy/release.sh"; exit 1; }
# 值已校验，这里只替换地址那一行（其它行原样保留），先写临时文件再覆盖，权限保持 600
umask 077
awk -v url="$SAFE_URL" '
  BEGIN { done = 0 }
  /^KERNEL_UPSTREAM_URL=/ { if (!done) { print "KERNEL_UPSTREAM_URL=" url; done = 1 }; next }
  { print }
  END { if (!done) print "KERNEL_UPSTREAM_URL=" url }' .env.web > .env.web.new
chmod 600 .env.web.new && mv .env.web.new .env.web
echo "执行机地址：${old:-（空）} → $SAFE_URL"
docker compose --env-file .env.web -f deploy/web.compose.yml up -d
REMOTE
    echo "-- 冒烟"
    run_smoke
    ;;
  sh)
    exec "${SSH[@]}"
    ;;
  help)
    usage
    ;;
  *)
    usage >&2
    echo "未知子命令：${1:-}（退出码 64）" >&2
    exit 64
    ;;
esac
