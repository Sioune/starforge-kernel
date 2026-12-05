#!/usr/bin/env bash
# 服务器运维小工具（semgravio-eu-1；连接参数与 deploy/release.sh 同套默认，可同法覆盖；
# 本脚本只在本地拼命令，docker 一律在服务器侧执行）：
#   deploy/server.sh status      容器概览（starforge-kernel ＋ semgravio-nginx）＋数据卷大小＋本机证书的剩余有效期
#   deploy/server.sh logs        跟应用容器日志（starforge-kernel）
#   deploy/server.sh restart     重启应用容器（不重建镜像、不动共享 nginx 配置，秒级；
#                                改环境值、换证书、换版本都走 deploy/release.sh，不走这里）
#   deploy/server.sh smoke       HTTPS 冒烟（与发布同一脚本 deploy/smoke-remote.sh）
#   deploy/server.sh dump        备份数据库：SQLite 在线一致性快照 → 服务器 ~/backup-starforge-kernel-db-<时间>/
#   deploy/server.sh dump-all    备份整个数据卷（数据库＋媒体文件）→ 服务器 ~/backup-starforge-kernel-data-<时间>.tar.gz；
#                                期间要停应用（分钟级），备份完自动启动
#   deploy/server.sh restore-db <备份目录>           用 dump 的产物恢复数据库，媒体文件不动
#   deploy/server.sh restore-all <备份文件.tar.gz>   用 dump-all 的产物恢复整个数据卷
#                                参数是服务器上的路径。期间要停应用，恢复完自动启动。两种恢复都先把备份取到数据卷里
#                                校验（完整性、文件路径），通过了才替换；被替换下来的旧数据保留在数据卷内的
#                                .restore-<时间戳>/old/，不删除，确认无误后自行清理
#   deploy/server.sh codex-login 在应用容器里登录 Codex（设备码方式：按提示在浏览器打开链接并输入代码）。
#                                登录态存在数据卷 starforge-kernel_codex 里，重建容器不用重新登录
#   deploy/server.sh sh          登服务器交互 shell
# 未知子命令打印本用法并以 64 退出；help/无参打印用法并以 0 退出。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
REMOTE="${SERVER_USER}@${SERVER_HOST}"
REMOTE_DIR="${REMOTE_DIR:-starforge-kernel}"
SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes "$REMOTE")
CONF=deploy/nginx/starforge-kernel.conf
SERVICE=starforge-kernel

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

