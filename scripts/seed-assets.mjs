/**
 * 从资产种子文件导入资产条目。
 *
 * 用法：先把 dev 服务跑起来，然后 `node scripts/seed-assets.mjs`
 *
 * 已存在的条目会**更新**而不是重复创建，所以改了设定重跑即可。
 *
 * 加这个脚本的直接原因：上一版导入脚本用了 c.outfit 字段，但只有林见星定义了它，
 * 结果 7 个角色的提示词里被静默拼进了 "undefined"，生出来的图全错。
 * 现在任何必填字段缺失都会**立刻抛错并列出是哪个角色缺什么**，不允许静默降级。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.KERNEL_API ?? `http://127.0.0.1:${process.env.PORT ?? "8787"}`;
const SEED_PATH = resolve(ROOT, "docs/asset-seed-星火仓.json");

const seed = JSON.parse(readFileSync(SEED_PATH, "utf8"));

/** 必填字段守卫：缺失就抛错，绝不把 undefined 拼进提示词 */
function requireField(owner, field, value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`资产种子缺字段：${owner} 的「${field}」为空。请先在 ${SEED_PATH} 补齐。`);
  }
  return value.trim();
}

function assertSeedIntegrity() {
  const problems = [];
  for (const c of seed.characters ?? []) {
    const who = `人物 ${c.name ?? c.code ?? "(未命名)"}`;
    for (const f of ["code", "name", "face", "outfit"]) {
      if (!c[f] || String(c[f]).trim() === "") problems.push(`${who} 缺 ${f}`);
    }
  }
  for (const l of seed.locations ?? []) {
    const who = `场景 ${l.name ?? l.code ?? "(未命名)"}`;
    // desc 是剧本原文设定（用于追溯），visual 是给图像模型的视觉描述（用于生成），两者都要有
    for (const f of ["code", "name", "title", "desc", "visual"]) {
      if (!l[f] || String(l[f]).trim() === "") problems.push(`${who} 缺 ${f}`);
    }
  }
  for (const p of seed.props ?? []) {
    const who = `道具 ${p.name ?? p.code ?? "(未命名)"}`;
    for (const f of ["code", "name", "title", "desc", "visual"]) {
      if (!p[f] || String(p[f]).trim() === "") problems.push(`${who} 缺 ${f}`);
    }
  }
  if (!seed.styleBase || !String(seed.styleBase).trim()) problems.push("缺 styleBase（全局视觉基底）");
  if (problems.length > 0) {
    console.error("种子文件不完整，已中止导入：");
    for (const p of problems) console.error("  · " + p);
    process.exit(1);
  }
}

const j = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed };
};

