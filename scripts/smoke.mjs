// 冒烟测试：不依赖浏览器，直接打接口验证'建剧→建集→建分镜→生图→生视频'闭环。
// 用法：先 npm run dev，另开终端 node scripts/smoke.mjs
const BASE = process.env.KERNEL_API ?? "http://127.0.0.1:8787";
const j = async (m, p, b) => {
  const r = await fetch(BASE + p, { method: m, headers: b ? { "content-type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text();
  let v = null; try { v = JSON.parse(t); } catch {}
  return { status: r.status, v, t };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const drama = await j("POST", "/api/dramas", { title: "内核验证剧" });
console.log("建漫剧:", drama.status, drama.v.drama?.id);
const dramaId = drama.v.drama.id;
const ep = await j("POST", `/api/dramas/${dramaId}/episodes`, { title: "第一集" });
const episodeId = ep.v.episode.id;
console.log("建剧集:", ep.status, episodeId, ep.v.episode.code);

const shot = await j("POST", `/api/episodes/${episodeId}/shots`, { title: "女主回头看向窗外", prompt: "女主回头看向窗外，黄昏光线", durationMs: 5000 });
const shotId = shot.v.shot.id;
console.log("建分镜:", shot.status, shotId, shot.v.shot.code);

// 生图（未配密钥，应自动回落到本地占位）
const gen = await j("POST", `/api/shots/${shotId}/generate`, { capability: "image", options: { aspectRatio: "9:16" } });
console.log("发起生图:", gen.status, gen.v.job?.id, "使用组合:", gen.v.job?.profileLabel);
const jobId = gen.v.job.id;

let job = null;
for (let i = 0; i < 30; i += 1) {
  await wait(1000);
  const r = await j("GET", `/api/jobs/${jobId}`);
  job = r.v.job;
  if (job.status === "succeeded" || job.status === "failed") break;
}
console.log("任务终态:", job.status, job.error ? JSON.stringify(job.error) : "", "耗时≈", Math.round((new Date(job.finishedAt) - new Date(job.createdAt)) / 1000), "秒");
const assets = await j("GET", `/api/shots/${shotId}/assets`);
console.log("产物数:", assets.v.assets.length);
for (const a of assets.v.assets) console.log("  -", a.kind, a.bytes, "字节", a.mime, a.path);

// 生视频
const genV = await j("POST", `/api/shots/${shotId}/generate`, { capability: "video", options: { aspectRatio: "9:16", durationSeconds: 2 } });
console.log("发起生视频:", genV.status, genV.v.job?.profileLabel);
let vjob = null;
for (let i = 0; i < 60; i += 1) {
  await wait(1000);
  const r = await j("GET", `/api/jobs/${genV.v.job.id}`);
  vjob = r.v.job;
  if (vjob.status === "succeeded" || vjob.status === "failed") break;
}
console.log("视频任务终态:", vjob.status, vjob.error ? JSON.stringify(vjob.error) : "");
const assets2 = await j("GET", `/api/shots/${shotId}/assets`);
for (const a of assets2.v.assets) console.log("  -", a.kind, a.bytes, "字节", a.mime);
// 收尾：默认把本次冒烟产生的漫剧删掉，避免污染开发数据。
// 想保留现场设 KERNEL_SMOKE_KEEP=1。
if (process.env.KERNEL_SMOKE_KEEP !== "1" && dramaId) {
  await j("DELETE", `/api/dramas/${dramaId}`);
  console.log("[smoke] 已清理本次测试漫剧", dramaId);
}