case "${1:-help}" in
  status)
    "${SSH[@]}" "docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}' | grep -E '$SERVICE|semgravio-nginx' || true; docker system df -v 2>/dev/null | grep -E '${SERVICE}_(data|codex)' || true"
    cert_expiry
    ;;
  logs)
    exec "${SSH[@]}" "docker logs -f --tail 200 $SERVICE"
    ;;
  restart)
    "${SSH[@]}" "docker restart $SERVICE >/dev/null && echo 已重启 $SERVICE（不重建镜像；改环境值/换证书/换版本走 deploy/release.sh，nginx 配置热更无须重启）"
    ;;
  smoke)
    DOMAIN=$(grep -m1 -E '^[[:space:]]*server_name[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
    [ -n "$DOMAIN" ] || { echo "错误：从 $CONF 读不出域名" >&2; exit 1; }
    # 环境值文件在服务器上（冒烟脚本要从里面读前端公钥）；路径里的 $HOME 留给服务器展开
    case "$REMOTE_DIR" in /*) env_file="$REMOTE_DIR/.env.production" ;; *) env_file="\$HOME/$REMOTE_DIR/.env.production" ;; esac
    "${SSH[@]}" "DOMAIN=$DOMAIN ENV_FILE=\"$env_file\" bash -s" < deploy/smoke-remote.sh
    ;;
  dump)
    "${SSH[@]}" "SERVICE=$SERVICE bash -s" <<'REMOTE'
set -euo pipefail
name="backup-$SERVICE-db-$(date +%F-%H%M)"
# 应用自带的备份脚本用 SQLite 在线备份接口生成一致性快照，并做完整性检查；服务运行中也能跑。
# 快照在脚本自建的时间戳子目录里，直接取那个子目录：备份目录下面就是 kernel.sqlite 和 manifest.json。
# 容器里的中转目录每次带时间戳：上次中断留下的残留不会让这次取到两个子目录
root="/tmp/kernel-backup-$(date +%Y%m%d-%H%M%S)"
docker exec "$SERVICE" node scripts/backup-database.mjs "$root" >/dev/null
docker cp "$SERVICE:$root/$(docker exec "$SERVICE" sh -c "ls $root")" "$HOME/$name"
docker exec "$SERVICE" rm -rf "$root"
[ -f "$HOME/$name/kernel.sqlite" ] || { echo "✗ 备份目录里没有 kernel.sqlite：$HOME/$name"; exit 1; }
echo "数据库备份已写入 $HOME/$name（$(du -sh "$HOME/$name" | cut -f1)）"
echo "只含数据库。媒体文件要用完整备份：deploy/server.sh dump-all"
REMOTE
    ;;
  dump-all)
    "${SSH[@]}" "SERVICE=$SERVICE bash -s" <<'REMOTE'
set -euo pipefail
f="$HOME/backup-$SERVICE-data-$(date +%F-%H%M).tar.gz"
docker stop "$SERVICE" >/dev/null
# 无论打包成败都把应用拉起来
trap 'docker start "$SERVICE" >/dev/null' EXIT
# 历次导入、恢复留在卷内的旧数据目录不进备份
docker run --rm -v "${SERVICE}_data:/home/runner/starforge-data:ro" --entrypoint tar "$SERVICE:latest" \
  czf - -C /home/runner/starforge-data --exclude='./.restore-*' --exclude='./.prev-*' --exclude='./.incoming' . > "$f"
echo "完整备份已写入 $f（$(du -h "$f" | cut -f1)）"
REMOTE
    ;;
  restore-db|restore-all)
    if [ $# -ne 2 ]; then
      usage >&2
      echo "用法：deploy/server.sh restore-db <备份目录> | deploy/server.sh restore-all <备份文件.tar.gz>（退出码 64）" >&2
      exit 64
    fi
    case "$1" in restore-db) MODE=db ;; restore-all) MODE=all ;; esac
    "${SSH[@]}" "SERVICE=$SERVICE REMOTE_DIR=$REMOTE_DIR MODE=$MODE BACKUP='$2' bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
[ -e "$BACKUP" ] || { echo "✗ 服务器上找不到 $BACKUP（参数要是服务器上的路径）"; exit 1; }
case "$MODE" in db) mount="$BACKUP:/restore:ro" ;; all) mount="$BACKUP:/restore.tar.gz:ro" ;; esac

docker stop "$SERVICE" >/dev/null
echo "-- 应用容器已暂停，恢复完成后启动"
# 应用镜像以 node 用户运行；卷挂在与生产容器相同的位置
if docker run --rm \
     -e MODE="$MODE" \
     -v "${SERVICE}_data:/home/runner/starforge-data" \
     -v "$APP_PATH/deploy:/deploy:ro" \
     -v "$mount" \
     --entrypoint bash "$SERVICE:latest" /deploy/restore-in-container.sh; then
  echo "   ✓ 已恢复到数据卷 ${SERVICE}_data"
else
  docker start "$SERVICE" >/dev/null
  echo "✗ 恢复未成功（上方为原因）；现有数据原样保留，应用容器已重新启动"
  exit 1
fi
docker start "$SERVICE" >/dev/null
echo "-- 应用容器已重新启动，等就绪（最长 90s）"
i=0
until [ "$(docker inspect -f '{{.State.Health.Status}}' "$SERVICE" 2>/dev/null || true)" = healthy ]; do
  i=$((i+1))
  [ "$i" -ge 45 ] && { echo "   ✗ 应用 90s 内未达 healthy；看日志：deploy/server.sh logs"; exit 1; }
  sleep 2
done
echo "   ✓ 应用 healthy"
REMOTE
    ;;
  codex-login)
    exec "${SSH[@]}" -t "docker exec -it $SERVICE node_modules/.bin/codex login --device-auth"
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
