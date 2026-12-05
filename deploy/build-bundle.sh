#!/usr/bin/env bash
# 组装部署包：dist/starforge-kernel-deploy-<时间戳>.tar.gz（Windows Git Bash / macOS 通用）
# 在开发机仓库根执行：deploy/build-bundle.sh；末行打印包路径（deploy/release.sh 依赖该约定）。
# 产物结构（scp 到服务器 ~/starforge-kernel 解包，deploy/release.sh 一键链路自动完成）：
#   <源码与部署物>  git archive HEAD 导出，只含白名单路径（见 INCLUDE）：deploy/ 全部部署物
#                  ＋ 页面镜像（deploy/web.Dockerfile）构建所需的源码。页面镜像在服务器侧多阶段构建
#                  （npm ci ＋ 前端构建），开发机零构建依赖。白名单与仓库根 .dockerignore 一致，
#                  所以它也是 deploy/app.Dockerfile（只在本机构建、用来跑测试的内核镜像）的构建输入
#   REVISION        打包时的 git HEAD revision
#
# 为什么是白名单、而不是整仓 git archive HEAD：
#   本仓跟踪着与运行无关、不该上服务器的文件——docs/（文档与设计稿）、diagnostics/（诊断脚本）、
#   大量只在本机 Windows 上用的脚本与测试夹具。白名单保证以后再提交这类文件也不会悄悄进包。
#   白名单与仓库根 .dockerignore 的放行清单一致（deploy/validate.sh 校验），本机的页面镜像检查与服务器构建用的是同一份内容。
#   tools 必须在清单里：src 运行时直接 import tools/jimeng/scripts 下的模块，缺了应用起不来。
#
# 仍然用 git archive 导出，理由同 aiplatform / SiounexPP：
#   ① Windows Git Bash 无 rsync，git 两平台都在；
#   ② git archive 出的是仓库正本、恒 LF，不受本机换行符设置影响；
#   ③ 打包内容＝已提交内容（HEAD），与 REVISION 严格一致。工作区脏则拒绝打包；
#      确认带脏打包（源码树仍按 HEAD）：ALLOW_DIRTY=1。
set -euo pipefail
cd "$(dirname "$0")/.."

# 进包的路径。构建输入部分必须与 .dockerignore 的放行清单一致
INCLUDE=(
  deploy
  src
  web
  scripts
  tools
  package.json
  package-lock.json
  vite.config.ts
  requirements-face-grid.txt
  requirements-reference-upload.txt
)

if [ -n "$(git status --porcelain)" ]; then
  if [ "${ALLOW_DIRTY:-0}" = "1" ]; then
    echo "⚠ 警告：工作区有未提交改动——源码树仍按 HEAD 打包，包内容与工作区不一致，请确认是有意的" >&2
  else
    echo "错误：工作区有未提交改动（如下）。先提交再打包；确认带脏打包用：ALLOW_DIRTY=1 deploy/build-bundle.sh" >&2
    git status --porcelain >&2
    exit 1
  fi
fi

STAMP=$(date +%Y%m%d-%H%M)
TOP="starforge-kernel-deploy-${STAMP}"
OUT="dist/${TOP}"

echo "== 1/3 导出源码树（git archive HEAD，恒 LF，白名单路径） =="
rm -rf "${OUT}"    # 同分钟内重跑兜底
mkdir -p "${OUT}"
# 白名单里的路径在 HEAD 不存在时 git 直接报错，不会打出缺文件的包。
git -c core.autocrlf=false -c core.eol=lf archive HEAD "${INCLUDE[@]}" | tar -x -C "${OUT}"

echo "== 2/3 秘密值与数据文件排除断言（不得进入部署包） =="
# 三重保障：白名单之外的本就导不出；这里防「白名单路径里以后混进证书/密钥/数据库/数据包」的回归。
leak=$(find "${OUT}" \( -name '*.pem' -o -name '*.key' -o -name '*.crt' -o -name '*.csr' \
  -o -name '*.dump' -o -name '*.sqlite' -o -name '*.sqlite-wal' -o -name '*.sqlite-shm' \
  -o -name '*.tar.gz' -o -path '*/certs/*' \
  -o -name '.env*' \) -print)
[ -z "$leak" ] || { echo "错误：部署包内发现秘密值或数据文件，打包中止：" >&2; echo "$leak" >&2; exit 1; }
echo "   ✓ 无证书/私钥/.env*/*.dump/*.sqlite*/数据包"

echo "== 3/3 记录 revision 并打包 =="
git rev-parse HEAD > "${OUT}/REVISION"
tar -C dist -czf "${OUT}.tar.gz" "${TOP}"
rm -rf "${OUT}"
du -sh "${OUT}.tar.gz"
echo "完成，包路径："
echo "${OUT}.tar.gz"
