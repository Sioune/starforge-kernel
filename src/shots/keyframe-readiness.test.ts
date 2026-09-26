import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Shot } from "../domain.ts";
import type { ProviderProfile } from "../providers/types.ts";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-keyframe-readiness-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { run } = await import("../db.ts");
const { api } = await import("../api.ts");
const { inspectKeyframeReadiness } = await import("./keyframe-readiness.ts");
const { planReferencePacking } = await import("./reference-packer.ts");
after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

const refs = [
  ["character", "P-QY-A-06", "祁野", "identity-face"],
  ["character", "P-QY-A-00", "祁野", "stage-outfit"],
  ["location", "S-LOC-COCKPIT", "祁野废船驾驶舱", "location-master"],
  ["prop", "S-PROP-SHIP", "废船", "prop-master"],
  ["prop", "S-PROP-TRANSPORT", "转运艇", "prop-master"],
  ["prop", "S-PROP-DUST", "酸尘黑墙", "prop-master"],
  ["prop", "S-PROP-WINDOW", "舷窗", "prop-master"],
  ["prop", "S-PROP-JOYSTICK", "操纵杆", "prop-master"],
  ["prop", "S-PROP-THRUSTER", "侧向推进器", "prop-master"],
  ["prop", "S-PROP-WING", "废船机翼", "prop-master"],
].map(([role, uid, entityName, itemType], index) => {
  const path = join(testDataDir, `ref-${index}.jpg`);
  writeFileSync(path, "test");
  return { role: role!, uid: uid!, entityName: entityName!, itemType: itemType!,
    assetKind: role!, path, title: entityName!, logicalId: uid! };
});

function shot(last: string): Shot {
  return { id: "sht_test", episodeId: "eps_test", code: "SH004", title: "零能见度贴近", ord: 4,
    durationMs: 14_000, prompt: `祁野在废船驾驶舱盯着转运艇，废船机翼从下方托住转运艇船腹。${last}`,
    negativePrompt: "", keyframePrompt: "", keyframePanels: [
      { position: "左上", role: "First", description: "祁野在废船驾驶舱盯着舷窗。" },
      { position: "右上", role: "过渡1", description: "转运艇靠近。" },
      { position: "左下", role: "过渡2", description: "废船机翼靠近转运艇船腹。" },
      { position: "右下", role: "Last", description: last },
    ], videoPrompt: "", videoPromptModel: "", focusCharacters: [], cognitionTasks: [], specJson: "{}",
    createdAt: "", updatedAt: "" };
}

test("SH004 型舱内人物与舱外承托接触争夺尾格主画面，付费前提示调整", () => {
  const result = inspectKeyframeReadiness(shot("废船机翼托住转运艇船腹；透过舷窗保留祁野，双手回到操纵杆。"), refs);
  assert.equal(result.level, "review");
  assert.deepEqual(new Set(result.priorityUids), new Set(["S-PROP-WING", "S-PROP-TRANSPORT"]));
  assert.match(result.issues[0]!, /构图|视角|舱内/u);
  assert.match(result.visualContract, /接触点/u);
});

test("关系清楚且尾格使用舱外视角时只提醒，不逐镜阻断", () => {
  const result = inspectKeyframeReadiness(shot("舱外斜侧中景：废船机翼托住转运艇船腹，翼根、接触面和转运艇回正一并可见。"), refs);
  assert.equal(result.level, "watch");
});

test("SH004 与 SH006 的机翼承托关系使用同一稳定关系键", () => {
  const first = inspectKeyframeReadiness(shot("废船机翼托住转运艇船腹；透过舷窗保留祁野，双手回到操纵杆。"), refs);
  const later = inspectKeyframeReadiness(shot("舱外斜侧中景，废船机翼仍托着转运艇船腹，两船并排穿过窄门。"), refs);
  assert.equal(first.relationship?.key, later.relationship?.key);
  assert.deepEqual(new Set(later.priorityUids), new Set(["S-PROP-WING", "S-PROP-TRANSPORT"]));
});

