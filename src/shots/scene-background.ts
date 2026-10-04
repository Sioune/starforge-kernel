export const SCENE_BACKGROUND_VERSION = "scene-background-v1";
type Target = "keyframe" | "video" | "panel";

/** Bounded guidance only: scene segments come from the separately supplied confirmed story,
 * not keyword inference, image prompts, correction history or extra model calls. */
export function sceneBackgroundPrompt(target: Target): string {
  return [
    "【场景连续性约定·开始】",
    "仅按已确认分镜切场、转换时空或改变环境；每个连续场景段内，建筑、门窗、家具及固定陈设的形制、位置和相互关系稳定，不得漂移、变形、凭空增减或无依据换景。",
    target === "panel"
      ? "以底图同场景未被点名的正确格子为基准，只纠正本格已确认的背景问题；不同机位不能直接硬贴背景。"
      : "本镜左上First是起始场景基准；明确承接上一镜Last时沿用其起始空间。确认切场后新段取该段首格为基准，不跨新时空复制背景。",
    target === "keyframe"
      ? "同场景固定机位的连续动作共用背景设计，只推进人物与剧情状态，不逐格重新设计背景；换机位仍是同一空间，只改变合理的透视、视差、遮挡和可见范围。"
      : "确认固定机位时背景不因人物动作漂移；确认运镜时允许合理透视、视差、遮挡和可见范围变化。保留人物动作及剧情需要的风、烟、火、光影等环境运动，不冻结画面。",
    target === "video" ? "参考格之间的非剧情性背景差异不演成环境变化，以所属场景段基准为准。" : "",
    "【场景连续性约定·结束】",
  ].filter(Boolean).join("\n");
}

/** Balanced system-owned blocks only; authored motion/dialogue and unmatched text stay intact. */
export function stripSceneBackgroundPrompt(prompt: string): string {
  return prompt.replace(/【场景连续性约定·开始】[\s\S]*?【场景连续性约定·结束】[ \t]*\r?\n?/gu, "").trim();
}

/** Shared by manual/automatic submission. Idempotent; never rewrites an existing job. */
export function withSceneBackgroundPrompt(prompt: string, target: Target): string {
  return `${sceneBackgroundPrompt(target)}\n${stripSceneBackgroundPrompt(prompt)}`;
}

export const SCENE_BACKGROUND_REVIEW = "背景核对并入本次自检，不新增审核任务：按确认剧情将四格分为连续场景段，仅比较同段空间结构。正常透视、视差、遮挡、烟火光影、明确切场和时空转换不是背景漂移；纹理、细小装饰或证据不足只提醒。仅当实际候选格位有清晰证据证明主要建筑、门窗或固定家具的空间关系无依据突变时，归入现有CONTINUITY规则。写明错误格位、正确基准和需要纠正的结构，优先单格/局部修正，保留满意的人物、动作和其他格；不同机位不得硬贴同一透视背景。人工确认权限保持不变。";
