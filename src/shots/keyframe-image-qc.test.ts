import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-keyframe-qc-lifecycle-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, selectAsset, updateShot } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { providerProcessToken } = await import("../engine/provider-account-lease.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, runKeyframeImageQc, recoverInterruptedKeyframeImageQcs } = await import("./keyframe-image-qc.ts");
const { inspectPropContinuity, recordPreferredPropState, propContinuityLedger, propEvidenceAuditTargets, planPropRemoval } = await import("./prop-continuity.ts");
const { setSceneRelation } = await import("./scene-continuity.ts");
const { PROP_STATES, PROP_STATE_LABELS } = await import("./prop-state-evidence.ts");
const { keyframeQcFeedbackBlock } = await import("./prompt-writer.ts");
const adapter = getAdapter("codex-agent")!;
const originalRun = adapter.run;
after(() => { adapter.run = originalRun; db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  upsertProfile({ id: "text-codex-local", label: "Mock QC", capability: "text", adapter: "codex-agent", config: {} });
  const drama = createDrama({ title: "状态流转与审核恢复" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "飞票", sourceScript: "居民打开箱子，船票飞散，再落到居民脚边。" });
  createAssetItem({ dramaId: drama.id, kind: "prop", entityName: "船票", entityCode: newId("TICKET"), itemType: "prop-master", title: "船票" });
  createAssetItem({ dramaId: drama.id, kind: "prop", entityName: "凤冠", entityCode: newId("CROWN"), itemType: "prop-master", title: "凤冠" });
  const first = createShot({ episodeId: episode.id, code: "SH001", title: "飞票", prompt: "居民打开箱子，船票飞散后下落。",
    keyframePrompt: "船票从箱内飞散，在居民身前缓缓下落。", keyframePanels: ["船票在箱内", "船票已离开箱子", "船票在空中飞散", "船票仍在缓缓下落"]
      .map((description, i) => ({ position: ["左上", "右上", "左下", "右下"][i]!, role: ["First", "过渡1", "过渡2", "Last"][i]!, description })),
    specJson: toJson({ firstFrame: "广场居民打开箱子", lastFrame: "广场船票仍在缓缓下落" }) });
  const next = createShot({ episodeId: episode.id, code: "SH002", title: "落地", prompt: "船票落到居民脚边。",
    keyframePanels: [{ position: "左上", role: "First", description: "船票落到居民脚边。" }],
    specJson: toJson({ firstFrame: "广场船票落到居民脚边", lastFrame: "广场居民拿到船票" }) });
  const path = join(directory, `${newId("fixture")}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const asset = createShotAsset({ dramaId: drama.id, shotId: first.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: newId("sha") });
  selectAsset(first.id, asset.id);
  return { drama, episode, first, next, asset };
}
const observation = (state = "falling", panel = "last", confidence = "clear", name = "船票") => ({ propName: name, state,
  holder: "", panel, note: `图1的${panel}格可清楚辨认${name}处于${state}状态`, confidence });
function answer(propStates: unknown[] = [observation()], extra: Record<string, unknown> = {}) {
  return { overall: "warning", score: 97, summary: "核心状态正确", hardIssues: [], warnings: ["轻微构图可改善"], feedback: "", propStates,
    findings: [finding("warning")], ...extra };
}
function finding(severity: "warning" | "error") {
  return { ruleId: severity === "error" ? "STORY_STATE" : "PRESENTATION", applicability: "applicable",
    condition: "本镜要求四格表达船票飞散下落状态", severity,
    message: severity === "error" ? "核心剧情状态缺失" : "轻微构图可改善",
    evidence: [{ sourceId: "image:1", location: "右下 Last", observation: severity === "error" ? "船票始终在关闭箱内，缺少下落" : "船票下落成立，构图略偏" }],
    expected: "船票可读地下落", repair: { action: "replan-shot", instruction: severity === "error" ? "调整右下机位清楚展示票从箱内飞散后下落" : "" } };
}

test("单格精修直接读取当前自动质检的缺陷，无需人工再次驳回；通过和失效报告不传入返工", async () => {
  const f = fixture(), issue = finding("error");
  mock(answer([], { overall: "fail", hardIssues: [issue.message], warnings: [], feedback: issue.repair.instruction, findings: [issue] }));
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "failed");
  const {planKeyframeRefine,listKeyframeRefineCandidates} = await import("./keyframe-refine.ts");
  const planned = planKeyframeRefine({shotId:f.first.id,assetId:f.asset.id});assert(planned.ok);
  assert(planned.plan.history[0]!.reasons.includes(issue.repair.instruction));
  assert.match(listKeyframeRefineCandidates(f.first.id)[0]!.reason!, /核心剧情状态缺失/);
  updateShot(f.first.id,{prompt:"剧情已修改，旧质检依据不再适用。"});
  assert.equal(getKeyframeImageQc(f.asset.id)?.status,"stale");
  const stale = planKeyframeRefine({shotId:f.first.id,assetId:f.asset.id});assert(stale.ok);
  assert(stale.plan.history.every(entry=>!entry.reasons.length));
  mock(answer());assert.equal((await runKeyframeImageQc(f.first.id,f.asset.id)).status,"warning");
  const passed=planKeyframeRefine({shotId:f.first.id,assetId:f.asset.id});assert(passed.ok);
  assert(passed.plan.history.every(entry=>!entry.reasons.length));
});
test("证据复核版本绑定，旧失败只读呈现待复核；改输入后不携带旧核对要求", async () => {
  const f = fixture();
  const pending = { ...finding("error"), repair: { action: "review-evidence", instruction: "核对末格实际是否有下落船票" } };
  const report = { ...answer([], { overall: "fail", hardIssues: [pending.message], warnings: [], feedback: pending.repair.instruction, findings: [pending] }),
    version: "keyframe-image-qc-v3", reviewContractVersion: "production-review-v1", continuitySignature: keyframeContinuitySignature(f.first.id, f.asset.id), checkedAt: nowIso() };
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
    VALUES(?,?,'failed',?,'[]','text-codex-local',?,?)`, f.asset.id, f.first.id, toJson(report), nowIso(), nowIso());
  const changes = get<{ n: number }>("SELECT total_changes() n")!.n;
  assert.equal(getKeyframeImageQc(f.asset.id)?.status, "error");
  assert.equal(getKeyframeImageQc(f.asset.id)?.error?.code, "REVIEW_EVIDENCE_REQUIRED");
  assert.equal(keyframeQcFeedbackBlock(f.first.id), "", "待复核旧报告不能作为手动重写的确定缺陷");
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, changes);
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls === 1) {
      assert.match(request.prompt, /上轮审核要求复核原产物证据/);
      return { ok: false, error: { code: "CODEX_TIMEOUT", message: "超时", retryable: true } };
    }
    assert.doesNotMatch(request.prompt, /上轮审核要求复核原产物证据/);
    return { ok: true, output: { kind: "text", text: toJson(answer()) } };
  };
  const first = await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.equal(first.error?.findings?.[0].repair.action, "review-evidence");
  updateShot(f.first.id, { prompt: "新版剧情：船票缓缓下落到箱边。" });
  const second = await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.equal(second.status, "warning"); assert.equal(calls, 2);
});

