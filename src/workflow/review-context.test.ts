import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-review-context-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run } = await import("../db.ts");
const { upsertProfile, getProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { runAutoReview } = await import("./auto-review.ts");
const { claimReviewContext, settleReviewContext, autoReviewInputSignature, reviewContextKey } = await import("./review-context.ts");
const { withJobBusinessOwner } = await import("../engine/job-business-owner.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
import type { AutoReviewInput } from "./auto-review.ts";
import type { ReviewFinding } from "./review-rules.ts";
const adapter = getAdapter("codex-agent")!, original = adapter.run;
upsertProfile({ id: "review-context-codex", label: "隔离复核", capability: "text", adapter: "codex-agent", config: { timeoutMs: 3000 } });
const finding: ReviewFinding = { ruleId: "IDENTITY", applicability: "applicable", condition: "设定为固定银饰", severity: "error",
  message: "需核对耳侧饰物", evidence: [{ sourceId: "artifact", location: "耳侧描述", observation: "银色饰物" }],
  expected: "固定银饰", repair: { action: "review-evidence", instruction: "核对耳侧固定银饰" } };
const pending = { status: "fail", score: 40, issues: [finding.message], warnings: [], feedback: finding.repair.instruction, findings: [finding] };
const pass = { status: "pass", score: 95, issues: [], warnings: [], feedback: "", findings: [] };
const reply = (value: unknown) => ({ ok: true as const, output: { kind: "text" as const, text: JSON.stringify(value) } });
let sequence = 0;
function input(): AutoReviewInput { return { kind: "asset-brief", profileId: "review-context-codex", content: "固定银色耳饰",
  rubric: "固定身份", scope: { targetType: "asset-item", targetId: `asset-${++sequence}` } }; }
afterEach(() => { adapter.run = original; });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("同步资产审核保留待核事项跨技术超时，通过后清除；不创建生图任务", async () => {
  const f = input(); let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls === 1 || calls === 4) assert.doesNotMatch(request.prompt, /上轮审核要求复核原产物证据/);
    else assert.match(request.prompt, /核对耳侧固定银饰/);
    if (calls === 2) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "故障注入", retryable: true } };
    return reply(calls === 1 ? pending : pass);
  };
  assert.equal((await runAutoReview(f)).errorCode, "REVIEW_EVIDENCE_REQUIRED");
  assert.equal((await runAutoReview(f)).errorCode, "CODEX_TIMEOUT");
  assert.equal((await runAutoReview(f)).status, "pass");
  assert.equal((await runAutoReview(f)).status, "pass");
  assert.equal(calls, 4);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});

test("同业务同输入并发复核共享一次调用，不互相判作过期", async () => {
  const f = input(); let calls = 0;
  adapter.run = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 30)); return reply(pass); };
  const results = await Promise.all([runAutoReview(f), runAutoReview({ ...f }), runAutoReview({ ...f })]);
  assert.ok(results.every(result => result.status === "pass")); assert.equal(calls, 1);
});

test("格式诊断持久传入原产物下一轮，跨超时保留，通过清除且不转为改稿反馈", async () => {
  const f = input(); let calls = 0;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls === 1 || calls === 4) assert.doesNotMatch(request.prompt, /上轮原产物审核有输出格式/);
    else {
      assert.match(request.prompt, /上轮原产物审核有输出格式/);
      assert.match(request.prompt, /审核规则不存在或不适用于当前产物：CAMERA_PLAN/);
      assert.match(request.prompt, /不是剧情、修图或重生成要求/);
    }
    if (calls === 1) return reply({ ...pass, warnings: ["机位可改善"], findings: [{ ...finding,
      ruleId: "CAMERA_PLAN", severity: "warning", message: "机位可改善" }] });
    if (calls === 2) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "测试超时", retryable: true } };
    return reply(pass);
  };
  assert.equal((await runAutoReview(f)).errorCode, "AUTO_REVIEW_INVALID_OUTPUT");
  assert.equal((await runAutoReview(f)).errorCode, "CODEX_TIMEOUT");
  const recovered = await runAutoReview(f);
  assert.equal(recovered.status, "pass"); assert.equal(recovered.feedback, "");
  assert.equal((await runAutoReview(f)).status, "pass"); assert.equal(calls, 4);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});

test("格式诊断在换输入或迟到旧执行后不能污染新版；兼容原数组待核上下文", async () => {
  const f = input(), sig = await autoReviewInputSignature(f, getProfile(f.profileId));
  const old = claimReviewContext(f, sig);
  assert.equal(settleReviewContext(old, [finding], true, "旧结构诊断"), true);
  const restored = claimReviewContext(f, sig);
  assert.equal(restored.outputCorrection, "旧结构诊断");
  assert.deepEqual(restored.findings, [finding]);
  const revised = { ...f, content: "确认新身份" };
  const fresh = claimReviewContext(revised, await autoReviewInputSignature(revised, getProfile(f.profileId)));
  assert.equal(fresh.outputCorrection, undefined); assert.equal(fresh.findings, undefined);
  assert.equal(settleReviewContext(restored, [finding], true, "迟到诊断"), false);
  assert.equal(settleReviewContext(fresh, undefined, false), true);
  assert.equal(claimReviewContext(revised, fresh.inputSignature).outputCorrection, undefined);
});

