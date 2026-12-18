/** Shared production/review policy. Model findings cannot add new hard gates. */
export const REVIEW_CONTRACT_VERSION = "production-review-v1";
export type ReviewKind = "asset-brief" | "asset-image" | "keyframe-prompt" | "keyframe-image" | "video-prompt" | "video-image";
type Rule = { id: string; kinds: readonly ReviewKind[]; severity: "error" | "warning"; condition: string; requirement: string };
const allKinds: ReviewKind[] = ["asset-brief", "asset-image", "keyframe-prompt", "keyframe-image", "video-prompt", "video-image"];
export const REVIEW_RULES: readonly Rule[] = [
  { id: "IDENTITY", kinds: allKinds, severity: "error", condition: "已提供可核对的确认身份或明确人物数量",
    requirement: "不得与确认的人物身份、性别、人数明确冲突或复制主体；不可见或未提供的细节不能推断失败" },
  { id: "STORY_STATE", kinds: ["keyframe-prompt", "keyframe-image", "video-prompt", "video-image"], severity: "error", condition: "已确认的本镜核心剧情状态在该产物中应当表达",
    requirement: "核心状态不得缺失、反转或凭空新增；不要求关键帧成为逐帧动画" },
  { id: "ASSET_FORM", kinds: allKinds, severity: "error", condition: "已明确指定形制、材质、相对尺寸或服装且有可比较证据",
    requirement: "不得明确违背已确认资产属性；未规定绝对尺寸不能新增厘米要求，视频正文不必复述参考图外貌" },
  { id: "CONTINUITY", kinds: ["keyframe-prompt", "keyframe-image", "video-prompt", "video-image"], severity: "error", condition: "同一时空公共实体有已确认前后状态或可读的对照图",
    requirement: "不得无剧情依据改变公共实体身份、服装或道具状态；同一连续场景段的主要建筑、门窗及固定陈设空间关系不得无依据突变。正常透视、视差、遮挡、环境运动及确认切场不算漂移；纹理、细小装饰或证据不足只能提醒。新时空不继承临时状态" },
  { id: "KEYFRAME_LAYOUT", kinds: ["keyframe-prompt", "keyframe-image"], severity: "error", condition: "本次要求固定2×2四宫格总图",
    requirement: "左上First、右上过渡1、左下过渡2、右下Last；合法细分隔线不能判为非法拼贴" },
  { id: "UNWANTED_TEXT", kinds: ["asset-image", "keyframe-image", "video-image"], severity: "error", condition: "实际图像出现剧情无关文字、水印、说明标签，且不是已确认剧情道具文本",
    requirement: "不得附加无关字幕、水印和四格说明标签；不得把合法剧情界面文字一律禁止" },
  { id: "DIALOGUE_TIMING", kinds: ["video-prompt"], severity: "error", condition: "确认分镜提供逐字对白、旁白或时间段",
    requirement: "不得擅自漏写、重复、改写台词或改变原时间段；四格不要求等长，正文须保持自然连续动作" },
  { id: "CAMERA_PLAN", kinds: ["keyframe-prompt", "video-prompt"], severity: "error", condition: "确认分镜明确指定起幅、机位、切换或镜头方向",
    requirement: "不得改掉确认机位或凭空增加切镜；审核也不得要求用新的摄影偏好替代原方案" },
  { id: "ASSET_SCOPE", kinds: ["asset-brief", "asset-image"], severity: "error", condition: "本条目类型及其生成/审核契约已明确",
    requirement: "仅按本条目范围审核：面部锚点不要求全身，场景不套人物标准，视觉母系统不要求先有另一份母系统" },
  { id: "PROJECT_STYLE", kinds: allKinds, severity: "error", condition: "已确认项目风格且存在明确冲突证据",
    requirement: "不得明确违背项目视觉约定；未确认的风格提案不能作为硬门禁，视频正文省略风格复述不算失败" },
  { id: "PRESENTATION", kinds: allKinds, severity: "warning", condition: "核心剧情与实体已成立，仅表达、构图或节奏仍可优化",
    requirement: "轻微机位、手势、措辞与美学偏好仅提醒，不得阻断生产或据此重生成" },
];
export const REPAIR_ACTIONS = ["rewrite-prompt", "replan-shot", "correct-asset", "review-evidence"] as const;
export const REVIEW_EVIDENCE_REQUIRED = "REVIEW_EVIDENCE_REQUIRED";
export type ReviewFinding = {
  ruleId: string; applicability: "applicable" | "uncertain" | "not-applicable";
  /** Backend-only trace for a recognized legacy non-blocking rule spelling. */
  sourceRuleId?: string;
  condition: string; severity: "error" | "warning" | "info"; message: string;
  evidence: Array<{ sourceId: string; location: string; observation: string }>;
  expected: string; repair: { action: typeof REPAIR_ACTIONS[number]; instruction: string };
};

