import { readFileSync, writeFileSync } from 'node:fs';
for (const p of ['deploy/server.sh','deploy/release.sh']) {
  let t;
  try { t = readFileSync(p, 'utf8'); } catch { console.log(p, 'missing'); continue; }
  if (t.includes('SSH_KNOWN_HOSTS')) { console.log(p, 'already'); continue; }
  // 1) allow ASCII key/known_hosts overrides; Git Bash 的 HOME 含中文时其 ssh 无法建 .ssh
  t = t.replace(/SSH_KEY="\$\{SSH_KEY:-([^}]+)\}"/, `SSH_KEY="\${SSH_KEY:-$1}"
SSH_KNOWN_HOSTS="\${SSH_KNOWN_HOSTS:-C:/Starforge/shared/ssh/known_hosts}"
# Git Bash 的 $HOME 含非 ASCII 时，其 OpenSSH 无法创建 ~/.ssh；优先用 ASCII 路径的密钥与 known_hosts
if [ ! -f "$SSH_KEY" ] && [ -f "C:/Starforge/shared/ssh/semgravio-eu-1.pem" ]; then SSH_KEY="C:/Starforge/shared/ssh/semgravio-eu-1.pem"; fi
mkdir -p "$(dirname "$SSH_KNOWN_HOSTS")" 2>/dev/null || true`);
  // 2) add known_hosts + accept-new to the ssh invocation
  t = t.replace(/SSH=\(ssh -i "\$SSH_KEY" -o BatchMode=yes "\$REMOTE"\)/,
    'SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o UserKnownHostsFile="$SSH_KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new "$REMOTE")');
  writeFileSync(p, t, 'utf8');
  console.log(p, 'patched', t.includes('UserKnownHostsFile'));
}