async function main() {
  assertSeedIntegrity();

  const dramas = await j("GET", "/api/dramas");
  const drama = dramas.body?.dramas?.find((d) => d.title.includes(process.env.KERNEL_DRAMA ?? "流放垃圾星"));
  if (!drama) throw new Error("找不到目标漫剧，可用 KERNEL_DRAMA 指定标题关键字");

  const existing = await j("GET", `/api/asset-items?dramaId=${drama.id}`);
  const byUid = new Map((existing.body?.items ?? []).map((i) => [i.uid, i]));
  const master = byUid.get("S-VIS-MASTER-A-00");
  if (!master) throw new Error("找不到全局视觉母系统 S-VIS-MASTER-A-00");

  console.log(`漫剧：${drama.title}`);
  console.log(`视觉母系统：${master.uid}（${master.status}）\n`);

  const S = seed.styleBase;

  /**
   * 负向词按类型分开：资产图混入无关内容是实际踩过的坑
   * （道具锚点图里出现人物，导致道具本体看不清、以后当参考图会歧义）。
   * 正向的「画面隔离约束」在生成时由 composeIsolationBlock 统一注入，
   * 这里是负向侧的双保险。
   */
  const NEGATIVE = {
    "identity-face": "现实明星脸、网红模板脸、浓妆、过度磨皮、幼态大头、错误手指、额外肢体、重复人物、第二个人物、他人的手、随机文字、水印、logo、多余道具",
    "stage-outfit": "脸型漂移、服装与设定不符、多手多指、多余人物、他人身体、场景道具、随机文字、水印、半身构图、裁掉脚部",
    "location-master": "人物、人物剪影占主体、多余陈设、随机文字、招牌、品牌logo、水印、鱼眼、超广角畸变",
    "prop-master": "人物、人的手、持握动作、使用场景、多余物件、重复堆叠、复杂背景、随机文字、标签文字、品牌logo、水印",
    "style-master": "具体人物、可识别角色、剧情物件、随机文字、品牌logo、水印",
  };
  const stats = { created: 0, updated: 0, deps: 0 };

  async function upsert(spec) {
    const payload = {
      dramaId: drama.id,
      kind: spec.kind,
      entityCode: spec.code,
      entityName: spec.name,
      itemType: spec.itemType,
      variant: "A",
      title: spec.title,
      prompt: spec.prompt,
      negativePrompt: spec.negative ?? "",
      aspectRatio: spec.aspect,
      specJson: JSON.stringify(spec.spec ?? {}),
    };
    const hit = byUid.get(spec.uid);
    if (hit) {
      await j("PATCH", `/api/asset-items/${hit.id}`, payload);
      stats.updated += 1;
      console.log(`  ↻ ${spec.uid.padEnd(28)} ${spec.title}`);
      return hit.id;
    }
    const r = await j("POST", "/api/asset-items", payload);
    if (r.status !== 201) throw new Error(`创建 ${spec.uid} 失败：${JSON.stringify(r.body).slice(0, 200)}`);
    stats.created += 1;
    console.log(`  + ${r.body.item.uid.padEnd(28)} ${r.body.item.title}`);
    return r.body.item.id;
  }

  async function depend(itemId, upstreamId, role) {
    if (!itemId || !upstreamId) return;
    const r = await j("POST", `/api/asset-items/${itemId}/dependencies`, {
      dependsOnId: upstreamId, role, required: true,
    });
    if (r.status === 201) stats.deps += 1;
  }

  console.log("【人物】面部锚点 + 全身造型");
  for (const c of seed.characters) {
    const faceId = await upsert({
      kind: "character", code: c.code, name: c.name, itemType: "identity-face",
      uid: `P-${c.code}-A-06`, title: `${c.name}唯一面部身份锚点`, aspect: "2:3",
      prompt: `${S}。人物：${requireField(c.name, "face", c.face)}。正面面部特写，中性光源，面部无遮挡，不出现文字与logo`,
      negative: NEGATIVE["identity-face"],
      spec: { 角色: c.name, 定位: c.role, 视觉设定: c.visual, 人设: c.persona, 出处: seed.source },
    });
    await depend(faceId, master.id, "visual-system");

    // 全身造型必须写清服装本身，不能只是一句"全身站姿"
    const outfitId = await upsert({
      kind: "character", code: c.code, name: c.name, itemType: "stage-outfit",
      uid: `P-${c.code}-A-00`, title: `${c.name}标准全身造型A`, aspect: "9:16",
      prompt: `${S}。人物：${requireField(c.name, "outfit", c.outfit)}。全身入画，正面站姿，简洁背景，保持与面部锚点同一人物`,
      negative: NEGATIVE["stage-outfit"],
      spec: { 角色: c.name, 定位: c.role, 原文视觉: c.visual, 服装设定: c.outfit, 出处: seed.source },
    });
    await depend(outfitId, master.id, "visual-system");
    await depend(outfitId, faceId, "identity-face");
  }

  console.log("\n【场景】空间身份锚点");
  for (const l of seed.locations) {
    const id = await upsert({
      kind: "location", code: l.code, name: l.name, itemType: "location-master",
      uid: `S-LOC-${l.code}-A-00`, title: l.title, aspect: "3:2",
      prompt: `${S}。场景：${requireField(l.name, "visual", l.visual)}。广角远景，完整展现空间结构与尺度，无主要人物，画面中没有可读文字`,
      negative: NEGATIVE["location-master"],
      spec: { 场景: l.name, 剧本原文设定: l.desc, 视觉描述: l.visual, 出处: seed.source },
    });
    await depend(id, master.id, "visual-system");
  }

  console.log("\n【道具】形制锚点");
  for (const p of seed.props) {
    const id = await upsert({
      kind: "prop", code: p.code, name: p.name, itemType: "prop-master",
      uid: `S-PROP-${p.code}-A-00`, title: p.title, aspect: "1:1",
      prompt: `${S}。道具：${requireField(p.name, "visual", p.visual)}。单体居中展示，简洁深色背景，材质与结构细节清晰，画面中没有可读文字`,
      negative: NEGATIVE["prop-master"],
      spec: { 道具: p.name, 剧本原文设定: p.desc, 视觉描述: p.visual, 出处: seed.source },
    });
    await depend(id, master.id, "visual-system");
  }

  console.log(`\n完成：新建 ${stats.created} 条，更新 ${stats.updated} 条，建立依赖 ${stats.deps} 条`);
  if (stats.updated > 0) {
    console.log("提示：被更新的条目如果已经有产出，旧产出仍用的是旧提示词，需要重新生成。");
  }
}

main().catch((error) => {
  console.error("\n导入失败：" + error.message);
  process.exit(1);
});