function mock(value: ReturnType<typeof answer>, wait?: Promise<void>) {
  let calls = 0;
  adapter.run = async () => { calls++; if (wait) await wait; return { ok: true, output: { kind: "text", text: JSON.stringify(value) } }; };
  return () => calls;
}

test("关键帧图片 schema 不包含提示词规则；旧机位 warning 可继续且不丢弃道具证据", async () => {
  const f = fixture(); let calls = 0;
  const camera = { ...finding("warning"), ruleId: "CAMERA_PLAN" };
  adapter.run = async (_ctx, request) => {
    calls++;
    const rules = (request.options!.codexOutputSchema as any).properties.findings.items.properties.ruleId.enum;
    assert.ok(!rules.includes("CAMERA_PLAN"));
    assert.ok(!rules.includes("DIALOGUE_TIMING"));
    assert.ok(!rules.includes("ASSET_SCOPE"));
    return { ok: true, output: { kind: "text", text: toJson(answer([observation()], { findings: [camera] })) } };
  };
  const qc = await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.equal(qc.status, "warning");
  assert.equal(qc.report?.findings?.[0].ruleId, "PRESENTATION");
  assert.equal(qc.report?.findings?.[0].sourceRuleId, "CAMERA_PLAN");
  assert.equal(qc.report?.propVisualEvidence?.observations.length, 1);
  assert.equal(calls, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});

test("原图格式错误的诊断跨超时保留，输入换版后清除；不重画、不删除证据", async () => {
  const f = fixture(); let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls === 1 || calls === 4) assert.doesNotMatch(request.prompt, /上轮原产物审核有输出格式/);
    else {
      assert.match(request.prompt, /上轮原产物审核有输出格式/);
      assert.match(request.prompt, /关键帧审核结论与结构化规则/);
    }
    if (calls === 1) return { ok: true, output: { kind: "text", text: toJson(answer([], { overall: "fail" })) } };
    if (calls === 2) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "原图重审超时", retryable: true } };
    return { ok: true, output: { kind: "text", text: toJson(answer()) } };
  };
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).error?.code, "KEYFRAME_IMAGE_QC_INVALID");
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).error?.code, "CODEX_TIMEOUT");
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "warning");
  updateShot(f.first.id, { keyframePrompt: "新版票已落到脚边" });
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "warning");
  assert.equal(calls, 4); assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; }
