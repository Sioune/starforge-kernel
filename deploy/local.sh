#!/usr/bin/env bash
# 本地运行（非服务器部署物）：在本机用 Docker 起一套与线上同构的环境——应用生产镜像（同一个
# deploy/app.Dockerfile）＋共享 nginx 同款镜像与同一份站点配置（证书用自签）。Windows 用 Git Bash 执行，仓库根执行：
#   deploy/local.sh up                    起全套（应用生产镜像＋nginx），按线上链路访问（访问方式见 up 的输出）
#   deploy/local.sh import-data <数据包>  用数据包重建本地数据卷（数据包做法见 deploy/import-data.sh 头注释）
#   deploy/local.sh smoke                 冒烟断言（与线上同一个脚本 deploy/smoke-remote.sh）
#   deploy/local.sh logs [app|nginx]      跟容器日志（缺省 app）
#   deploy/local.sh status                容器概览
#   deploy/local.sh down                  停止并删除容器，数据卷保留
# 环境值取自仓库根 .env（不入 Git；模板 deploy/env.app.example，照模板原样复制即可用）。
# 本地默认不开后台任务（生成、渲染、流水线队列不运行），避免真的去调付费接口；
#   要开：KERNEL_BACKGROUND_AUTOMATION_ENABLED=1 deploy/local.sh up
# 项目名、容器名、数据卷名与原版本仓库（ZhangColin/starforge-kernel）的本地试运行相同：
#   本机留着那边起过的容器或数据卷时，这里 up 会接着用它们；两边的本地试运行不能同时跑。
#
# 访问方式：域名取自 deploy/nginx/starforge-kernel.conf（与线上一致），不用改 hosts 文件，用 curl --resolve。
# 要用浏览器打开（比如验证页面），以管理员身份在 hosts 文件加一行「127.0.0.1 <域名>」，
# 再访问 https://<域名>:8453/（自签证书，浏览器会提示不受信任）。
# 验完记得删掉这一行，否则正式上线后浏览器还会被指到本机。
# 宿主机 8453 / 8053 被占时改端口：LOCAL_HTTPS_PORT=9453 LOCAL_HTTP_PORT=9053 deploy/local.sh up
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE=(docker compose --env-file .env -f deploy/app-local.compose.yml)
IMAGE=starforge-kernel:local
VOLUME_DATA=starforge-kernel-local_data
CONF=deploy/nginx/starforge-kernel.conf
HTTPS_PORT="${LOCAL_HTTPS_PORT:-8453}"
HTTP_PORT="${LOCAL_HTTP_PORT:-8053}"

# 用法就是文件头的注释块（到第一条非注释行为止）
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }

conf_domain() {
  local d
  d=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
  [ -n "$d" ] || { echo "错误：从 $CONF 读不出 server_name" >&2; exit 1; }
  echo "$d"
}

# 站点配置引用的证书/私钥文件名（沿用证书商原文件名）。本地自签证书按同样的名字生成，conf 才能原样使用
conf_cert_name() {
  grep -E '^[[:space:]]*ssl_certificate[[:space:]]' "$CONF" | grep -oE 'certs/starforge-kernel/[^;[:space:]]+' | sed 's#.*/##'
}
conf_key_name() {
  grep -E '^[[:space:]]*ssl_certificate_key[[:space:]]' "$CONF" | grep -oE 'certs/starforge-kernel/[^;[:space:]]+' | sed 's#.*/##'
}

# Git Bash（MSYS）会把以 / 开头的参数改写成 Windows 路径（/deploy:ro → C:/Program Files/Git/deploy:ro），
# 直接调 docker 带挂载参数时关掉这个转换，宿主机路径自己转成 Windows 写法
host_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }
docker_native() { MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker "$@"; }

wait_healthy() {
  local c=$1 i
  for i in $(seq 1 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$c" 2>/dev/null || true)" = healthy ] && return 0
    sleep 2
  done
  echo "错误：$c 两分钟内未达 healthy。看日志：deploy/local.sh logs" >&2
  return 1
}

# 数据包内 kernel.sqlite 的位置决定解包时去掉几层目录
data_package_strip() {
  local entry
  entry=$( (tar -tzf "$1" || true) | sed 's#^\./##' | awk '/^([^/]+\/)?kernel\.sqlite$/ { print; exit }')
  case "$entry" in
    kernel.sqlite) echo 0 ;;
    */kernel.sqlite) echo 1 ;;
    *) echo "错误：数据包里找不到 kernel.sqlite（应在顶层或一层目录下）——做法见 deploy/import-data.sh 头注释" >&2; return 1 ;;
  esac
}

ensure_env() {
  [ -f .env ] || { echo "错误：仓库根缺 .env（cp deploy/env.app.example .env 后填值）" >&2; exit 1; }
}