/** A request to verify evidence is not a confirmed defect or permission to regenerate. */
export function needsEvidenceReview(findings: ReviewFinding[] | undefined): boolean {
  return Boolean(findings?.some(f => f.severity === "error" && f.applicability === "applicable"
    && f.repair?.action === "review-evidence"));
}

export function evidenceReviewContext(findings: ReviewFinding[] | undefined): string {
  if (!needsEvidenceReview(findings)) return "";
  return ["上轮审核要求复核原产物证据；这不是已确认的画面缺陷，也不是修改剧情或重新生成指令。",
    ...findings!.filter(f => f.severity === "error").map(f =>
      `[${f.ruleId}] ${f.message}\n待核证据：${f.evidence.map(e => `${e.sourceId} ${e.location}：${e.observation}`).join("；")}\n核对要求：${f.repair.instruction}；期望：${f.expected}`),
    "请依据本次实际原图/原文及参考逐项复核，不照抄上轮结论。确认缺陷才给具体修复动作；仍无法证明的非必需细节记 warning，不得编造证据或假通过。",
  ].join("\n");
}

export class ReviewEvidenceRequired extends Error {
  readonly code = REVIEW_EVIDENCE_REQUIRED;
  readonly findings: ReviewFinding[];
  constructor(findings: ReviewFinding[]) {
    super(evidenceReviewContext(findings));
    this.name = "ReviewEvidenceRequired";
    this.findings = findings;
  }
}

export function assertEvidenceResolved(findings: ReviewFinding[]): void {
  if (needsEvidenceReview(findings)) throw new ReviewEvidenceRequired(findings);
}
export const REVIEW_FINDINGS_SCHEMA = {
  type: "array", items: { type: "object", additionalProperties: false,
    required: ["ruleId", "applicability", "condition", "severity", "message", "evidence", "expected", "repair"],
    properties: {
      ruleId: { type: "string", enum: REVIEW_RULES.map(rule => rule.id) },
      applicability: { type: "string", enum: ["applicable", "uncertain", "not-applicable"] },
      condition: { type: "string" }, severity: { type: "string", enum: ["error", "warning", "info"] }, message: { type: "string" },
      evidence: { type: "array", items: { type: "object", additionalProperties: false,
        required: ["sourceId", "location", "observation"], properties: {
          sourceId: { type: "string" }, location: { type: "string" }, observation: { type: "string" },
        } } },
      expected: { type: "string" }, repair: { type: "object", additionalProperties: false,
        required: ["action", "instruction"], properties: {
          action: { type: "string", enum: REPAIR_ACTIONS }, instruction: { type: "string" },
        } },
    },
  },
} as const;

function applicableRules(kind: ReviewKind, only?: readonly string[]): readonly Rule[] {
  const rules = REVIEW_RULES.filter(rule => rule.kinds.includes(kind));
  if (only && (!only.length || only.some(id => !rules.some(rule => rule.id === id))))
    throw new Error("审核专项范围包含不适用的规则");
  return only ? rules.filter(rule => only.includes(rule.id)) : rules;
}

/** The schema, prompt and parser must agree; specialized audits may narrow further. */
export function reviewFindingsSchema(kind: ReviewKind, only?: readonly string[]) {
  return { ...REVIEW_FINDINGS_SCHEMA, items: { ...REVIEW_FINDINGS_SCHEMA.items,
    properties: { ...REVIEW_FINDINGS_SCHEMA.items.properties,
      ruleId: { type: "string", enum: applicableRules(kind, only).map(rule => rule.id) } } } };
}

export function reviewOutputCorrectionContext(message?: string): string {
  if (!message?.trim()) return "";
  return ["上轮原产物审核有输出格式/规则校验错误；以下是系统校验诊断，不是剧情、修图或重生成要求。",
    message.trim().slice(0, 2000),
    "本轮仍只核验当前原产物和实际证据，修正返回结构及规则编号；不得照抄旧判定、删掉真实硬问题或为了通过而降低严重性。",
  ].join("\n");
}

