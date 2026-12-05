#!/usr/bin/env bash
# 在一次性辅助容器里执行（应用镜像，非 root 的 node 用户）：用本应用自己的备份恢复数据卷。
# 由 deploy/server.sh restore-db / restore-all 调用，不直接用：
#   docker run --rm -e MODE=<db|all> -v <数据卷>:/home/runner/starforge-data -v <deploy 目录>:/deploy:ro \
#     [-v <快照目录>:/restore:ro | -v <备份文件>:/restore.tar.gz:ro] \
#     --entrypoint bash <应用镜像> /deploy/restore-in-container.sh
#   MODE=db  ：/restore 是数据库快照目录（deploy/server.sh dump 的产物，里面有 kernel.sqlite）。只换数据库，媒体文件不动
#   MODE=all ：/restore.tar.gz 是整个数据卷的备份（deploy/server.sh dump-all 的产物）。数据库和媒体一起换
# 备份先取到数据卷内的临时目录并校验（完整性、文件路径），通过了才把要替换的内容整体挪进卷内的
# .restore-<时间戳>/old/（不直接删），再把备份换上去。校验不过则以非零退出，现有内容原样不动。
set -euo pipefail

DATA=/home/runner/starforge-data
MODE="${MODE:?}"
WORK="$DATA/.restore-$(date +%Y%m%d-%H%M%S)"

# 校验没过就退出时，临时目录一并带走，不在数据卷里留半份备份。
# 换上之后这个清除要取消：old/ 里是要留给人工确认的原数据，不能带走
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/new"

case "$MODE" in
  db)
    [ -f /restore/kernel.sqlite ] || { echo "✗ /restore 里没有 kernel.sqlite（应传入 deploy/server.sh dump 产出的那个目录）"; exit 1; }
    cp /restore/kernel.sqlite "$WORK/new/kernel.sqlite"
    ;;
  all)
    [ -f /restore.tar.gz ] || { echo "✗ 容器里找不到 /restore.tar.gz"; exit 1; }
    tar -xzf /restore.tar.gz -C "$WORK/new" --no-same-owner
    [ -f "$WORK/new/kernel.sqlite" ] || { echo "✗ 备份解出来没有 kernel.sqlite（不是 deploy/server.sh dump-all 的产物）"; exit 1; }
    ;;
  *)
    echo "✗ MODE 只能是 db 或 all"
    exit 1
    ;;
esac

echo "-- 校验备份里的数据库"
ALLOW_PATH_MISMATCH="${ALLOW_PATH_MISMATCH:-0}" node --no-warnings /deploy/inspect-data.mjs "$WORK/new/kernel.sqlite" "$DATA"

mkdir "$WORK/old"
if [ "$MODE" = db ]; then
  for entry in "$DATA"/kernel.sqlite*; do mv "$entry" "$WORK/old/"; done
else
  # 上几轮留下的隐藏目录（.restore-*、.prev-*、.incoming）不在 * 的匹配范围里，原样留着
  for entry in "$DATA"/*; do
    [ -e "$entry" ] && mv "$entry" "$WORK/old/"
  done
  # 备份里可能有隐藏文件，一并搬回去
  shopt -s dotglob
fi
mv "$WORK/new"/* "$DATA"/
shopt -u dotglob
rmdir "$WORK/new"

trap - EXIT
echo "   被替换下来的原数据已挪到数据卷内的 $(basename "$WORK")/old/（确认恢复无误后可以删除）"
echo "   ✓ 备份已恢复"