const started = () => new Promise<void>((done) => setImmediate(done));
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) { if (Date.now() >= deadline) assert.fail("等待审核进入模型调用超时"); await started(); }
}

test("人工道具台账与自动证据共用完整状态枚举和中文选项", () => {
  assert.deepEqual(Object.keys(PROP_STATE_LABELS).sort(), [...PROP_STATES].sort());
  assert.deepEqual(["in-container", "released", "airborne", "falling"].map((state) => PROP_STATE_LABELS[state as keyof typeof PROP_STATE_LABELS]),
    ["容器内", "刚释放", "空中", "下落中"]);
  assert.ok(PROP_STATES.every((state) => PROP_STATE_LABELS[state].trim()));
});

test("合格优选图自动建立版本绑定状态，空中船票落地不再需要视频提示词或人工先登记", async () => {
  const f = fixture();
  assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "ground-without-handoff");
  assert.deepEqual(propEvidenceAuditTargets(f.next.id).map((target) => target.assetId), [f.asset.id]);
  mock(answer([observation("in-container", "first"), observation("released", "transition-1"), observation("airborne", "transition-2"), observation()]));
  const qc = await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.equal(qc.status, "warning");
  assert.equal(qc.report?.propVisualEvidence?.assetId, f.asset.id);
  assert.equal(qc.report?.propVisualEvidence?.assetSha256, f.asset.sha256);
  assert.equal(qc.report?.propVisualEvidence?.inputSignature, qc.reviewSignature);
  assert.equal(qc.report?.propVisualEvidence?.observations.length, 4);
  assert.deepEqual(inspectPropContinuity(f.next.id), []);
  assert.deepEqual(propEvidenceAuditTargets(f.next.id), []);
  const ledger = propContinuityLedger(f.next.id).find((entry) => entry.propName === "船票")!;
  assert.equal(ledger.entries[0]?.states[3]?.source, "visual-qc");
  assert.equal(ledger.entries[0]?.states[3]?.active, true);
  // A different, unestablished prop remains blocked even when another prop has valid proof.
  updateShot(f.next.id, { videoPrompt: "凤冠突然坠地。" });
  assert.equal(inspectPropContinuity(f.next.id)[0]?.propName, "凤冠");
});

