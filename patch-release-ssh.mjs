import { readFileSync, writeFileSync } from 'node:fs';
const p='deploy/release.sh';
let t=readFileSync(p,'utf8');
const from='SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$REMOTE")';
const to='SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o UserKnownHostsFile="$SSH_KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=6 "$REMOTE")';
if(t.includes(from)) { t=t.replace(from,to); writeFileSync(p,t,'utf8'); console.log('release.sh ssh fixed'); } else console.log('anchor missing');
