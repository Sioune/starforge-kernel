#!/usr/bin/env bash
# 外部冒烟断言（单一事实源）。消费方三处——运维入口 deploy/server.sh smoke、本地试运行 deploy/local.sh smoke、
# 一键发布 deploy/release.sh 的最后一步——同一组断言，改断言只改这里。
# 判定面＝共享 nginx 的入口行为：Host/SNI 都用真实域名、--resolve 指到探测地址（真实 TLS 握手）。
# 实际状态码如实输出；任一断言不过即非零退出。
# 域名由调用方经 DOMAIN 传入（取自 deploy/nginx/starforge-kernel.conf，脚本内不重复写域名）；
# ENV_FILE 是环境值文件：后台自动化开关的期望状态从里面读。应用没有登录，/api/health 不带凭据就能访问，
# 它回报的开关状态与外部运行时要和这里对得上。
# 本地试运行的端口不是 443/80 时传 HTTPS_PORT / HTTP_PORT；证书是自签时传 SELF_SIGNED_CERT=1（跳过证书链校验）。
# 本地试运行时后台自动化开关由 deploy/local.sh 直接注入容器、不一定写在环境值文件里，用 BACKGROUND_AUTOMATION=0|1 传期望值。
set -uo pipefail

[ -n "${DOMAIN:-}" ] && [ -f "${ENV_FILE:-}" ] || {
  echo "用法：DOMAIN=<域名> ENV_FILE=<环境值文件> [BACKGROUND_AUTOMATION=0|1 HTTPS_PORT=443 HTTP_PORT=80 SELF_SIGNED_CERT=0] bash deploy/smoke-remote.sh（退出码 64）" >&2
  exit 64
}
HTTPS_PORT="${HTTPS_PORT:-443}"
HTTP_PORT="${HTTP_PORT:-80}"
INSECURE=""
[ "${SELF_SIGNED_CERT:-0}" = "1" ] && INSECURE="-k"
fail=0
pass() { echo "   ✓ $1"; }
miss() { echo "   ✗ $1"; fail=1; }

# 下面四个函数的 $1 都是路径。默认不带 -k：用系统信任库校验证书链与域名
https_code() { curl -s $INSECURE -m 20 -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:$HTTPS_PORT:127.0.0.1" "https://$DOMAIN:$HTTPS_PORT$1"; }
https_type() { curl -s $INSECURE -m 20 -o /dev/null -w '%{content_type}' --resolve "$DOMAIN:$HTTPS_PORT:127.0.0.1" "https://$DOMAIN:$HTTPS_PORT$1"; }
https_body() { curl -s $INSECURE -m 30 --resolve "$DOMAIN:$HTTPS_PORT:127.0.0.1" "https://$DOMAIN:$HTTPS_PORT$1"; }
http_code() { curl -s -m 20 -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:$HTTP_PORT:127.0.0.1" "http://$DOMAIN:$HTTP_PORT$1"; }
http_redirect() { curl -s -m 20 -o /dev/null -w '%{redirect_url}' --resolve "$DOMAIN:$HTTP_PORT:127.0.0.1" "http://$DOMAIN:$HTTP_PORT$1"; }

env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' || true; }
# 后台自动化开关的期望状态：环境值文件里写的是 0 → 关闭；1 或留空 → 开启（留空等于开启是应用自己的规则）
case "${BACKGROUND_AUTOMATION:-$(env_value KERNEL_BACKGROUND_AUTOMATION_ENABLED)}" in
  0) expect_background=false ;;
  *) expect_background=true ;;
esac
# /api/health 的正文是一行 JSON，没有 jq 也能取值：按键名取 true/false
json_bool() { grep -oE "\"$1\":[[:space:]]*(true|false)" | head -1 | grep -oE 'true|false'; }
json_tool_ok() { grep -oE "\"$1\":\{[^}]{0,600}\}" | head -1 | grep -qF '"available":true'; }

