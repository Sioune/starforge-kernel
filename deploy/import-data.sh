#!/usr/bin/env bash
# 一次性：把一份完整的数据目录（SQLite 数据库＋媒体文件，一个 tar.gz 数据包）灌进服务器的数据卷
# starforge-kernel_data，覆盖现有内容。首次发布（deploy/release.sh）之后跑一次；之后要换数据时重跑即可。
# 仓库根执行（Windows 用 Git Bash）：deploy/import-data.sh <数据包.tar.gz>
#
# 数据包怎么做：先停掉正在用这份数据的应用（避免 SQLite 还在写），再把整个数据目录打成一个包，
#   cd <数据目录的上一级> && tar -czf starforge-data.tar.gz <数据目录名>
# 包内的 kernel.sqlite 在顶层或一层目录下都认。数据库里存的是绝对路径，所以数据目录必须已经是
# /home/runner/starforge-data（比如线上数据卷、从线上导出的备份）；本机开发数据的路径不是这样，
# 要先用 npm run data:relocate 改写路径再打包（步骤见部署文档 §6.4）。
#
# 做的事：
#   ① 本地核对数据包（找得到 kernel.sqlite），算 sha256；
#   ② 上传到服务器 ~/starforge-kernel-data.tar.gz（服务器上已有内容一致的副本则跳过，上传后校验 sha256）；
#   ③ 应用容器在跑则先停（导入期间不对外服务）；在一次性辅助容器里（应用镜像）解包到数据卷并校验——
#        先解到卷内的临时目录，数据库完整性、文件路径检查都过了，才把现有内容整体挪进卷内 .prev-<时间戳>/
#        （不直接删），再把新数据换上去；校验不过则现有数据原样不动（见 deploy/import-data-in-container.sh）；
#   ④ 第 ③ 步停过应用就重新启动并等就绪；删除服务器上的数据包副本。
# 只动 starforge-kernel_data 这一个数据卷。会改动服务器状态，只在显式执行时生效。
# 连接参数与 deploy/release.sh 同套默认、同法覆盖（SERVER_HOST / SERVER_USER / SSH_KEY / REMOTE_DIR）。
# 数据库里有文件路径不在 /home/runner/starforge-data 下时脚本会中止（那些媒体在容器里读不到）；
# 确认不影响使用后可带 ALLOW_PATH_MISMATCH=1 重跑。
set -euo pipefail
cd "$(dirname "$0")/.."

SERVER_HOST="${SERVER_HOST:-3.70.172.160}"
SERVER_USER="${SERVER_USER:-ubuntu}"
SSH_KEY="${SSH_KEY:-$HOME/ssh/semgravio-eu-1.pem}"
REMOTE_DIR="${REMOTE_DIR:-starforge-kernel}"
SERVICE=starforge-kernel
REMOTE="${SERVER_USER}@${SERVER_HOST}"
PKG="${1:-}"
PKG_NAME="$SERVICE-data.tar.gz"
ALLOW_PATH_MISMATCH="${ALLOW_PATH_MISMATCH:-0}"

echo "== 1/4 本地前置：密钥与数据包 =="
[ -f "$SSH_KEY" ] || { echo "错误：找不到密钥 $SSH_KEY（可用 SSH_KEY=... 覆盖）"; exit 1; }
[ -f "$PKG" ] || { echo "错误：${PKG:+找不到 $PKG；}用法：deploy/import-data.sh <数据包.tar.gz>（做法见脚本头注释）"; exit 1; }
# 包内 kernel.sqlite 的位置决定解包时去掉几层目录
entry=$( (tar -tzf "$PKG" || true) | sed 's#^\./##' | awk '/^([^/]+\/)?kernel\.sqlite$/ { print; exit }')
case "$entry" in
  kernel.sqlite) STRIP=0 ;;
  */kernel.sqlite) STRIP=1 ;;
  *) echo "错误：数据包里找不到 kernel.sqlite（应在顶层或一层目录下）——按脚本头注释的方式打包"; exit 1 ;;
esac
LOCAL_SIZE=$(wc -c < "$PKG")
LOCAL_SHA=$(sha256sum "$PKG" | cut -d' ' -f1)
echo "   $PKG：$(( LOCAL_SIZE / 1048576 )) MB，kernel.sqlite 位于 $entry，sha256 ${LOCAL_SHA:0:16}…"

echo "== 2/4 SSH 连通＋镜像在场 =="
ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 "$REMOTE" "SERVICE=$SERVICE bash -s" <<'REMOTE'
set -euo pipefail
docker image inspect "$SERVICE:latest" >/dev/null 2>&1 \
  || { echo "错误：服务器上没有镜像 $SERVICE:latest——先跑 deploy/release.sh"; exit 1; }
