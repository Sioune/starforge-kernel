import { readFileSync, writeFileSync } from 'node:fs';
const p='deploy/server.sh';
let t=readFileSync(p,'utf8');
const old = `code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$SAFE_URL/api/dramas" || true)
[ "$code" = "200" ] || { echo "✗ 新地址上的内核不接受现有的 KERNEL_UPSTREAM_TOKEN（带令牌返回 ${code:-000}，期望 200）；.env.web 没有改动。令牌也变了：改本机 .env.web 后重跑 deploy/release.sh"; exit 1; }`;
const neu = `# 带令牌访问一个不需要用户会话的接口：/api/dramas 在启用登录后会返回 401（那是会话边界，不是令牌错误）
code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$SAFE_URL/api/auth/status" || true)
[ "$code" = "200" ] || { echo "✗ 新地址上的内核不接受现有的 KERNEL_UPSTREAM_TOKEN（带令牌访问 /api/auth/status 返回 ${code:-000}，期望 200）；.env.web 没有改动。令牌也变了：改本机 .env.web 后重跑 deploy/release.sh"; exit 1; }`;
if(!t.includes('/api/auth/status')) { if(!t.includes(old)){ console.error('server.sh anchor missing'); process.exit(1);} t=t.replace(old,neu); writeFileSync(p,t,'utf8'); console.log('server.sh upstream check updated'); } else console.log('already');
