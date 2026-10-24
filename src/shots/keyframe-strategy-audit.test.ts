import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StrategyAuditInput } from "./keyframe-strategy-audit.ts";
import { strategyReport } from "./fixtures/strategy-audit.ts";
const directory = mkdtempSync(join(tmpdir(), "starforge-strategy-audit-"));
process.env.KERNEL_DATA_DIR = directory;
const { parseStrategyAudit, strategyAuditRequest, strategyAuditSnapshot, legacyStrategyAuditInput } = await import("./keyframe-strategy-audit.ts");
const { db } = await import("../db.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const input: StrategyAuditInput = { confirmed: "通风口逐格关闭，末格保持关闭", before: ["终端独占画面"],
  after: ["斜侧中景，终端与完全关闭的风口同框"], references: "已有客舱参考", issues: [{ id: "F1", description: "末格风口不可辨" }] };
test("完整生图正文为逐字证据来源，共同约束不必每格重复，旧格式仍可精确恢复",()=>{
  const full={...input,beforePrompt:"原四格正文",afterPrompt:"四格保持固定折痕和右下缺角"};
  const req=strategyAuditRequest(full);
  assert.equal(req.options?.strategyAuditVersion,"keyframe-strategy-audit-v2");
  assert.match(req.prompt,/after:prompt/u);
  const report=strategyReport(full);
  report.changes[0]!.after={source:"after:prompt",quote:"固定折痕和右下缺角"};
  assert.equal(parseStrategyAudit(JSON.stringify(report),full).verdict,"changed");
  report.changes[0]!.after.quote="不存在的缺角描述";
  assert.throws(()=>parseStrategyAudit(JSON.stringify(report),full));
  const old={...input,before:["前1","前2","前3","前4"],after:["后1","后2","后3","后4"]};
  assert.deepEqual(legacyStrategyAuditInput(strategyAuditRequest(old)),old);
  assert.equal(legacyStrategyAuditInput(req),undefined);
  const four={...old,beforePrompt:"当前完整正文",afterPrompt:"重写正文"};
  const sealed=strategyAuditRequest(four);
  assert.deepEqual(strategyAuditSnapshot(sealed),four);
  assert.equal(strategyAuditSnapshot({...sealed,prompt:sealed.prompt+"外来内容"}),undefined);
  assert.equal(strategyAuditSnapshot(strategyAuditRequest(old)),undefined);
});
test("独立策略请求要求逐义比较，不把同义词或自夸当作改变，不自动回写", () => {
  const request = strategyAuditRequest(input);
  for (const text of ["换同义词", "不生成新剧情", "before:1", "after:1", "末格风口不可辨", "已有客舱参考"]) assert.ok(request.prompt.includes(text));
  assert.equal(request.options?.autoApplyPrompt, false);
  assert.equal(request.options?.taskRole, "keyframe-strategy-audit");
  for (const verdict of ["changed", "equivalent", "conflict", "uncertain"] as const)
    assert.equal(parseStrategyAudit(JSON.stringify(strategyReport(input, verdict)), input).verdict, verdict);
});
test("变化结论必须覆盖原问题且不违反剧情，伪造引用或自相矛盾作为技术异常", () => {
  const valid = strategyReport(input);
  const bad = [
    { ...valid, changes: [] },
    { ...valid, coverage: [] },
    { ...valid, invariants: valid.invariants.slice(0, 2) },
    { ...valid, invariants: valid.invariants.map(i => ({ ...i, status: "uncertain" })) },
    { ...valid, invariants: valid.invariants.map(i => ({ ...i, evidence: i.evidence.slice(1) })) },
    { ...valid, changes: [{ ...valid.changes[0], after: { source: "after:9", quote: "凭空引用" } }] },
    { ...valid, changes: [{ ...valid.changes[0], issueIds: ["F2"] }] },
    { ...valid, coverage: [{ ...valid.coverage[0], status: "unaddressed" }] },
    { ...valid, verdict: "equivalent" },
    { ...valid, verdict: "conflict" },
  ];
  for (const report of bad) assert.throws(() => parseStrategyAudit(JSON.stringify(report), input), /重规划对照报告无效/);
  assert.throws(() => parseStrategyAudit("truncated {", input));
});
test("同义改写的独立否决保留为 equivalent，相同引文不能伪造通过", () => {
  const synonyms = { ...input, before: ["终端独占画面"], after: ["画面中只看见终端"] };
  assert.equal(parseStrategyAudit(JSON.stringify(strategyReport(synonyms, "equivalent")), synonyms).verdict, "equivalent");
  const identical = { ...input, before: ["终端，独占画面。"], after: ["终端独占画面"] };
  assert.throws(() => parseStrategyAudit(JSON.stringify(strategyReport(identical)), identical), /相同引文/);
});

test("否决报告的无关附带变化允许空问题对应，仍核对逐字证据且不能伪造通过",()=>{
  for(const verdict of ["uncertain","conflict"] as const){
    const report=strategyReport(input,verdict);report.changes[0]!.issueIds=[];
    assert.equal(parseStrategyAudit(JSON.stringify(report),input).verdict,verdict);
    report.changes[0]!.after.quote="凭空的附带变化";
    assert.throws(()=>parseStrategyAudit(JSON.stringify(report),input),/原文不匹配/);
  }
  const approved=strategyReport(input);approved.changes[0]!.issueIds=[];
  assert.throws(()=>parseStrategyAudit(JSON.stringify(approved),input),/变化没有对应原问题/);
  const fabricated=strategyReport(input,"uncertain");fabricated.changes[0]!.issueIds=["虚构问题"];
  assert.throws(()=>parseStrategyAudit(JSON.stringify(fabricated),input),/变化没有对应原问题/);
});

test("SH006 否决引用确认剧情或附件约束时按真实结论处理；不能用约束自证新方案通过",()=>{
  for(const verdict of ["conflict","uncertain"] as const)for(const source of ["confirmed","references"] as const){
    const report=strategyReport(input,verdict);
    report.changes[0]!.before={source,quote:input[source]};
    assert.equal(parseStrategyAudit(JSON.stringify(report),input).verdict,verdict);
    report.changes[0]!.before.quote="虚构的原约束";
    assert.throws(()=>parseStrategyAudit(JSON.stringify(report),input),/原文不匹配/);
  }
  const pass=strategyReport(input);pass.changes[0]!.before={source:"confirmed",quote:input.confirmed};
  assert.throws(()=>parseStrategyAudit(JSON.stringify(pass),input),/变化前来源/);
});
