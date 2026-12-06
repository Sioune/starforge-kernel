import { readFileSync, writeFileSync } from 'node:fs';
const p='deploy/server.sh';
let t=readFileSync(p,'utf8');
if (t.includes('/api/auth/status')) { console.log('already patched'); process.exit(0); }
const from = '-H "Authorization: Bearer $token" "$SAFE_URL/api/dramas"';
const to = '-H "Authorization: Bearer $token" "$SAFE_URL/api/auth/status"';
if (!t.includes(from)) { console.error('token check line missing'); process.exit(1); }
t = t.replace(from, to);
// 说明也改一下：带会话的接口在登录启用后本来就会 401
t = t.replace('# 先验新地址，三条都过才改文件。只报结果，不回显令牌',
  '# 先验新地址，三条都过才改文件。只报结果，不回显令牌。令牌校验用 /api/auth/status：\n# 启用登录后 /api/dramas 需要用户会话，带令牌也会 401，那是会话边界而不是令牌错误。');
writeFileSync(p,t,'utf8');
console.log('server.sh upstream check -> /api/auth/status');
