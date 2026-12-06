import { readFileSync, writeFileSync } from 'node:fs';
const p='deploy/smoke-remote.sh';
let t=readFileSync(p,'utf8');
if (t.includes('/api/auth/status')) { console.log('already'); process.exit(0); }
// 4) 页面容器令牌注入：改用不需要用户会话的 /api/auth/status
t = t.replace('dramas_code=$(https_code "/api/dramas")', 'dramas_code=$(https_code "/api/auth/status")');
t = t.replace('if [ "$dramas_code" = "200" ]; then', 'if [ "$dramas_code" = "200" ]; then');
t = t.replace('pass "页面容器带令牌转发：/api/dramas 200"', 'pass "页面容器带令牌转发：/api/auth/status 200"');
// 8) 执行机要求令牌：同样用 /api/auth/status
t = t.replace('no_token=$(curl -s -m 20 -o /dev/null -w \'%{http_code}\' "$upstream/api/dramas" || true)',
  'no_token=$(curl -4 -s -m 20 -o /dev/null -w \'%{http_code}\' "$upstream/api/auth/status" || true)');
t = t.replace('with_token=$(curl -s -m 20 -o /dev/null -w \'%{http_code}\' -H "Authorization: Bearer $token" "$upstream/api/dramas" || true)',
  'with_token=$(curl -4 -s -m 20 -o /dev/null -w \'%{http_code}\' -H "Authorization: Bearer $token" "$upstream/api/auth/status" || true)');
writeFileSync(p,t,'utf8');
console.log('smoke-remote patched:', t.includes('/api/auth/status'));