test("E55 型逐格风口闭合与尾格终端独占画面在付费前拦截", () => {
  const ventRef = { ...refs[0]!, role: "prop", assetKind: "prop", uid: "S-PROP-VENT",
    logicalId: "S-PROP-VENT", entityName: "通风口", title: "通风口" };
  const source: Shot = { ...shot(""), code: "SH001", prompt: "客舱通风口逐步闭合，人群寻找异常来源。",
    keyframePanels: [
      { position: "左上", role: "First", description: "通风口叶片开始同步闭合，人群张望。" },
      { position: "右上", role: "过渡1", description: "通风口叶片接近闭合，人群视线移动。" },
      { position: "左下", role: "过渡2", description: "通风口叶片完全闭合并遮蔽风道。" },
      { position: "右下", role: "Last", description: "通风口保持闭合，通信终端成为绝对视觉中心。" },
    ] };
  const risk = inspectKeyframeReadiness(source, [ventRef]);
  assert.equal(risk.level, "review");
  assert.equal(risk.stateTransition?.entityName, "通风口");
  assert.deepEqual(risk.priorityUids, ["S-PROP-VENT"]);
  assert.match(risk.issues.join("；"), /同框|可见/u);
  source.keyframePanels[3]!.description = "通风口保持闭合且在画面中清晰可见，与通信终端同框。";
  const repaired = inspectKeyframeReadiness(source, [ventRef]);
  assert.equal(repaired.level, "watch");
  assert.match(repaired.visualContract, /逐格状态可见性契约/u);
});

test("五个参考位优先给承托双方原图，同时保留全部十项逻辑资产", () => {
  const profile: ProviderProfile = { id: "image-codex-local", label: "测试生图", capability: "image",
    adapter: "codex-image-agent", enabled: true, priority: 1, config: {},
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
    features: { supportsMultiReference: true, maxReferences: 5 } };
  const plan = planReferencePacking({ prompt: "", referenceImages: refs,
    options: { taskRole: "keyframe-image", keyframePriorityUids: ["S-PROP-WING", "S-PROP-TRANSPORT"] } }, profile);
  assert.equal(plan.logicalCount, 10);
  assert.equal(plan.physicalCount, 5);
  assert.equal(plan.slots.filter((slot) => slot.kind === "standalone"
    && slot.members.some((member) => member.uid === "S-PROP-WING" || member.uid === "S-PROP-TRANSPORT")).length, 2);
  assert.equal(new Set(plan.slots.flatMap((slot) => slot.members.map((member) => member.uid))).size, 10);
});

test("真实生成入口对高风险构图在建付费任务前返回明确阻断", async () => {
  const drama = createDrama({ title: "关系构图付费前门禁" });
  const episode = createEpisode({ dramaId: drama.id, code: "E32", title: "测试" });
  const source = shot("废船机翼托住转运艇船腹；透过舷窗保留祁野，双手回到操纵杆。");
  const created = createShot({ episodeId: episode.id, code: source.code, title: source.title,
    prompt: source.prompt, keyframePanels: source.keyframePanels });
  for (const [index, ref] of refs.entries()) {
    const item = createAssetItem({ dramaId: drama.id, kind: ref.role as "character" | "location" | "prop",
      entityName: ref.entityName, entityCode: `R${index}`, itemType: ref.itemType as "identity-face" | "stage-outfit" | "location-master" | "prop-master",
      title: ref.title });
    const assetId = `ast_readiness_${index}`;
    run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, item.id, "image", "image/jpeg", ref.path, 4, assetId, 1, new Date().toISOString());
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", assetId, item.id);
    addShotAssetRef({ shotId: created.id, itemId: item.id, role: ref.role as "character" | "location" | "prop" });
  }
  const response = await api.request(new Request(`http://localhost/shots/${created.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ capability: "image", options: { enforceKeyframeReadiness: true } }),
  }));
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "KEYFRAME_COMPOSITION_REVIEW_REQUIRED");
});