# 1. HTTP → HTTPS：由共享 nginx 直接 301，请求不到应用
redirect_code=$(http_code "/?check=1")
redirect_loc=$(http_redirect "/?check=1")
if [ "$redirect_code" = "301" ] && [[ "$redirect_loc" == https://$DOMAIN/* ]]; then
  pass "HTTP→HTTPS 跳转：$redirect_code → $redirect_loc"
else
  miss "HTTP→HTTPS 跳转断言失败：实际 $redirect_code，Location=$redirect_loc（期望 301 → https://$DOMAIN/...）"
fi

# 2. 证书链可信＋应用在线：首页是前端构建出来的页面，不需要登录
#    000＝证书不被信任/握手失败；502＝应用容器没起来；500＝镜像里缺前端产物
home_code=$(https_code "/")
if [ "$home_code" = "200" ]; then
  if [ -n "$INSECURE" ]; then
    pass "HTTPS 首页：200（自签证书，未校验证书链）"
  else
    pass "证书链与域名校验通过（系统信任库），HTTPS 首页：200"
  fi
else
  miss "证书校验或首页断言失败：实际 $home_code（期望 200；000＝证书不被信任/握手失败，查 deploy/certs/ 是否为完整证书链；502＝应用没起来，查 deploy/server.sh logs）"
fi

# 3. 应用在线：/api/health 返回 200 且 ok（任何其他值都判失败，不把 502/错误页当成功）
health_code=$(https_code "/api/health")
health_body=$(https_body "/api/health")
if [ "$health_code" = "200" ] && grep -qF '"ok":true' <<< "$health_body"; then
  pass "接口 /api/health：200 ok（进程、路由与数据库都在工作）"
else
  miss "健康检查断言失败：实际 $health_code $(head -c 200 <<< "$health_body")（期望 200 且正文含 \"ok\":true）"
fi

# 4. 后台自动化的实际状态与环境值一致。开着就会真的去调付费接口、跑长渲染：环境值写了 0 而应用实际在跑，
#    或者反过来，都是发布出了问题
if [ "$health_code" = "200" ]; then
  actual_background=$(json_bool backgroundAutomationEnabled <<< "$health_body")
  if [ "$actual_background" = "$expect_background" ]; then
    if [ "$expect_background" = false ]; then
      pass "后台自动化与期望一致：关闭（验收模式：生成、渲染、流水线与自动修复队列不运行）"
    else
      pass "后台自动化与期望一致：开启"
    fi
  else
    miss "后台自动化开关断言失败：应用回报 ${actual_background:-读取不到}，期望 $expect_background（环境值要重建容器才生效，改完要重跑 deploy/release.sh，只 restart 不读入新值）"
  fi
  if [ "$(json_bool distributionAutomationEnabled <<< "$health_body")" = false ]; then
    pass "发行自动化关闭（依赖 Windows 浏览器，这里跑不了）"
  else
    miss "发行自动化断言失败：应用回报开启，必须是关闭（KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0）"
  fi
  if [ "$(json_bool jimengAutoTakeoverEnabled <<< "$health_body")" = false ]; then
    pass "即梦浏览器接管关闭（依赖 Windows 浏览器，这里跑不了）"
  else
    miss "即梦浏览器接管断言失败：应用回报开启，必须是关闭（KERNEL_JIMENG_AUTO_TAKEOVER 不写即关闭）"
  fi
  # 5. 镜像里的外部运行时：总装渲染、字幕、质检都要用到。PowerShell 在容器里本来就没有，不在这里断言
  for tool in ffmpeg ffprobe python; do
    if json_tool_ok "$tool" <<< "$health_body"; then
      pass "外部运行时 $tool 可用"
    else
      miss "外部运行时 $tool 不可用（/api/health 的 systemTools.$tool 不是 available:true，查构建日志里 apt-get 与 pip 两步）"
    fi
  done
  # FFmpeg 的主版本：成片渲染用到 FFmpeg 7 起才支持的参数，版本过低时启动和页面全都正常，只有渲染成片才失败
  ffmpeg_major=$(grep -oE '"ffmpeg":\{[^}]{0,600}\}' <<< "$health_body" | head -1 | grep -oE '"version":"ffmpeg version [0-9]+' | grep -oE '[0-9]+$')
  if [ -n "$ffmpeg_major" ] && [ "$ffmpeg_major" -ge 7 ]; then
    pass "FFmpeg 主版本：$ffmpeg_major（不低于 7）"
  else
    miss "FFmpeg 版本断言失败：读到 ${ffmpeg_major:-不到版本}（期望不低于 7；镜像不是按当前的 deploy/app.Dockerfile 构建的，见部署文档 §5.2）"
  fi
fi

# 6. 公开图床路由：/ref/* 不需要登录（供应商的下载器不带凭据），不存在的文件由应用回 404
ref_code=$(https_code "/ref/smoke-not-exist-000000.png")
if [ "$ref_code" = "404" ]; then
  pass "公开图床路由 /ref/*：404（请求到达应用，不存在的文件如实回 404）"
else
  miss "公开图床路由断言失败：实际 $ref_code（期望 404）"
fi

# 7. 前端入口脚本取得到：首页经 nginx 回的是页面，页面引用的 /assets/* 也要经 nginx 取得到，否则白屏
#    （响应先取回变量再匹配：grep -q 命中即退出，接在管道里会让 curl 因 SIGPIPE 报错）
bundle=$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' <<< "$(https_body "/")" | head -1)
bundle_code=""; bundle_type=""
[ -n "$bundle" ] && { bundle_code=$(https_code "$bundle"); bundle_type=$(https_type "$bundle"); }
#    内容类型按应用实际的写法判断：入口脚本经静态文件中间件返回 text/javascript，带压缩协商时返回 application/javascript
if [ "$bundle_code" = "200" ] && [[ "$bundle_type" == *javascript* ]]; then
  pass "前端入口脚本 $bundle：200（$bundle_type）"
else
  miss "前端入口脚本断言失败：${bundle:-首页里找不到前端脚本} 实际 ${bundle_code:-000} ${bundle_type:-}（期望 200，内容类型含 javascript）"
fi

[ "$fail" = 0 ] || exit 1
