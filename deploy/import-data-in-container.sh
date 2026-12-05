#!/usr/bin/env bash
# 在一次性辅助容器里执行（应用镜像，非 root 的 node 用户）：把数据包解进数据卷，校验通过后才替换现有内容。
# 由 deploy/import-data.sh（服务器）与 deploy/local.sh import-data（本地试运行）调用，不直接用：
#   docker run --rm -v <数据卷>:/home/runner/starforge-data -v <deploy 目录>:/deploy:ro \
#     -v <数据包>:/import.tar.gz:ro -e STRIP=<0|1> --entrypoint bash <应用镜像> /deploy/import-data-in-container.sh
# 数据包先解到卷内的临时目录 .incoming/，数据库校验（deploy/inspect-data.mjs）通过后才：
#   把现有内容整体挪进卷内的 .prev-<时间戳>/（不直接删，怎么清理由调用方提示），再把新数据换上去。
# 校验不过就以非零退出，现有内容原样不动。
set -euo pipefail

DATA=/home/runner/starforge-data
INCOMING="$DATA/.incoming"
STRIP="${STRIP:?}"

[ -f /import.tar.gz ] || { echo "✗ 容器里找不到 /import.tar.gz"; exit 1; }
# 校验没过就退出时，临时目录一并带走，不在数据卷里留半份数据
trap 'rm -rf "$INCOMING"' EXIT
rm -rf "$INCOMING"
mkdir "$INCOMING"
echo "-- 解包到临时目录"
tar -xzf /import.tar.gz -C "$INCOMING" --strip-components="$STRIP" --no-same-owner
[ -f "$INCOMING/kernel.sqlite" ] || { echo "✗ 解出的内容里没有 kernel.sqlite（数据包的目录层级不对）"; exit 1; }

echo "-- 校验数据包里的数据库"
ALLOW_PATH_MISMATCH="${ALLOW_PATH_MISMATCH:-0}" node --no-warnings /deploy/inspect-data.mjs "$INCOMING/kernel.sqlite" "$DATA"

# 现有内容挪进 .prev-<时间戳>/。上一轮留下的 .incoming 与更早的 .prev-* 是隐藏目录，不在 * 的匹配范围里
moved=0
for entry in "$DATA"/*; do
  if [ -e "$entry" ]; then
    if [ "$moved" = 0 ]; then
      prev="$DATA/.prev-$(date +%Y%m%d-%H%M%S)"
      mkdir "$prev"
      moved=1
    fi
    mv "$entry" "$prev/"
  fi
done
# 数据包里可能有隐藏文件，一并搬过去
shopt -s dotglob
mv "$INCOMING"/* "$DATA"/
shopt -u dotglob
rmdir "$INCOMING"

if [ "$moved" = 1 ]; then
  echo "   旧数据已挪到数据卷内的 $(basename "$prev")/（确认新数据无碍后可以删除）"
fi
echo "   数据卷占用：$(du -sh "$DATA" | cut -f1)"
echo "   ✓ 新数据已换上"
