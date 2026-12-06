import { readFileSync, writeFileSync } from 'node:fs';
const p='deploy/execution-machine.mjs';
let t=readFileSync(p,'utf8');
const old='const TUNNEL_ADDRESS = /https:\\/\\/[a-z0-9-]+\\.trycloudflare\\.com/u;';
const neu='// 临时隧道创建失败时日志里会出现 api.trycloudflare.com；只认真正的随机隧道域名\nconst TUNNEL_ADDRESS = /https:\\/\\/(?!(?:api|www)\\.)[a-z0-9-]{6,}\\.trycloudflare\\.com/u;';
if(t.includes('TUNNEL_ADDRESS') && !t.includes('api|www')) { if(!t.includes(old)){ console.error('regex anchor missing'); process.exit(1);} t=t.replace(old,neu); writeFileSync(p,t,'utf8'); console.log('tunnel regex fixed'); } else console.log('already');