ensure_cert() {
  local cert key domain log
  cert=$(conf_cert_name)
  key=$(conf_key_name)
  [ -n "$cert" ] && [ -n "$key" ] || { echo "错误：从 $CONF 读不出证书文件名" >&2; exit 1; }
  mkdir -p deploy/local/certs
  if [ -f "deploy/local/certs/$key" ] && [ -f "deploy/local/certs/$cert" ]; then return; fi
  domain=$(conf_domain)
  log=$(mktemp)
  echo "-- 生成自签证书（CN=$domain，文件名同站点配置：$cert / $key；仅本地试运行用）"
  if ! MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
      -keyout "deploy/local/certs/$key" -out "deploy/local/certs/$cert" \
      -subj "/CN=$domain" -addext "subjectAltName=DNS:$domain" >"$log" 2>&1; then
    cat "$log" >&2
    echo "错误：openssl 生成自签证书失败" >&2
    exit 1
  fi
  rm -f "$log"
}

case "${1:-help}" in
  up)
    ensure_env
    ensure_cert
    "${COMPOSE[@]}" up -d --build
    # nginx 只在启动时读挂载进来的站点配置：每次都重启一次，改了 deploy/nginx/starforge-kernel.conf 才会生效
    "${COMPOSE[@]}" restart nginx
    wait_healthy starforge-kernel
    d=$(conf_domain)
    echo "全套就绪。经本机 nginx 验证（域名 $d，自签证书）："
    echo "  deploy/local.sh smoke"
    echo "  curl -sk -o /dev/null -w '%{http_code} %{redirect_url}\n' --resolve $d:$HTTP_PORT:127.0.0.1 http://$d:$HTTP_PORT/"
    echo "  curl -sk -o /dev/null -w '%{http_code}\n' --resolve $d:$HTTPS_PORT:127.0.0.1 https://$d:$HTTPS_PORT/"
    echo "浏览器验证页面：hosts 文件加一行「127.0.0.1 $d」，打开 https://$d:$HTTPS_PORT/（验完删掉这一行）"
    ;;
  import-data)
    PKG="${2:-}"
    [ -f "$PKG" ] || { echo "错误：用法 deploy/local.sh import-data <数据包.tar.gz>（退出码 64）" >&2; exit 64; }
    case "$PKG" in /*|[A-Za-z]:*) ;; *) PKG="$PWD/$PKG" ;; esac
    STRIP=$(data_package_strip "$PKG")
    docker volume inspect "$VOLUME_DATA" >/dev/null 2>&1 \
      || { echo "错误：本地数据卷 $VOLUME_DATA 还不存在——先 deploy/local.sh up" >&2; exit 1; }
    docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "错误：镜像 $IMAGE 还不存在——先 deploy/local.sh up" >&2; exit 1; }
    "${COMPOSE[@]}" stop app >/dev/null
    echo "-- 解包并校验（本地数据卷 $VOLUME_DATA 的现有内容在校验通过前不动）"
    if docker_native run --rm \
         -v "$VOLUME_DATA:/home/runner/starforge-data" \
         -v "$(host_path "$PWD/deploy"):/deploy:ro" \
         -v "$(host_path "$PKG"):/import.tar.gz:ro" \
         -e STRIP="$STRIP" -e ALLOW_PATH_MISMATCH="${ALLOW_PATH_MISMATCH:-0}" \
         --entrypoint bash "$IMAGE" /deploy/import-data-in-container.sh; then
      echo "   ✓ 数据已导入本地数据卷 $VOLUME_DATA"
    else
      "${COMPOSE[@]}" start app >/dev/null
      echo "✗ 导入未成功（上方为原因）；现有数据原样保留，应用容器已按原有数据重新启动" >&2
      exit 1
    fi
    "${COMPOSE[@]}" start app >/dev/null
    wait_healthy starforge-kernel
    echo "   应用已在新数据上启动并达 healthy"
    ;;
  smoke)
    ensure_env
    d=$(conf_domain)
    # 本地是自签证书，证书链校验这一条只验首页可达。
    # 后台自动化开关由上面的 compose 直接注入容器（缺省 0），不一定写在 .env 里：冒烟的期望值跟着同一个值走
    DOMAIN="$d" ENV_FILE=.env BACKGROUND_AUTOMATION="${KERNEL_BACKGROUND_AUTOMATION_ENABLED:-0}" \
      SELF_SIGNED_CERT=1 HTTPS_PORT="$HTTPS_PORT" HTTP_PORT="$HTTP_PORT" bash deploy/smoke-remote.sh
    ;;
  logs)
    case "${2:-app}" in
      app) C=starforge-kernel ;; nginx) C=starforge-kernel-local-nginx ;;
      *) echo "用法：deploy/local.sh logs [app|nginx]（退出码 64）" >&2; exit 64 ;;
    esac
    exec docker logs -f --tail 200 "$C"
    ;;
  status)
    docker ps -a --format 'table {{.Names}}\t{{.Status}}' | grep -E 'NAMES|starforge-kernel' || true
    ;;
  down)
    "${COMPOSE[@]}" down
    echo "数据卷保留。要连数据一起清：docker volume rm $VOLUME_DATA starforge-kernel-local_codex"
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