test("同目标换输入或组合不灌旧事项，不同目标不串用；图片原地换版亦失效", async () => {
  for (const change of ["content", "profile", "target", "file"] as const) {
    const f = input(), path = join(directory, `${f.scope!.targetId}.png`);
    if (change === "file") { writeFileSync(path, "original-evidence"); f.imagePaths = [path]; }
    adapter.run = async () => reply(pending);
    assert.equal((await runAutoReview(f)).errorCode, "REVIEW_EVIDENCE_REQUIRED");
    if (change === "content") f.content = "已确认改戴金饰";
    if (change === "target") f.scope!.targetId += "-other";
    if (change === "profile") upsertProfile({ ...getProfile(f.profileId)!, config: { timeoutMs: 4000, reasoningEffort: "high" } });
    if (change === "file") writeFileSync(path, "replaced-evidence-with-new-size");
    adapter.run = async (_ctx, request) => { assert.doesNotMatch(request.prompt, /上轮审核要求复核原产物证据/); return reply(pass); };
    assert.equal((await runAutoReview(f)).status, "pass");
  }
});

test("并发新输入已经通过时，迟到的旧失败不得回写或重新建立复核事项", async () => {
  const f = input(); let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { finish = resolve; });
  adapter.run = async () => { entered(); await wait; return reply(pending); };
  const old = runAutoReview(f);
  await started;
  // Claim and settle a newer input, as a second audit worker would.
  const revised = { ...f, content: "已确认不同设定" };
  const fresh = claimReviewContext(revised, await autoReviewInputSignature(revised, getProfile(f.profileId)));
  assert.equal(settleReviewContext(fresh, undefined, false), true);
  finish();
  assert.equal((await old).errorCode, "AUTO_REVIEW_INPUT_CHANGED");
  assert.equal(get<{ findings_json: string | null }>("SELECT findings_json FROM workflow_review_contexts WHERE scope_key=?", fresh.scopeKey)?.findings_json, null);
});

test("同输入中途改参考文件时不接纳旧通过；失效所属流水线不启动审核", async () => {
  const f = input(), path = join(directory, "change-during-review.png");
  writeFileSync(path, "before"); f.imagePaths = [path];
  adapter.run = async () => { writeFileSync(path, "changed-while-reviewing"); return reply(pass); };
  assert.equal((await runAutoReview(f)).errorCode, "AUTO_REVIEW_INPUT_CHANGED");
  const owner = { pipelineId: "missing-owner", runId: "ended" };
  adapter.run = async () => { assert.fail("inactive owner must not invoke"); };
  const before = get<{ n: number }>("SELECT total_changes() n")!.n;
  const result = await withJobBusinessOwner(owner, () => runAutoReview(input()));
  assert.equal(result.errorCode, "AUTO_REVIEW_OWNER_INACTIVE");
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, before);
});

test("实际所属流水线审核中暂停或取消，迟到结果不写回待核事项", async () => {
  for (const status of ["paused", "cancelled"]) {
    const drama = createDrama({ title: `复核中${status}` }), episode = createEpisode({ dramaId: drama.id, title: "E01" });
    startEpisodePipeline(episode.id, { resplitPolicy: "continue" });
    const row = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", episode.id)!;
    const owner = { pipelineId: row.id, runId: row.run_id }, f = input();
    const signature = await autoReviewInputSignature(f, getProfile(f.profileId));
    const key = withJobBusinessOwner(owner, () => reviewContextKey(f, signature));
    adapter.run = async () => { run("UPDATE episode_pipelines SET status=? WHERE id=?", status, row.id); return reply(pending); };
    const result = await withJobBusinessOwner(owner, () => runAutoReview(f));
    assert.equal(result.errorCode, "AUTO_REVIEW_INPUT_CHANGED");
    assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id=?", row.id)?.status, status);
    assert.equal(get<{ findings_json: string | null }>("SELECT findings_json FROM workflow_review_contexts WHERE scope_key=?", key)?.findings_json, null);
  }
});

test("独立审核进程 exit(77) 后待核事项仍存，原输入接回重审而非改稿生图", async () => {
  const f = input();
  adapter.run = async () => reply(pending);
  assert.equal((await runAutoReview(f)).errorCode, "REVIEW_EVIDENCE_REQUIRED");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/review-context-crash.mjs", import.meta.url)), JSON.stringify(f)],
    { env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill(), 15_000);
  const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }).finally(() => clearTimeout(timer));
  assert.equal(exit, 77, output); assert.match(output, /review-followup-restored/);
  adapter.run = async (_ctx, request) => { assert.match(request.prompt, /核对耳侧固定银饰/); return reply(pass); };
  assert.equal((await runAutoReview(f)).status, "pass");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});

test("独立审核进程崩溃后格式诊断与待核证据同时接回，成功后清除且不生图", async () => {
  const f = input(), signature = await autoReviewInputSignature(f, getProfile(f.profileId));
  const claim = claimReviewContext(f, signature);
  assert.equal(settleReviewContext(claim, [finding], true, "格式错误诊断：不能使用 CAMERA_PLAN"), true);
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/review-context-crash.mjs", import.meta.url)),
    JSON.stringify({ ...f, expectedInstruction: "格式错误诊断：不能使用 CAMERA_PLAN" })],
    { env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill(), 15_000);
  const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }).finally(() => clearTimeout(timer));
  assert.equal(exit, 77, output); assert.match(output, /review-followup-restored/);
  adapter.run = async (_ctx, request) => {
    assert.match(request.prompt, /格式错误诊断：不能使用 CAMERA_PLAN/);
    assert.match(request.prompt, /核对耳侧固定银饰/);
    assert.match(request.prompt, /不是剧情、修图或重生成要求/);
    return reply(pass);
  };
  assert.equal((await runAutoReview(f)).status, "pass");
  const restored = claimReviewContext(f, signature);
  assert.equal(restored.findings, undefined); assert.equal(restored.outputCorrection, undefined);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
});