echo "   ✓ 镜像 $SERVICE:latest 在场"
REMOTE

echo "== 3/4 上传数据包（服务器上已有内容一致的副本则跳过） =="
REMOTE_SHA=$(ssh -i "$SSH_KEY" -o BatchMode=yes "$REMOTE" "sha256sum \"\$HOME/$PKG_NAME\" 2>/dev/null | cut -d' ' -f1 || true")
if [ "$REMOTE_SHA" = "$LOCAL_SHA" ]; then
  echo "   服务器上已有同一份数据包，跳过上传"
else
  echo "   上传中（约 $(( LOCAL_SIZE / 1048576 )) MB，视网络需要几分钟到几十分钟）…"
  # 长传输加 SSH 保活：链路中途断开时能及时报错退出，而不是一直挂着
  scp -q -i "$SSH_KEY" -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$PKG" "$REMOTE:$PKG_NAME"
  REMOTE_SHA=$(ssh -i "$SSH_KEY" -o BatchMode=yes "$REMOTE" "sha256sum \"\$HOME/$PKG_NAME\" | cut -d' ' -f1")
  [ "$REMOTE_SHA" = "$LOCAL_SHA" ] || { echo "错误：上传后校验不一致（服务器 ${REMOTE_SHA:0:16}… ≠ 本地 ${LOCAL_SHA:0:16}…），重跑本脚本"; exit 1; }
  echo "   ✓ 上传完成，sha256 一致"
fi

echo "== 4/4 服务器：停应用 → 解包校验 → 换上数据 → 启动 =="
ssh -i "$SSH_KEY" -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$REMOTE" \
  "REMOTE_DIR=$REMOTE_DIR SERVICE=$SERVICE PKG_NAME=$PKG_NAME STRIP=$STRIP ALLOW_PATH_MISMATCH=$ALLOW_PATH_MISMATCH bash -s" <<'REMOTE'
set -euo pipefail
if [ "${REMOTE_DIR:0:1}" = "/" ]; then APP_PATH="$REMOTE_DIR"; else APP_PATH="$HOME/$REMOTE_DIR"; fi
VOLUME="${SERVICE}_data"

docker volume inspect "$VOLUME" >/dev/null 2>&1 || docker volume create "$VOLUME" >/dev/null

was_running=0
if [ "$(docker inspect -f '{{.State.Running}}' "$SERVICE" 2>/dev/null || true)" = true ]; then
  was_running=1
  docker stop "$SERVICE" >/dev/null
  echo "-- 应用容器已暂停，导入完成后启动"
fi

# 应用镜像以 node 用户运行；卷挂在与生产容器相同的位置，新卷初始化时继承镜像里的属主，非 root 才写得进去
if docker run --rm \
     -v "$VOLUME:/home/runner/starforge-data" \
     -v "$APP_PATH/deploy:/deploy:ro" \
     -v "$HOME/$PKG_NAME:/import.tar.gz:ro" \
     -e STRIP="$STRIP" -e ALLOW_PATH_MISMATCH="$ALLOW_PATH_MISMATCH" \
     --entrypoint bash "$SERVICE:latest" /deploy/import-data-in-container.sh; then
  echo "   ✓ 数据已导入 $VOLUME"
else
  if [ "$was_running" = 1 ]; then docker start "$SERVICE" >/dev/null; echo "-- 应用容器已按原有数据重新启动"; fi
  echo "✗ 导入未成功（上方为原因）；现有数据原样保留，排除原因后重跑本脚本"
  exit 1
fi
rm -f "$HOME/$PKG_NAME"
echo "-- 已删除服务器上的数据包副本"

if [ "$was_running" = 1 ]; then
  docker start "$SERVICE" >/dev/null
  echo "-- 应用容器已重新启动，等就绪（最长 90s）"
  i=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "$SERVICE" 2>/dev/null || true)" = healthy ]; do
    i=$((i+1))
    [ "$i" -ge 45 ] && { echo "   ✗ 应用 90s 内未达 healthy；看日志：deploy/server.sh logs"; exit 1; }
    sleep 2
  done
  echo "   ✓ 应用 healthy"
else
  echo "-- 应用容器导入前没在运行，不代为启动（启动：deploy/release.sh）"
fi
echo "-- 清理上一份数据（确认新数据无碍后执行；<目录名> 见上方「旧数据已挪到」一行）："
echo "   docker run --rm -v $VOLUME:/home/runner/starforge-data --entrypoint rm $SERVICE:latest -rf /home/runner/starforge-data/<目录名>"
REMOTE

echo "== 完成：数据已导入服务器数据卷 starforge-kernel_data =="