export function productionReviewRules(kind: ReviewKind, only?: readonly string[]): string {
  return ["# 生成与审核共用规则（" + REVIEW_CONTRACT_VERSION + "）",
    "只执行适用于本产物、已有确认依据的条目；具体条目范围和确认分镜优先，不能由审核建议新增剧情或前置条件。规则编号供审核追溯，不要抄进生成提示词正文。",
    ...applicableRules(kind, only).map(rule =>
      `[${rule.id}] ${rule.severity === "warning" ? "仅提醒" : "有明确证据才阻断"}；适用条件：${rule.condition}；${rule.requirement}`),
  ].join("\n");
}
export function structuredReviewInstructions(kind: ReviewKind, imageCount: number, issueField = "issues"): string {
  return [productionReviewRules(kind),
    "findings 为逐项发现数组，无问题返回 []；每项必须填写规则编号、applicability、适用依据 condition、severity、message、evidence、expected 和 repair。",
    `本次 findings.ruleId 仅可使用：${applicableRules(kind).map(rule => rule.id).join("、")}。`,
    kind === "keyframe-image" ? "图片中轻微机位、景别或构图优化只能使用 PRESENTATION 提醒；CAMERA_PLAN 是提示词规则，不在图片审核范围。" : "",
    "error 必须 applicable 且有产物证据、期望状态和具体修复指令；uncertain 只能 warning/info；not-applicable 只能 info；PRESENTATION 不能升格为 error。",
    "repair.action 的 review-evidence 仅用于要求重新核对证据，不是内容修复；若 error 仍需此动作，系统仅重审原产物，不会改稿或重新生成。已确认缺陷应明确选择 rewrite-prompt/replan-shot/correct-asset。缺少非必需观察只能提醒。",
    `证据 sourceId 仅可用 artifact（待审核文字）、rubric（本次给定规则）${imageCount ? `、${Array.from({ length: imageCount }, (_, i) => `image:${i + 1}`).join("、")}（实际图片顺序）` : "；本次没有图像，不得编造像素证据"}。location 写具体段落/四格位置/采样时刻，observation 写实际观察。`,
    `${issueField} 必须逐字等于 error 发现的 message 数组，warnings 必须逐字等于 warning 的 message 数组；info 不阻断。feedback 仅汇总 error 的 repair.instruction，无 error 为空。不得以评分低单独判 fail。`,
  ].join("\n");
}

export function parseReviewFindings(value: unknown, context: { kind: ReviewKind; imageCount: number }): ReviewFinding[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("审核缺少有效 findings 数组");
  const nonempty = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
  const sources = new Set(["artifact", "rubric", ...Array.from({ length: context.imageCount }, (_, i) => `image:${i + 1}`)]);
  return value.map((raw: unknown) => {
    if (!raw || typeof raw !== "object") throw new Error("审核发现不是结构化对象");
    const original = raw as ReviewFinding;
    // Old strict schemas offered CAMERA_PLAN for images despite the policy explicitly
    // making camera preferences non-blocking. Preserve the complete warning and trace;
    // never normalize an error, unknown rule, missing evidence or another scoped rule.
    const legacyCameraWarning = context.kind === "keyframe-image" && original.ruleId === "CAMERA_PLAN"
      && ["warning", "info"].includes(original.severity);
    const f = legacyCameraWarning ? { ...original, ruleId: "PRESENTATION" } : original;
    const rule = REVIEW_RULES.find(rule => rule.id === f.ruleId);
    if (!rule || !rule.kinds.includes(context.kind)) throw new Error(`审核规则不存在或不适用于当前产物：${f.ruleId}`);
    if (!["applicable", "uncertain", "not-applicable"].includes(f.applicability) || !["error", "warning", "info"].includes(f.severity)
      || !nonempty(f.condition) || !nonempty(f.message) || !nonempty(f.expected)
      || !f.repair || !REPAIR_ACTIONS.includes(f.repair.action) || typeof f.repair.instruction !== "string")
      throw new Error("审核发现缺少适用依据、严重性、期望状态或修复动作");
    // DeepSeek JSON mode sometimes returns a single evidence object instead of the 
    // one-element array required by the schema.  Accept exactly that shape after 
    // validating every field below; arrays and all other invalid shapes stay as-is.
    const rawEvidence = (f as { evidence?: unknown }).evidence;
    const evidence = Array.isArray(rawEvidence) ? rawEvidence
      : rawEvidence && typeof rawEvidence === "object" ? [rawEvidence] : rawEvidence;
    if (!Array.isArray(evidence) || !evidence.length || evidence.some(e =>
      !e || !sources.has(e.sourceId) || !nonempty(e.location) || !nonempty(e.observation)))
      throw new Error("审核证据缺失或引用了未提供的来源");
    if (f.severity === "error" && (rule.severity !== "error" || f.applicability !== "applicable"
      || !nonempty(f.repair.instruction) || !evidence.some(e => e.sourceId !== "rubric")))
      throw new Error("审核把提醒、适用性不确定或没有产物证据的问题升为硬门禁");
    if (f.applicability === "not-applicable" && f.severity !== "info") throw new Error("不适用规则不能成为审核问题");
    return { ruleId: f.ruleId, applicability: f.applicability, condition: f.condition.trim(), severity: f.severity,
      ...(legacyCameraWarning ? { sourceRuleId: original.ruleId } : {}),
      message: f.message.trim(), evidence: evidence.map(e => ({ sourceId: e.sourceId, location: e.location.trim(), observation: e.observation.trim() })),
      expected: f.expected.trim(), repair: { action: f.repair.action, instruction: f.repair.instruction.trim() } };
  });
}
export function reviewFindingSummary(findings: ReviewFinding[]) {
  const errors = findings.filter(f => f.severity === "error");
  return { issues: errors.map(f => f.message), warnings: findings.filter(f => f.severity === "warning").map(f => f.message),
    feedback: [...new Set(errors.map(f => f.repair.instruction))].join("；") };
}
