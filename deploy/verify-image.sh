#!/usr/bin/env bash
# 发布前在「带完整工具链的内核镜像」里跑项目的测试（本机执行，不连服务器）：
#   用 deploy/app.Dockerfile 在本机构建内核镜像 → 在镜像里运行项目自己的全部测试 → 有失败即非零退出。
# 仓库根执行：deploy/verify-image.sh            （PowerShell 里：bash deploy/verify-image.sh）
# deploy/release.sh 发布前会自动跑一遍；确实要跳过：SKIP_IMAGE_TESTS=1 deploy/release.sh
#
# 这个镜像只用来测试，不上线：线上只有页面容器，内核运行在执行机上。发布前照跑，是因为执行机运行的应当是同一版代码。
#
# 为什么需要在镜像里跑：开发机没有 FFmpeg、PowerShell 和一部分 Python 依赖，项目的测试在开发机上有一大半本来就跑不了，
#   结果没法用来判断代码好坏；镜像里是带齐了的工具链。而工具与代码的要求不匹配时，启动、页面、健康检查
#   全都正常，只有真正渲染成片、处理参考图时才失败，靠启动检查发现不了。这里用的是镜像里真实的工具链。
# 两道保险，一起把测试环境固定下来：
#   ① deploy/app.Dockerfile 里的构建自检——FFmpeg 版本与代码点名用到的编码器、滤镜、字体，不满足就构建失败；
#   ② 本脚本——运行项目测试，能发现自检清单之外的新需求（以后代码用到新的 FFmpeg 能力、字体或 Python 库）。
#
# 覆盖范围：镜像里 src、web、scripts、tools 下的全部测试文件，新增的自动纳入；
#   不在其中跑的那几类及原因，见 deploy/image-tests-in-container.sh 的跳过清单。
# 测的是当前工作区的代码：发布时工作区必须干净（打包脚本本来就要求），测的才是要上线的那一版。
# 可覆盖变量：
#   DEBIAN_MIRROR=http://deb.debian.org   构建镜像用的 apt 源。国内网络到官方源不稳时换镜像，如 http://mirrors.aliyun.com
#   IMAGE_TAG=starforge-kernel:verify     构建出的本地镜像标签
#   IMAGE_TEST_JOBS=4                     同时运行的测试文件数
#   VERBOSE=1                             连通过的测试文件也逐个列出
#   KEEP_LOGS=1                           把每个测试文件的完整输出留到 dist/image-test-logs/
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE_TAG="${IMAGE_TAG:-starforge-kernel:verify}"
command -v docker >/dev/null 2>&1 || { echo "错误：本机没有 docker。镜像内测试需要 Docker（Windows 装 Docker Desktop）；确实要跳过：SKIP_IMAGE_TESTS=1 deploy/release.sh" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "错误：docker 没在运行，先启动 Docker" >&2; exit 1; }

# Git Bash（MSYS）会把以 / 开头的参数改写成 Windows 路径，直接调 docker 带容器内路径时关掉这个转换
docker_native() { MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker "$@"; }
host_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else echo "$1"; fi; }

revision=$(git rev-parse --short HEAD 2>/dev/null || echo 未知版本)
state=""
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then state="（工作区有未提交改动：测的是当前文件，不是这个提交）"; fi
echo "== 测的代码：$revision$state"

echo "== 1/2 构建内核镜像 $IMAGE_TAG（deploy/app.Dockerfile；依赖没变时走缓存）"
build_log=$(mktemp)
trap 'rm -f "$build_log"' EXIT
if ! docker build -q -f deploy/app.Dockerfile -t "$IMAGE_TAG" \
     --build-arg DEBIAN_MIRROR="${DEBIAN_MIRROR:-http://deb.debian.org}" . >"$build_log" 2>&1; then
  tail -n 40 "$build_log" >&2
  echo "✗ 镜像构建失败（上面是构建日志末尾）。apt 源不通：DEBIAN_MIRROR=http://mirrors.aliyun.com 重试；构建自检没过：按日志提示处理" >&2
  exit 1
fi
echo "   ✓ $(docker_native run --rm --entrypoint bash "$IMAGE_TAG" -c 'ffmpeg -version 2>/dev/null | head -1; echo -n "  Node "; node --version; echo -n "  "; python3 --version' 2>/dev/null | tr '\n' ' ')"

echo "== 2/2 在镜像里运行测试（两三分钟）"
log_mount=()
if [ "${KEEP_LOGS:-0}" = 1 ]; then
  log_dir="$PWD/dist/image-test-logs"; rm -rf "$log_dir"; mkdir -p "$log_dir"
  log_mount=(-v "$(host_path "$log_dir"):/logs")
fi
# 脚本经标准输入传进容器：先整体读进变量再执行，测试进程读不到脚本正文。
# KERNEL_DATA_DIR 指到容器内的临时目录：没自建临时数据目录的测试不会写到镜像的数据目录里。
set +e
docker_native run --rm -i --entrypoint bash \
  -e NODE_ENV= -e KERNEL_DATA_DIR=/tmp/kernel-test-data \
  -e IMAGE_TEST_JOBS="${IMAGE_TEST_JOBS:-4}" -e IMAGE_TEST_VERBOSE="${VERBOSE:-0}" -e KEEP_LOGS="${KEEP_LOGS:-0}" \
  "${log_mount[@]}" "$IMAGE_TAG" -c 'script=$(cat); eval "$script"' <deploy/image-tests-in-container.sh
code=$?
set -e
if [ "$code" = 0 ]; then
  echo "== 镜像内测试通过：$IMAGE_TAG（$revision）"
else
  echo "✗ 镜像内测试未通过（退出码 $code）。修好再发布；完整的构建日志与各测试输出见上面的提示。" >&2
fi
exit "$code"
