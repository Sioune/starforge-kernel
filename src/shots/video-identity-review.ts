import { parseReviewFindings, reviewFindingSummary, assertEvidenceResolved, type ReviewFinding } from "../workflow/review-rules.ts";
import type { VideoIdentityQcCharacter, VideoIdentityQcReport } from "./video-identity-qc.ts";

/** Validate fresh responses only. Completed legacy reports retain their original contract. */
export function parseVideoIdentityReview(value: unknown, names: string[], imageCount: number): Pick<VideoIdentityQcReport,
  "overall" | "summary" | "characters" | "findings"> {
  if (!value || typeof value !== "object") throw new Error("身份 QC 没有返回对象");
  const raw = value as Record<string, unknown>;
  if (!["pass", "fail", "inconclusive"].includes(String(raw.overall)) || typeof raw.summary !== "string" || !raw.summary.trim()
    || !Array.isArray(raw.characters) || raw.characters.length !== names.length || !names.length)
    throw new Error("身份 QC 缺少总评或正式角色，不能以空角色列表通过");
  const remaining = new Set(names);
  const findings: ReviewFinding[] = [];
  const characters = raw.characters.map((entry): VideoIdentityQcCharacter => {
    if (!entry || typeof entry !== "object") throw new Error("身份 QC 角色结构不完整");
    const c = entry as VideoIdentityQcCharacter;
    if (typeof c.name !== "string" || !remaining.delete(c.name.trim())
      || !["pass", "fail", "inconclusive"].includes(c.status)
      || !Array.isArray(c.visibleSamples) || !c.visibleSamples.every(sample => /^S[1-5]$/u.test(sample))
      || new Set(c.visibleSamples).size !== c.visibleSamples.length
      || ![c.genderConsistent, c.identityConsistent, c.duplicateFree].every(v => v === true || v === false || v === null)
      || typeof c.evidence !== "string" || !c.evidence.trim()
      || !Array.isArray(c.issues) || !c.issues.every(issue => typeof issue === "string"))
      throw new Error("身份 QC 角色、抽帧编号或逐项判定无效");
    const characterFindings = parseReviewFindings(c.findings, { kind: "video-image", imageCount });
    if (characterFindings.some(f => f.ruleId !== "IDENTITY"))
      throw new Error("人物身份专项审核不得引入无关剧情、画质或摄影门禁");
    const summary = reviewFindingSummary(characterFindings);
    if (JSON.stringify(c.issues.map(x => x.trim()).filter(Boolean)) !== JSON.stringify([...summary.issues, ...summary.warnings]))
      throw new Error("身份问题摘要与结构化证据矛盾");
    const hard = characterFindings.filter(f => f.severity === "error");
    if (hard.some(f => !f.evidence.some(e => e.sourceId === "image:1"
      && c.visibleSamples.some(sample => new RegExp(`\\b${sample}\\b`, "u").test(e.location)))))
      throw new Error("身份硬错误必须定位到实际视频联系表中的可见采样格");
    const contradicted = [c.genderConsistent, c.identityConsistent, c.duplicateFree].includes(false);
    if (c.status === "fail" && (!hard.length || !contradicted || !c.visibleSamples.length)
      || c.status !== "fail" && (hard.length > 0 || contradicted))
      throw new Error("角色失败结论与身份反证不一致");
    if (c.status === "pass" && (!c.visibleSamples.length || c.identityConsistent !== true || c.duplicateFree !== true))
      throw new Error("角色通过必须有可见样本和身份一致、无分身的确认");
    if (c.status === "inconclusive" && !characterFindings.some(f => f.severity === "warning" && f.applicability === "uncertain"))
      throw new Error("不可核验的角色必须明确记录证据不足提醒");
    findings.push(...characterFindings);
    return { name: c.name.trim(), status: c.status, visibleSamples: c.visibleSamples,
      genderConsistent: c.genderConsistent, identityConsistent: c.identityConsistent, duplicateFree: c.duplicateFree,
      evidence: c.evidence.trim(), issues: [...summary.issues, ...summary.warnings], findings: characterFindings };
  });
  if (remaining.size) throw new Error("身份 QC 漏掉正式角色");
  const overall = characters.some(c => c.status === "fail") ? "fail"
    : characters.some(c => c.status === "pass") ? "pass" : "inconclusive";
  if (overall !== raw.overall) throw new Error("身份 QC 总评与逐角色证据矛盾；只重审原视频");
  assertEvidenceResolved(findings);
  return { overall, summary: raw.summary.trim(), characters, findings };
}