test("人工同图同格证据优先；换优选、改图片版本或改输入使旧自动证据失效", async () => {
  const f = fixture(); mock(answer()); await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.deepEqual(inspectPropContinuity(f.next.id), []);
  assert.equal(recordPreferredPropState(f.first.id, { propName: "船票", state: "absent", assetId: f.asset.id, panel: "last", note: "人工查看尾格没有船票" }).ok, true);
  assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "ground-without-handoff");
  const spec = JSON.parse(getShot(f.first.id)!.specJson); delete spec.propContinuity;
  updateShot(f.first.id, { specJson: toJson(spec) });
  assert.deepEqual(inspectPropContinuity(f.next.id), []);
  updateShot(f.first.id, { keyframePrompt: "船票状态已调整，必须重审当前输入" });
  assert.equal(getKeyframeImageQc(f.asset.id)?.status, "stale");
  assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "ground-without-handoff");
  await runKeyframeImageQc(f.first.id, f.asset.id); assert.deepEqual(inspectPropContinuity(f.next.id), []);
  run("UPDATE assets SET sha256=? WHERE id=?", "changed-image-content", f.asset.id);
  assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "ground-without-handoff");
  const replacement = createShotAsset({ dramaId: f.drama.id, shotId: f.first.id, kind: "image", mime: "image/png", path: f.asset.path, bytes: 1, sha256: "replacement" });
  selectAsset(f.first.id, replacement.id);
  assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "ground-without-handoff");
});

test("有证据的硬失败、不确定或矛盾观察均不能生成放行证据", async () => {
  for (const result of [answer([observation()], { overall: "fail", hardIssues: ["核心剧情状态缺失"], warnings: [], findings: [finding("error")] }),
    answer([observation("falling", "last", "uncertain")]),
    answer([observation(), observation("absent")]), answer([observation("held")])]) {
    const f = fixture(); mock(result);
    const qc = await runKeyframeImageQc(f.first.id, f.asset.id);
    assert.equal(qc.report?.propVisualEvidence?.observations.length ?? 0, 0);
    assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "ground-without-handoff");
    assert.deepEqual(propEvidenceAuditTargets(f.next.id), []); // No repeated audit until the model invents proof.
  }
});

test("无依据否决、结论矛盾与外部图片编号只触发原图重审，不落为内容失败", async () => {
  const hard = finding("error");
  const invalid = [
    answer([], { overall: "fail" }),
    answer([], { findings: undefined }),
    answer([], { overall: "fail", hardIssues: [hard.message], warnings: [], findings: [{ ...hard, applicability: "uncertain" }] }),
    ...["image:99", "artifact", "rubric"].map(sourceId => answer([], { overall: "fail", hardIssues: [hard.message], warnings: [],
      findings: [{ ...hard, evidence: [{ ...hard.evidence[0], sourceId }] }] })),
    answer([], { overall: "fail", hardIssues: [hard.message], warnings: [], findings: [{ ...hard, ruleId: "PRESENTATION" }] }),
  ];
  for (const result of invalid) {
    const f = fixture(); mock(result);
    const qc = await runKeyframeImageQc(f.first.id, f.asset.id);
    assert.equal(qc.status, "error");
    assert.equal(qc.error?.code, "KEYFRAME_IMAGE_QC_INVALID");
    assert.equal(qc.error?.retryable, true);
    assert.equal(qc.report?.propVisualEvidence, undefined);
    assert.deepEqual(propEvidenceAuditTargets(f.next.id).map(target => target.assetId), [f.asset.id]);
    const calls = mock(answer());
    const recovered = await runKeyframeImageQc(f.first.id, f.asset.id);
    assert.equal(recovered.status, "warning"); assert.equal(calls(), 1);
    assert.equal(recovered.report?.reviewContractVersion, "production-review-v1");
    assert.equal(recovered.report?.findings?.[0]?.ruleId, "PRESENTATION");
    assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", f.asset.id)?.selected, 1);
  }
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});

