#!/usr/bin/env bash
# 发布前检查页面镜像（线上唯一的容器就是它；本机执行，不连服务器）：
#   用与服务器同一份 deploy/web.Dockerfile 构建页面镜像 → nginx 配置用仓库根 .env.web 的实际值渲染后语法正确 →
#   页面容器起得来、页面与 config.json 取得到。任一项不过即非零退出。
# 仓库根执行：deploy/verify-web-image.sh    （PowerShell 里：bash deploy/verify-web-image.sh）
# deploy/release.sh 发布时自动跑一遍。
#
# 为什么需要：服务器上构建失败不影响现网（旧容器照常运行），但要等上传之后才发现；仓库根的 .dockerignore 是白名单，
#   页面镜像要拷贝的文件没放行时就属于这一类（出过一次）。执行机的地址或令牌里带会让 nginx 配置出错的字符同理。
#   这里在上传之前验掉。执行机在不在线不在这里验：deploy/release.sh 的远端前置检查会从服务器上验。
# 测的是当前工作区的代码：发布时工作区必须干净（打包脚本本来就要求）。
# 可覆盖变量：IMAGE_TAG=starforge-kernel-web:verify   构建出的本地镜像标签（不占用线上的 latest / previous）
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE_TAG="${IMAGE_TAG:-starforge-kernel-web:verify}"
command -v docker >/dev/null 2>&1 || { echo "错误：本机没有 docker。页面镜像检查需要 Docker（Windows 装 Docker Desktop）" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "错误：docker 没在运行，先启动 Docker" >&2; exit 1; }

# Git Bash（MSYS）会把以 / 开头的参数改写成 Windows 路径，直接调 docker 带容器内路径时关掉这个转换
docker_native() { MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker "$@"; }

revision=$(git rev-parse --short HEAD 2>/dev/null || echo 未知版本)
state=""
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then state="（工作区有未提交改动：测的是当前文件，不是这个提交）"; fi
echo "== 测的代码：$revision$state"

build_log=$(mktemp)
# 页面容器的两个环境值来自仓库根 .env.web（本机没有这个文件时用镜像里的默认值，只验渲染不报错）
env_args=()
if [ -f .env.web ]; then env_args=(--env-file .env.web); fi
name="starforge-kernel-web-verify-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; rm -f "$build_log"; }
trap cleanup EXIT

echo "== 1/3 构建页面镜像 $IMAGE_TAG（与服务器同一份 deploy/web.Dockerfile；依赖没变时走缓存）"
if ! docker build -q -f deploy/web.Dockerfile -t "$IMAGE_TAG" . >"$build_log" 2>&1; then
  tail -n 40 "$build_log" >&2
  echo "✗ 页面镜像构建失败（上面是构建日志末尾）。Dockerfile 里 COPY 的文件不在构建上下文里时，核对仓库根 .dockerignore 的放行清单" >&2
  exit 1
fi

echo "== 2/3 nginx 配置用 .env.web 的实际值渲染（镜像入口脚本做），渲染结果过 nginx -t"
if ! render_log=$(docker_native run --rm "${env_args[@]}" "$IMAGE_TAG" nginx -t 2>&1); then
  printf '%s\n' "$render_log" | tail -n 20 >&2
  echo "✗ 页面容器的 nginx 配置渲染或语法检查没过。多半是 .env.web 里的 KERNEL_UPSTREAM_URL / KERNEL_UPSTREAM_TOKEN 带了不能用的字符" >&2
  exit 1
fi
echo "   ✓ 配置渲染后语法正确"

echo "== 3/3 页面容器起得来、页面取得到（只看页面容器自己）"
docker_native run -d --name "$name" "${env_args[@]}" -p 127.0.0.1::8080 "$IMAGE_TAG" >/dev/null
addr=$(docker_native port "$name" 8080/tcp 2>/dev/null | head -1)
if [ -z "$addr" ]; then
  echo "✗ 页面容器没起来。容器日志：" >&2; docker logs --tail 20 "$name" >&2 || true
  exit 1
fi
fail=0
home_code=""
for i in 1 2 3 4 5; do
  home_code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://$addr/" || true)
  if [ "$home_code" = "200" ]; then break; fi
  sleep 1
done
home_body=$(curl -s -m 10 "http://$addr/" || true)
if [ "$home_code" = "200" ] && grep -qF 'id="root"' <<< "$home_body"; then
  echo "   ✓ 首页 200，页面在"
else
  echo "   ✗ 首页断言失败：实际 ${home_code:-000}（期望 200 且正文含 id=\"root\"）"; fail=1
fi
config_code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://$addr/config.json" || true)
config_body=$(curl -s -m 10 "http://$addr/config.json" || true)
if [ "$config_code" = "200" ] && grep -qE '"apiBase":[[:space:]]*""' <<< "$config_body"; then
  echo "   ✓ config.json 200，同源（apiBase 为空）"
else
  echo "   ✗ config.json 断言失败：实际 ${config_code:-000} $(head -c 120 <<< "$config_body")（期望 200 且 apiBase 为空）"; fail=1
fi
# 只提示、不判失败：本机访问不到执行机不代表服务器访问不到
health_code=$(curl -s -m 25 -o /dev/null -w '%{http_code}' "http://$addr/api/health" || true)
case "$health_code" in
  200) echo "   ○ 本机经页面容器访问执行机的 /api/health：200" ;;
  *) echo "   ○ 本机经页面容器访问执行机的 /api/health：${health_code:-000}（本机访问不到执行机；以服务器上的远端前置检查为准）" ;;
esac

if [ "$fail" = 0 ]; then
  echo "== 页面镜像检查通过：$IMAGE_TAG（$revision）"
else
  echo "✗ 页面镜像检查未通过" >&2
fi
exit "$fail"
