import { readFileSync, writeFileSync } from 'node:fs';
const p='deploy/server.sh';
let t=readFileSync(p,'utf8');
if (t.includes('flush-caches')) { console.log('already'); process.exit(0); }
const line = `code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$SAFE_URL/api/health" || true)`;
if (!t.includes(line)) { console.error('health check line missing'); process.exit(1); }
const retry = `# 新隧道域名在服务器上可能被 systemd-resolved 负缓存成 NXDOMAIN：先 flush 再重试几轮
for attempt in 1 2 3 4 5 6; do
  code=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' "$SAFE_URL/api/health" || true)
  [ "$code" = "200" ] && break
  sudo -n resolvectl flush-caches >/dev/null 2>&1 || true
  sleep 10
done`;
t = t.replace(line, retry);
t = t.replace(`code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' "$SAFE_URL/api/dramas" || true)`, `code=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' "$SAFE_URL/api/dramas" || true)`);
t = t.replace(`code=$(curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$SAFE_URL/api/auth/status" || true)`, `code=$(curl -4 -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$SAFE_URL/api/auth/status" || true)`);
writeFileSync(p,t,'utf8');
console.log('server.sh retry added');