test("关键帧修复仅取有效硬问题指令；历史已完成报告不被升级强制重审", async () => {
  const f = fixture(), hard = finding("error");
  mock(answer([], { overall: "fail", hardIssues: [hard.message], warnings: [], findings: [hard], feedback: "附加凤冠并全部重画" }));
  const qc = await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.equal(qc.status, "failed");
  assert.equal(qc.report?.feedback, hard.repair.instruction);
  const legacy = { ...qc.report! }; delete legacy.findings; delete legacy.reviewContractVersion;
  run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?", toJson(legacy), f.asset.id);
  const calls = mock(answer());
  assert.deepEqual((await runKeyframeImageQc(f.first.id, f.asset.id)).report, legacy);
  assert.equal(calls(), 0);
});

test("容器内释放落地、空中/释放后落地合法；静态摆到地上或其他道具动作不能伪造转移", async () => {
  for (const state of ["in-container", "released", "airborne", "falling"]) {
    const f = fixture(); mock(answer([observation(state)])); await runKeyframeImageQc(f.first.id, f.asset.id);
    assert.deepEqual(inspectPropContinuity(f.next.id), [], state);
    if (state === "in-container") {
      updateShot(f.next.id, { keyframePanels: [{ position: "左上", role: "First", description: "船票放在地上，凤冠落地。" }] });
      assert.ok(inspectPropContinuity(f.next.id).some((finding) => finding.propName === "船票"));
    }
  }
});

test("新场景不继承地上道具约束，但新场景无来源凤冠坠落仍须有本镜视觉来源", async () => {
  const f = fixture();
  setSceneRelation(f.next.id, "new-scene", "第二日另一处独立场景");
  assert.deepEqual(inspectPropContinuity(f.next.id), []);
  updateShot(f.next.id, { videoPrompt: "凤冠突然坠地。" });
  assert.equal(inspectPropContinuity(f.next.id)[0]?.kind, "fall-without-origin");
  const samePlace = fixture();
  updateShot(samePlace.next.id, { specJson: toJson({ firstFrame: "次日，广场船票放在地上", lastFrame: "广场居民捡票" }) });
  assert.deepEqual(inspectPropContinuity(samePlace.next.id), []);
  const boundary = fixture();
  updateShot(boundary.first.id, { videoPrompt: "凤冠突然坠地。" });
  updateShot(boundary.next.id, { keyframePanels: [{ position: "左上", role: "First", description: "凤冠落在地上。" }] });
  setSceneRelation(boundary.next.id, "new-scene", "新时空可独立陈设凤冠");
  assert.deepEqual(inspectPropContinuity(boundary.first.id)[0]?.dependentShotIds, []);
  assert.ok(planPropRemoval(boundary.first.id, "凤冠")?.changes.every((change) => change.shotId === boundary.first.id));
});

test("本镜已经画出凭空下落的凤冠，不能反向作为自己的来源证据", async () => {
  const f = fixture();
  updateShot(f.first.id, { prompt: "凤冠下落。", videoPrompt: "凤冠突然坠地。" });
  mock(answer([observation("airborne", "first", "clear", "凤冠"), observation("falling", "transition-1", "clear", "凤冠")]));
  await runKeyframeImageQc(f.first.id, f.asset.id);
  assert.equal(inspectPropContinuity(f.first.id)[0]?.kind, "fall-without-origin");
  assert.equal(inspectPropContinuity(f.first.id)[0]?.propName, "凤冠");
});

test("漏回道具观察属于技术结构错误，不伪造已完成空证据；只对原图补审", async () => {
  const f = fixture(); mock(answer([], { propStates: undefined }));
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).error?.code, "KEYFRAME_IMAGE_QC_INVALID");
  assert.deepEqual(propEvidenceAuditTargets(f.next.id).map((target) => target.assetId), [f.asset.id]);
  mock(answer()); assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "warning");
  assert.deepEqual(inspectPropContinuity(f.next.id), []);
});

