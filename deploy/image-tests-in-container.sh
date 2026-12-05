#!/usr/bin/env bash
# 在生产镜像里运行（由 deploy/verify-image.sh 调起，不在宿主机直接执行）：
#   逐个运行镜像里 src、web、scripts、tools 下的全部 Node 测试文件，输出失败与跳过的明细和汇总；
#   有必须通过的测试失败时退出码 1。
# 镜像里没有 git，测试文件靠目录遍历发现，新增的测试自动纳入。
# 唯一的 Python 测试（scripts/subtitle-speech.test.py）不在范围内：语音校准依赖的 Python 包没有装进镜像，
# 这个功能在服务器上本来就不可用（部署文档 §7.6）。
set -u
cd /app
shopt -s globstar nullglob
OUT=/tmp/image-tests
JOBS="${IMAGE_TEST_JOBS:-4}"
VERBOSE="${IMAGE_TEST_VERBOSE:-0}"
rm -rf "$OUT"; mkdir -p "$OUT/results" "$OUT/logs"

# 不在生产镜像里跑的测试，以及原因。
# 只收「在这台 Linux 服务器镜像里本来就跑不了」的，不收「现在挂了」的：测试失败应该修，而不是登记在这里。
skip_reason() {
  case "$1" in
    src/providers/takeover-crash-runtime.test.ts|src/providers/takeover-launch.test.ts|src/providers/takeover-owner.test.ts|src/providers/takeover-wrapper.test.ts|src/providers/codex-runtime-env.test.ts)
      echo "需要 Windows 的 PowerShell（浏览器接管只在开发机上跑，线上明确关闭）" ;;
    tools/jimeng/scripts/generation-credits.test.mjs|tools/jimeng/scripts/generation-identity.test.mjs|tools/jimeng/scripts/platform-failure.test.mjs|tools/jimeng/scripts/reference-fingerprint.test.mjs|tools/jimeng/scripts/reference-upload-current-ui.test.mjs|tools/jimeng/scripts/reference-upload.test.mjs|tools/jimeng/scripts/renamed-conversation-recovery.test.mjs|tools/jimeng/scripts/result-collection.test.mjs|tools/jimeng/scripts/submission-context.test.mjs|tools/jimeng/scripts/task-conversation.test.mjs)
      echo "写死了另一台开发机 C 盘上的依赖路径（playwright-core），换台机器或进容器都加载不了" ;;
    src/providers/codex-output-schema.test.ts|web/src/review-evidence.test.ts) echo "需要开发依赖 typescript 或 react（生产镜像只装运行依赖）" ;;
    scripts/release-source-fingerprint.test.mjs) echo "需要 git（生产镜像不带）" ;;
    src/pipeline/manual-keyframe-qc-runtime.test.ts) echo "断言按 Windows 写的（Linux 上进程身份模块会先调一次 getconf 取时钟频率）" ;;
  esac
}

# 生产里服务一直在监听端口，事件循环不会空转。统计读取线程被设计成「不阻止进程退出」，
# 只读统计的测试进程里没有别的东西维持事件循环时，线程还没回结果进程就结束了（Node 22 的测试进程如此）。
# 这个预加载只给测试进程加一个定时器，等于替它模拟出线上的情形；测试跑完由 --test-force-exit 退出。
KEEPALIVE='data:text/javascript,setInterval%28%28%29%3D%3E%7B%7D%2C1000%29'
run_one() {
  f=$1
  key=${f//\//_}
  log="$OUT/logs/$key.log"
  s=$(date +%s)
  # 全局超时放宽到 600 秒：Node 的测试框架把整个测试文件也算一个测试，最慢的一个文件在 x86_64 上约 90 秒、
  # 在服务器的 ARM64 上约 150 秒，按单个用例的量级给（比如 150 秒）会把它误报成超时。项目自己的发布验证
  # 也不设全局超时，个别用例自带超时。外层的 timeout 只比它略长，防止进程挂死时一直等。
  timeout 660 node --import ./scripts/test-runtime-isolation.mjs --import "$KEEPALIVE" --test --test-force-exit --test-timeout=600000 "$f" </dev/null >"$log" 2>&1
  code=$?
  pass=$(awk '$1=="#" && $2=="pass" {print $3}' "$log"); fail=$(awk '$1=="#" && $2=="fail" {print $3}' "$log")
  e=$(date +%s)
  {
    printf 'RESULT\t%s\t%s\t%s\t%s\n' "$code" "${pass:--}" "${fail:--}" "$((e-s))s"
    grep -E '^[[:space:]]*not ok ' "$log" | sed -E 's/^[[:space:]]*not ok [0-9]+ - //' | sort -u | sed 's/^/FAILED\t/'
  } >"$OUT/results/$key.txt"
}
export -f run_one
export OUT KEEPALIVE

mapfile -t FILES < <(printf '%s\n' src/**/*.test.ts web/**/*.test.ts scripts/*.test.mjs tools/**/*.test.mjs | sort)
: >"$OUT/run.lst"
skipped=0
for f in "${FILES[@]}"; do
  reason=$(skip_reason "$f")
  if [ -n "$reason" ]; then skipped=$((skipped+1)); printf 'SKIP  %s  ——  %s\n' "$f" "$reason"
  else printf '%s\n' "$f" >>"$OUT/run.lst"; fi
done
tr '\n' '\0' <"$OUT/run.lst" | xargs -0 -P "$JOBS" -I{} bash -c 'run_one "$@"' _ {}

failed=0; passed=0
: >"$OUT/failures.txt"
for f in "${FILES[@]}"; do
  [ -z "$(skip_reason "$f")" ] || continue
  key=${f//\//_}
  result="$OUT/results/$key.txt"
  if [ ! -f "$result" ]; then
    failed=$((failed+1)); printf 'FAIL  %s（没有产生结果）\n' "$f"; continue
  fi
  read -r _ code pass fail seconds <"$result"
  if [ "$code" = 0 ]; then
    passed=$((passed+1))
    [ "$VERBOSE" = 1 ] && printf 'PASS  %s（%s 个用例通过，%s）\n' "$f" "$pass" "$seconds"
  else
    failed=$((failed+1))
    [ "$code" = 124 ] && why="超时" || why="退出码 $code"
    printf 'FAIL  %s（%s，%s 个用例失败，%s）\n' "$f" "$why" "$fail" "$seconds"
    {
      echo "== $f"
      grep '^FAILED' "$result" | cut -f2- | head -12 | sed 's/^/   用例：/'
      grep -E 'error:|expected:|actual:|message:|code: '"'"'|Error' "$OUT/logs/$key.log" | grep -vE '^\s+at ' | head -12 | cut -c1-240 | sed 's/^/   /'
    } >>"$OUT/failures.txt"
  fi
done
echo
if [ "$failed" -gt 0 ]; then
  echo "—— 失败明细（完整输出：KEEP_LOGS=1 重跑会留在 dist/image-test-logs/）"; cat "$OUT/failures.txt"; echo
fi
echo "合计：必须通过 $((passed+failed)) 个测试文件，通过 $passed 个，失败 $failed 个；跳过 $skipped 个（原因见上）。"
if [ -d /logs ] && [ "${KEEP_LOGS:-0}" = 1 ]; then
  cp "$OUT"/logs/*.log /logs/ 2>/dev/null || true
  echo "每个测试文件的完整输出已拷到日志目录。"
fi
[ "$failed" -eq 0 ]
