#!/usr/bin/env bash
# 外部冒烟断言（单一事实源）。消费方两处——运维入口 deploy/server.sh smoke、一键发布 deploy/release.sh 的最后一步——
# 同一组断言，改断言只改这里。
# 判定面＝共享 nginx 的入口行为：Host/SNI 都用真实域名、--resolve 指到探测地址（真实 TLS 握手）。
# 实际状态码如实输出；任一断言不过即非零退出。
# 线上只有页面容器：/api、/ref 经它转发到执行机（你电脑上）的内核，它替访问者带上令牌。这里断言的是这条链路：
# 页面取得到、健康检查经整条链路通、令牌注入生效、config.json 同源、执行机对隧道地址要求令牌。
# 后台自动化开关与外部运行时在执行机上、由那边的环境决定，不在这里断言。
# 域名由调用方经 DOMAIN 传入（取自 deploy/nginx/starforge-kernel.conf，脚本内不重复写域名）；
# ENV_FILE 是 .env.web（执行机地址与令牌；最后一条断言直接访问执行机时要用）。
# 在本机验证时端口不是 443/80 传 HTTPS_PORT / HTTP_PORT；证书是自签时传 SELF_SIGNED_CERT=1（跳过证书链校验）。
set -uo pipefail

[ -n "${DOMAIN:-}" ] && [ -f "${ENV_FILE:-}" ] || {
  echo "用法：DOMAIN=<域名> ENV_FILE=<.env.web 的路径> [HTTPS_PORT=443 HTTP_PORT=80 SELF_SIGNED_CERT=0] bash deploy/smoke-remote.sh（退出码 64）" >&2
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

env_value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e 's/\r$//' || true; }

# 1. HTTP → HTTPS：由共享 nginx 直接 301，请求不到应用
redirect_code=$(http_code "/?check=1")
redirect_loc=$(http_redirect "/?check=1")
if [ "$redirect_code" = "301" ] && [[ "$redirect_loc" == https://$DOMAIN/* ]]; then
  pass "HTTP→HTTPS 跳转：$redirect_code → $redirect_loc"
else
  miss "HTTP→HTTPS 跳转断言失败：实际 $redirect_code，Location=$redirect_loc（期望 301 → https://$DOMAIN/...）"
fi

# 2. 证书链可信＋页面在线：首页是前端构建出来的页面
#    000＝证书不被信任/握手失败；502＝页面容器没起来
home_code=$(https_code "/")
if [ "$home_code" = "200" ]; then
  if [ -n "$INSECURE" ]; then
    pass "HTTPS 首页：200（自签证书，未校验证书链）"
  else
    pass "证书链与域名校验通过（系统信任库），HTTPS 首页：200"
  fi
else
  miss "证书校验或首页断言失败：实际 $home_code（期望 200；000＝证书不被信任/握手失败，查 deploy/certs/ 是否为完整证书链；502＝页面容器没起来，查 deploy/server.sh logs）"
fi

# 3. 整条链路通：/api/health 经「共享 nginx → 页面容器 → 隧道 → 执行机内核」返回 200 且 ok（任何其他值都判失败）
health_code=$(https_code "/api/health")
health_body=$(https_body "/api/health")
if [ "$health_code" = "200" ] && grep -qF '"ok":true' <<< "$health_body"; then
  pass "接口 /api/health：200 ok（共享 nginx → 页面容器 → 执行机内核，整条链路通）"
else
  miss "健康检查断言失败：实际 $health_code $(head -c 200 <<< "$health_body")（期望 200 且正文含 \"ok\":true；502＝页面容器没起来或执行机不可达，查 deploy/server.sh logs 与隧道）"
fi

# 4. 页面容器替访问者带上令牌：/api/dramas 是只读接口，能取到说明令牌注入生效、且与执行机的一致
dramas_code=$(https_code "/api/auth/status")
if [ "$dramas_code" = "200" ]; then
  pass "页面容器带令牌转发：/api/auth/status 200"
else
  miss "令牌注入断言失败：实际 $dramas_code（期望 200；401＝.env.web 里的 KERNEL_UPSTREAM_TOKEN 与执行机的 KERNEL_PUBLIC_TOKEN 不一致，改本机 .env.web 后重跑 deploy/release.sh；502＝执行机不可达，查 deploy/server.sh logs）"
fi

# 5. 页面配置同源：config.json 的 apiBase 为空，页面才走本站的 /api；不为空时页面会绕过本站去连别处的内核
config_code=$(https_code "/config.json")
config_body=$(https_body "/config.json")
if [ "$config_code" = "200" ] && grep -qE '"apiBase":[[:space:]]*""' <<< "$config_body"; then
  pass "页面配置 config.json：同源（apiBase 为空，接口走本站的页面容器）"
else
  miss "config.json 断言失败：实际 $config_code $(head -c 120 <<< "$config_body")（期望 200 且 apiBase 为空）"
fi

# 6. 公开图床路由：/ref/* 不需要登录（供应商的下载器不带凭据），不存在的文件由执行机内核回 404
ref_code=$(https_code "/ref/smoke-not-exist-000000.png")
if [ "$ref_code" = "404" ]; then
  pass "公开图床路由 /ref/*：404（请求到达执行机内核，不存在的文件如实回 404）"
else
  miss "公开图床路由断言失败：实际 $ref_code（期望 404；502＝执行机不可达）"
fi

# 7. 前端入口脚本取得到：首页经 nginx 回的是页面，页面引用的 /assets/* 也要经 nginx 取得到，否则白屏
#    （响应先取回变量再匹配：grep -q 命中即退出，接在管道里会让 curl 因 SIGPIPE 报错）
bundle=$(grep -oE '/assets/index-[A-Za-z0-9_-]+\.js' <<< "$(https_body "/")" | head -1)
bundle_code=""; bundle_type=""
[ -n "$bundle" ] && { bundle_code=$(https_code "$bundle"); bundle_type=$(https_type "$bundle"); }
if [ "$bundle_code" = "200" ] && [[ "$bundle_type" == *javascript* ]]; then
  pass "前端入口脚本 $bundle：200（$bundle_type）"
else
  miss "前端入口脚本断言失败：${bundle:-首页里找不到前端脚本} 实际 ${bundle_code:-000} ${bundle_type:-}（期望 200，内容类型含 javascript）"
fi

# 8. 执行机对隧道地址要求令牌。隧道地址本身就是一个公网入口，执行机的内核不校验令牌的话，
#    不经过本站也能直接使用执行机的全部接口
upstream=$(env_value KERNEL_UPSTREAM_URL)
token=$(env_value KERNEL_UPSTREAM_TOKEN)
if [ -n "$upstream" ] && [ -n "$token" ]; then
  no_token=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' "$upstream/api/auth/status" || true)
  with_token=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$upstream/api/auth/status" || true)
  if [ "${no_token:-000}" = "401" ] && [ "$with_token" = "200" ]; then
    pass "执行机对隧道地址要求令牌（不带令牌 401，带令牌 200）"
  else
    miss "执行机令牌校验断言失败：不带令牌 ${no_token:-000}（期望 401）、带令牌 ${with_token:-000}（期望 200）。不带令牌也能访问＝执行机内核没设 KERNEL_PUBLIC_TOKEN，隧道地址就是一个不需要凭据的公网入口"
  fi
else
  miss "$ENV_FILE 里读不到 KERNEL_UPSTREAM_URL 或 KERNEL_UPSTREAM_TOKEN"
fi

[ "$fail" = 0 ] || exit 1