test("另一活进程持有同图审核时，租约过时也不抢占或在启动恢复中打断", async () => {
  const f = fixture(), at = nowIso();
  providerProcessToken();
  run("INSERT OR REPLACE INTO provider_process_owners(process_id,process_token,registered_at) VALUES (?,?,?)", process.ppid, "live-foreign-token", Date.now());
  const execution = { owner: "foreign-owner", inputSignature: keyframeContinuitySignature(f.first.id, f.asset.id),
    processId: process.ppid, processToken: "live-foreign-token", expiresAt: new Date(0).toISOString() };
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,created_at,updated_at) VALUES (?,?,'running',?,?,?)`,
    f.asset.id, f.first.id, toJson({ _execution: execution }), at, at);
  const calls = mock(answer());
  assert.equal(recoverInterruptedKeyframeImageQcs(), 0);
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id, { force: true })).status, "running");
  assert.equal(calls(), 0);
  // A different runtime now owns the same PID: an old token must not keep the row running forever.
  run("UPDATE provider_process_owners SET process_token=? WHERE process_id=?", "recycled-foreign-token", process.ppid);
  assert.equal(recoverInterruptedKeyframeImageQcs(), 1);
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "warning");
  run("DELETE FROM provider_process_owners WHERE process_id=?", process.ppid);
});

test("旧版只有 PID 的过期审核不会被复用 PID 永久阻塞", () => {
  const f = fixture(), at = nowIso();
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,created_at,updated_at) VALUES (?,?,'running',?,?,?)`,
    f.asset.id, f.first.id, toJson({ _execution: { owner: "legacy", processId: process.ppid, expiresAt: new Date(0).toISOString() } }), at, at);
  assert.equal(recoverInterruptedKeyframeImageQcs(), 1);
  assert.equal(getKeyframeImageQc(f.asset.id)?.error?.code, "KEYFRAME_IMAGE_QC_INTERRUPTED");
});

test("关键帧复核进程实际退出后仍接回待核事项；恢复不新建或选择图片", async () => {
  const f = fixture(), instruction = "复核船票是否实际脱离箱口";
  const pending = { ...finding("error"), repair: { action: "review-evidence", instruction } };
  mock(answer([], { overall: "fail", hardIssues: [pending.message], warnings: [], feedback: instruction, findings: [pending] }));
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).error?.code, "REVIEW_EVIDENCE_REQUIRED");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../workflow/fixtures/review-context-crash.mjs", import.meta.url)),
    JSON.stringify({ mode: "keyframe", shotId: f.first.id, assetId: f.asset.id, expectedInstruction: instruction })],
    { env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill(), 15_000);
  const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }).finally(() => clearTimeout(timer));
  assert.equal(exit, 77, output); assert.match(output, /review-followup-restored/);
  assert.equal(getKeyframeImageQc(f.asset.id)?.status, "running");
  assert.equal(recoverInterruptedKeyframeImageQcs(), 1);
  adapter.run = async (_ctx, request) => {
    assert.ok(request.prompt.includes(instruction)); return { ok: true, output: { kind: "text", text: toJson(answer()) } };
  };
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "warning");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});

test("同候选并发人工/自动复核只调用一次；不新增或优选生图任务", async () => {
  const f = fixture(), gate = deferred(); const calls = mock(answer(), gate.promise);
  const before = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
  const first = runKeyframeImageQc(f.first.id, f.asset.id, { force: true });
  const second = runKeyframeImageQc(f.first.id, f.asset.id, { force: true });
  await assert.rejects(runKeyframeImageQc(f.next.id, f.asset.id), /图片或分镜不存在/u);
  await until(() => calls() === 1); assert.equal(getKeyframeImageQc(f.asset.id)?.status, "running");
  assert.equal(recoverInterruptedKeyframeImageQcs(), 0); // An active local owner is not an orphan.
  gate.resolve(); const results = await Promise.all([first, second]);
  assert.equal(results[0].status, "warning"); assert.deepEqual(results[0], results[1]);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, before);
});

test("审核中输入换版丢弃旧结论；owner 被替换时晚到结果不能覆盖新 owner", async () => {
  const f = fixture(), gate = deferred(); const calls = mock(answer(), gate.promise);
  const audit = runKeyframeImageQc(f.first.id, f.asset.id); await until(() => calls() === 1);
  updateShot(f.first.id, { prompt: "居民关上箱子，船票已经不在空中。" });
  gate.resolve(); const stale = await audit;
  assert.equal(stale.error?.code, "KEYFRAME_IMAGE_QC_INPUT_CHANGED");
  assert.equal(stale.report?.propVisualEvidence, undefined);
  const nextGate = deferred(); const nextCalls = mock(answer(), nextGate.promise);
  const oldOwner = runKeyframeImageQc(f.first.id, f.asset.id, { force: true }); await until(() => nextCalls() === 1);
  const row = get<{ report_json: string }>("SELECT report_json FROM keyframe_image_qc WHERE asset_id=?", f.asset.id)!;
  const replacement = JSON.parse(row.report_json); replacement._execution.owner = "new-owner";
  run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?", toJson(replacement), f.asset.id);
  nextGate.resolve(); assert.equal((await oldOwner).status, "running");
  assert.equal(JSON.parse(get<{ report_json: string }>("SELECT report_json FROM keyframe_image_qc WHERE asset_id=?", f.asset.id)!.report_json)._execution.owner, "new-owner");
  assert.equal(recoverInterruptedKeyframeImageQcs(), 1);
});

test("启动恢复遗留 running，重审原候选；技术失败不改画面或调用生成", async () => {
  const f = fixture(), at = nowIso();
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,created_at,updated_at) VALUES (?,?,'running','{}',?,?)`, f.asset.id, f.first.id, at, at);
  assert.equal(recoverInterruptedKeyframeImageQcs(), 1);
  assert.equal(getKeyframeImageQc(f.asset.id)?.error?.code, "KEYFRAME_IMAGE_QC_INTERRUPTED");
  adapter.run = async () => ({ ok: false, error: { code: "CODEX_TIMEOUT", message: "模拟审核超时" } });
  assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).error?.code, "CODEX_TIMEOUT");
  mock(answer()); assert.equal((await runKeyframeImageQc(f.first.id, f.asset.id)).status, "warning");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
  assert.ok(keyframeContinuitySignature(f.first.id, f.asset.id));
});

test("单张参考联系表可异步合成；损坏参考作为技术失败，不删除证据后假审核通过", async () => {
  for (const broken of [false, true]) {
    const f = fixture(), jobId = newId("job"), at = nowIso();
    const reference = join(directory, `${newId("reference")}.png`);
    if (broken) writeFileSync(reference, "broken-image"); else copyFileSync(f.asset.path, reference);
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES (?,?,'image','fixture','{}','shot',?,?,'succeeded',?)`, jobId, f.drama.id, f.first.id,
      toJson({ prompt: "参考图", referenceImages: [{ role: "prop", title: "船票", path: reference }] }), at);
    run("UPDATE assets SET job_id=? WHERE id=?", jobId, f.asset.id);
    const calls = mock(answer()); let pulses = 0;
    const timer = setInterval(() => pulses++, 5);
    try {
      const result = await runKeyframeImageQc(f.first.id, f.asset.id);
      if (broken) { assert.equal(result.error?.code, "KEYFRAME_QC_REFERENCE_PREPARATION_FAILED"); assert.equal(calls(), 0); }
      else { assert.equal(result.status, "warning"); assert.equal(calls(), 1); }
      assert.ok(pulses > 0, "参考图联系表不能阻塞主线程");
      assert.equal(getKeyframeImageQc(f.asset.id)?.references.length, 1);
    } finally { clearInterval(timer); }
  }
});
