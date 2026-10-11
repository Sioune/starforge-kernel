import { createHash } from "node:crypto";
import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { getEpisode, listShots, updateShot, type Shot } from "../domain.ts";
import { NATURAL_DIALOGUE_POLICY } from "./dialogue-naturalness.ts";

export const CHARACTER_COGNITION_VERSION = "character-cognition-v2";

export type CharacterRoleTier = "main" | "supporting" | "one-off" | "group";
export type FamiliarityLevel = "unseen" | "seen" | "recognized" | "familiar" | "established";
export type CognitionTaskType = "introduce" | "reinforce" | "differentiate" | "relationship" | "payoff";

export type CharacterCognitionTask = {
  characterName: string;
  type: CognitionTaskType;
  priority: "primary" | "secondary";
  audienceTakeaway: string;
  recognitionCue: string;
  familiarityBefore: number;
  familiarityAfter: number;
};

export type CharacterCognitionProfile = {
  id: string;
  dramaId: string;
  characterName: string;
  assetItemId: string | null;
  roleTier: CharacterRoleTier;
  identityHook: string;
  voiceHook: string;
  behaviorHook: string;
  relationshipHook: string;
  firstEpisodeOrd: number | null;
  source: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type ShotCognitionPlan = {
  shotId: string;
  shotCode: string;
  shotTitle: string;
  focusCharacters: string[];
  tasks: CharacterCognitionTask[];
};

export type CognitionQcIssue = {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  shotId?: string;
  characterName?: string;
};

export type CognitionQcReport = {
  mode: "advisory";
  status: "pass" | "warning" | "fail";
  checkedAt: string;
  issues: CognitionQcIssue[];
  summary: {
    profiles: number;
    characters: number;
    plannedShots: number;
    introductionTasks: number;
    reinforcementTasks: number;
  };
};

export type EpisodeCognitionPlan = {
  version: string;
  episodeId: string;
  episodeCode: string;
  enabled: boolean;
  sourceHash: string;
  generatedAt: string;
  characters: Array<{
    characterName: string;
    roleTier: CharacterRoleTier;
    familiarityBefore: number;
    familiarityAfter: number;
    appearanceCount: number;
    firstShotCode: string;
  }>;
  shots: ShotCognitionPlan[];
  qc: CognitionQcReport;
};

export type CharacterCognitionBrief = {
  version: string;
  episodeCode: string;
  directives: Array<{
    characterName: string;
    roleTier: CharacterRoleTier;
    familiarityBefore: number;
    requiredTask: CognitionTaskType;
    audienceGoal: string;
  }>;
};

type ProfileRow = {
  id: string; drama_id: string; character_name: string; asset_item_id: string | null;
  role_tier: CharacterRoleTier; identity_hook: string; voice_hook: string;
  behavior_hook: string; relationship_hook: string; first_episode_ord: number | null;
  source_json: string; created_at: string; updated_at: string;
};

type AssetCharacterRow = {
  id: string; entity_name: string; category: string; item_type: string; title: string; spec_json: string;
};

const GROUP_NAME = /(?:人群|众人|居民们|孩子们|队伍|队员|员工|手下|施工者|现场成员|取水人群)$/u;
// 这些名称也常作为普通名词出现在对白或规则里，不能仅凭文本命中就判定实际出场。
const AMBIGUOUS_ROLE_NAME = /^(?:老人|老妇|母亲|中毒男人|居民[甲乙丙]|第一名贡献者)$/u;

function clampScore(value: number): number {
  return Math.max(0, Math.min(4, Math.round(value * 10) / 10));
}

export function familiarityLevel(score: number): FamiliarityLevel {
  if (score >= 3.5) return "established";
  if (score >= 2.5) return "familiar";
  if (score >= 1.5) return "recognized";
  if (score > 0) return "seen";
  return "unseen";
}

function roleTier(category: string, name: string): CharacterRoleTier {
  if (GROUP_NAME.test(name)) return "group";
  if (category === "character-main") return "main";
  if (category === "character-one-off") return "one-off";
  return "supporting";
}

function compactHook(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return fallback;
  const firstSentence = text.split(/[。；]/u)[0]?.trim() || text;
  return Array.from(firstSentence).slice(0, 96).join("");
}

function profileFromRow(row: ProfileRow): CharacterCognitionProfile {
  return {
    id: row.id,
    dramaId: row.drama_id,
    characterName: row.character_name,
    assetItemId: row.asset_item_id,
    roleTier: row.role_tier,
    identityHook: row.identity_hook,
    voiceHook: row.voice_hook,
    behaviorHook: row.behavior_hook,
    relationshipHook: row.relationship_hook,
    firstEpisodeOrd: row.first_episode_ord,
    source: fromJson<Record<string, unknown>>(row.source_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assetBrief(row: AssetCharacterRow): Record<string, unknown> {
  const spec = fromJson<Record<string, unknown>>(row.spec_json, {});
  const brief = spec.aiDesignBrief;
  return brief && typeof brief === "object" ? brief as Record<string, unknown> : {};
}

function characterAppearsInText(name: string, text: string): boolean {
  if (!text) return false;
  if (name === "螺丝") {
    return /(?:螺丝机器人|小机器人[^。；\n]{0,12}螺丝|螺丝[：:])/u.test(text);
  }
  return text.includes(name);
}

function characterAppearsInScript(name: string, text: string): boolean {
  if (!characterAppearsInText(name, text)) return false;
  if (!AMBIGUOUS_ROLE_NAME.test(name)) return true;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?:^|\\n)\\s*" + escaped + "[：:]", "u").test(text)
    || new RegExp(escaped + ".{0,8}(?:走|站|看|说|问|答|拿|递|倒|抬|转|冲|退)", "u").test(text);
}

function firstEpisodeOrd(dramaId: string, name: string): number | null {
  const episodes = all<{ ord: number; synopsis: string; source_script: string }>(
    "SELECT ord, synopsis, source_script FROM episodes WHERE drama_id=? ORDER BY ord",
    dramaId,
  );
  return episodes.find((episode) => characterAppearsInText(name, episode.synopsis + "\n" + episode.source_script))?.ord ?? null;
}

/** 从现有资产库建立人物认知档案，不触碰资产提示词或批准状态。 */
export function syncCharacterCognitionProfiles(dramaId: string): CharacterCognitionProfile[] {
  const assets = all<AssetCharacterRow>(
    "SELECT id, entity_name, category, item_type, title, spec_json FROM asset_items " +
      "WHERE drama_id=? AND kind='character' " +
      "ORDER BY entity_name, CASE item_type WHEN 'identity-face' THEN 0 WHEN 'stage-outfit' THEN 1 ELSE 2 END, updated_at DESC",
    dramaId,
  );
  const chosen = new Map<string, AssetCharacterRow>();
  for (const asset of assets) if (!chosen.has(asset.entity_name)) chosen.set(asset.entity_name, asset);
  const now = nowIso();
  for (const [name, asset] of chosen) {
    const brief = assetBrief(asset);
    const role = roleTier(asset.category, name);
    const source = {
      assetTitle: asset.title,
      assetItemType: asset.item_type,
      assetCategory: asset.category,
      strategy: "asset-library-and-script-frequency",
    };
    const identity = compactHook(brief.visualIdentity, name + "的正式人物资产，是跨镜识别的唯一身份来源。");
    const behavior = role === "main"
      ? name + "必须通过清晰的主动选择或解决问题的动作被观众记住。"
      : role === "one-off" || role === "group"
        ? name + "只承担当前剧情功能，不要求观众长期记名。"
        : name + "应通过一项独立行动、反应或立场与其他人物区分。";
    run(
      "INSERT INTO character_cognition_profiles " +
        "(id, drama_id, character_name, asset_item_id, role_tier, identity_hook, voice_hook, behavior_hook, " +
        "relationship_hook, first_episode_ord, source_json, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(drama_id, character_name) DO UPDATE SET " +
        "asset_item_id=excluded.asset_item_id, role_tier=excluded.role_tier, " +
        "identity_hook=CASE WHEN character_cognition_profiles.identity_hook='' THEN excluded.identity_hook ELSE character_cognition_profiles.identity_hook END, " +
        "behavior_hook=CASE WHEN character_cognition_profiles.behavior_hook='' THEN excluded.behavior_hook ELSE character_cognition_profiles.behavior_hook END, " +
        "first_episode_ord=COALESCE(character_cognition_profiles.first_episode_ord, excluded.first_episode_ord), " +
        "source_json=excluded.source_json, updated_at=excluded.updated_at",
      newId("ccp"), dramaId, name, asset.id, role, identity, "", behavior, "",
      firstEpisodeOrd(dramaId, name), toJson(source), now, now,
    );
  }
  return listCharacterCognitionProfiles(dramaId);
}

export function listCharacterCognitionProfiles(dramaId: string): CharacterCognitionProfile[] {
  return all<ProfileRow>(
    "SELECT * FROM character_cognition_profiles WHERE drama_id=? " +
      "ORDER BY CASE role_tier WHEN 'main' THEN 0 WHEN 'supporting' THEN 1 WHEN 'one-off' THEN 2 ELSE 3 END, character_name",
    dramaId,
  ).map(profileFromRow);
}

function previousFamiliarity(dramaId: string, episodeOrd: number, characterName: string): number {
  return Number(get<{ value: number }>(
    "SELECT COALESCE(MAX(l.familiarity_after), 0) AS value " +
      "FROM character_familiarity_ledger l JOIN episodes e ON e.id=l.episode_id " +
      "WHERE l.drama_id=? AND l.character_name=? AND e.ord < ?",
    dramaId, characterName, episodeOrd,
  )?.value ?? 0);
}

function shotCharacterNames(shot: Shot, profiles: CharacterCognitionProfile[]): string[] {
  const mounted = all<{ entity_name: string }>(
    "SELECT DISTINCT ai.entity_name FROM shot_asset_refs sar " +
      "JOIN asset_items ai ON ai.id=sar.item_id WHERE sar.shot_id=? AND ai.kind='character'",
    shot.id,
  ).map((row) => row.entity_name);
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  const dialogue = Array.isArray(spec.dialogue) ? spec.dialogue as Array<Record<string, unknown>> : [];
  const speakers = dialogue
    .map((item) => String(item.speaker ?? "").replace(/机器人$/u, "").trim())
    .filter(Boolean);
  const searchable = [
    shot.title, shot.prompt, String(spec.logline ?? ""), String(spec.firstFrame ?? ""),
    String(spec.performance ?? ""), String(spec.lastFrame ?? ""),
    JSON.stringify(spec.beats ?? []), JSON.stringify(dialogue),
  ].join("\n");
  const inferred = profiles
    .filter((profile) => !AMBIGUOUS_ROLE_NAME.test(profile.characterName) && characterAppearsInText(profile.characterName, searchable))
    .map((profile) => profile.characterName);
  const names = new Set([...mounted, ...speakers, ...inferred]);
  return profiles.map((profile) => profile.characterName).filter((name) => names.has(name));
}

function hasDialogue(shot: Shot, characterName: string): boolean {
  const spec = fromJson<{ dialogue?: Array<{ speaker?: string }> }>(shot.specJson, {});
  return (spec.dialogue ?? []).some((line) =>
    String(line.speaker ?? "").replace(/机器人$/u, "").trim() === characterName,
  );
}

function taskDelta(type: CognitionTaskType): number {
  if (type === "introduce") return 1.2;
  if (type === "reinforce") return 0.7;
  if (type === "differentiate" || type === "relationship") return 0.6;
  return 0.4;
}

function audienceGoal(name: string, type: CognitionTaskType, role: CharacterRoleTier, shot: Shot): string {
  if (type === "introduce") {
    return role === "one-off" || role === "group"
      ? "让观众迅速理解" + name + "在本镜的功能，不额外占用长期姓名记忆。"
      : "让观众首次把" + name + "与“" + shot.title + "”中的核心行动或立场绑定。";
  }
  if (type === "reinforce") return "用" + name + "一致的主动动作、判断、口吻或关系反应巩固识别，不重复自报姓名或职务。";
  if (type === "differentiate") return "用独立站位、动作结果或说话顺序把" + name + "与同场人物区分。";
  if (type === "relationship") return "通过可见互动说明" + name + "与另一人物的关系变化。";
  return "让" + name + "此前建立的特征在剧情结果中得到兑现。";
}

function recognitionCue(shot: Shot, name: string, type: CognitionTaskType): string {
  if (hasDialogue(shot, name)) {
    return "优先保留" + name + "的原始对白、口型和说后反应；同镜不要让其他新角色抢占首次识别。";
  }
  if (type === "introduce") {
    return "给" + name + "一次不被群像遮蔽的独立构图和完整动作结果；姓名与已确认职务可由已配置的后期人物标注承担，仅在听者确有需要时自然介绍。";
  }
  return "让" + name + "承接一个与前次一致的标志性动作、判断或反应，并保留清晰面部可见时间。";
}

function qcReport(
  profiles: CharacterCognitionProfile[],
  shots: ShotCognitionPlan[],
  characterStats: EpisodeCognitionPlan["characters"],
): CognitionQcReport {
  const issues: CognitionQcIssue[] = [];
  for (const shot of shots) {
    if (shot.focusCharacters.length > 2) {
      issues.push({ level: "warning", code: "TOO_MANY_FOCUS_CHARACTERS", shotId: shot.shotId, message: shot.shotCode + " 同时要求观众记住 " + shot.focusCharacters.length + " 人，建议拆分或降级次要人物。" });
    }
    for (const task of shot.tasks) {
      if (!profiles.some((profile) => profile.characterName === task.characterName)) {
        issues.push({ level: "error", code: "PROFILE_MISSING", shotId: shot.shotId, characterName: task.characterName, message: shot.shotCode + " 的焦点人物“" + task.characterName + "”没有人物认知档案。" });
      }
      if (!task.audienceTakeaway || !task.recognitionCue) {
        issues.push({ level: "error", code: "TASK_INCOMPLETE", shotId: shot.shotId, characterName: task.characterName, message: shot.shotCode + " 的“" + task.characterName + "”认知任务不完整。" });
      }
    }
  }
  for (const character of characterStats) {
    if (character.roleTier === "group") continue;
    const introduced = shots.some((shot) => shot.tasks.some((task) =>
      task.characterName === character.characterName && task.type === "introduce",
    ));
    if (shots.length === 0) {
      issues.push({
        level: "info",
        code: "AWAITING_SHOT_ASSIGNMENT",
        characterName: character.characterName,
        message: "“" + character.characterName + "”已进入拆镜前计划，等待拆镜时分配认知任务。",
      });
    } else if (character.familiarityBefore === 0 && !introduced) {
      issues.push({ level: "error", code: "INTRODUCTION_MISSING", characterName: character.characterName, message: "新人物“" + character.characterName + "”在本集出现，但没有首次认知任务。" });
    }
    if ((character.roleTier === "main" || character.roleTier === "supporting") && character.familiarityAfter < 1.5 && character.appearanceCount >= 2) {
      issues.push({ level: "warning", code: "REINFORCEMENT_WEAK", characterName: character.characterName, message: "“" + character.characterName + "”已出现 " + character.appearanceCount + " 镜，但预计熟悉度仍偏低。" });
    }
  }
  const hasError = issues.some((issue) => issue.level === "error");
  const hasWarning = issues.some((issue) => issue.level === "warning");
  return {
    mode: "advisory",
    status: hasError ? "fail" : hasWarning ? "warning" : "pass",
    checkedAt: nowIso(),
    issues,
    summary: {
      profiles: profiles.length,
      characters: characterStats.length,
      plannedShots: shots.filter((shot) => shot.tasks.length > 0).length,
      introductionTasks: shots.flatMap((shot) => shot.tasks).filter((task) => task.type === "introduce").length,
      reinforcementTasks: shots.flatMap((shot) => shot.tasks).filter((task) => task.type === "reinforce").length,
    },
  };
}

/** 生成剧集认知计划。applyToShots 只写新增元数据，不重写任何已保存提示词。 */
export function buildEpisodeCognitionPlan(
  episodeId: string,
  options: { enabled?: boolean; applyToShots?: boolean } = {},
): EpisodeCognitionPlan {
  const episode = getEpisode(episodeId);
  if (!episode) throw new Error("剧集不存在");
  const profiles = syncCharacterCognitionProfiles(episode.dramaId);
  const shots = listShots(episode.id);
  const scores = new Map<string, number>();
  const appearances = new Map<string, { count: number; firstShotCode: string }>();
  for (const profile of profiles) {
    scores.set(profile.characterName, previousFamiliarity(episode.dramaId, episode.ord, profile.characterName));
  }

  const shotPlans: ShotCognitionPlan[] = shots.map((shot) => {
    const present = shotCharacterNames(shot, profiles);
    const ranked = present
      .map((name) => profiles.find((profile) => profile.characterName === name)!)
      .sort((a, b) => {
        const dialogueDelta = Number(hasDialogue(shot, b.characterName)) - Number(hasDialogue(shot, a.characterName));
        if (dialogueDelta) return dialogueDelta;
        const weight = (tier: CharacterRoleTier) => tier === "main" ? 0 : tier === "supporting" ? 1 : tier === "one-off" ? 2 : 3;
        return weight(a.roleTier) - weight(b.roleTier);
      });
    const focus = ranked.filter((profile) => profile.roleTier !== "group").slice(0, 2);
    const tasks: CharacterCognitionTask[] = [];
    focus.forEach((profile, index) => {
      const before = scores.get(profile.characterName) ?? 0;
      const seen = appearances.get(profile.characterName)?.count ?? 0;
      const type: CognitionTaskType = before === 0 && seen === 0
        ? "introduce"
        : before < 2.5 && seen < 2
          ? "reinforce"
          : ranked.length > 1 && before < 2.5
            ? "differentiate"
            : "payoff";
      const after = clampScore(before + taskDelta(type));
      scores.set(profile.characterName, after);
      tasks.push({
        characterName: profile.characterName,
        type,
        priority: index === 0 ? "primary" : "secondary",
        audienceTakeaway: audienceGoal(profile.characterName, type, profile.roleTier, shot),
        recognitionCue: recognitionCue(shot, profile.characterName, type),
        familiarityBefore: before,
        familiarityAfter: after,
      });
    });
    for (const profile of ranked) {
      const current = appearances.get(profile.characterName);
      appearances.set(profile.characterName, { count: (current?.count ?? 0) + 1, firstShotCode: current?.firstShotCode ?? shot.code });
    }
    return { shotId: shot.id, shotCode: shot.code, shotTitle: shot.title, focusCharacters: focus.map((profile) => profile.characterName), tasks };
  });

  // 只有原剧本、尚无分镜时也要先建立人物候选；已有分镜则继续用资产挂载与对白做强校准。
  const sourceText = episode.synopsis + "\n" + episode.sourceScript;
  for (const profile of profiles) {
    if (appearances.has(profile.characterName)) continue;
    if (!characterAppearsInScript(profile.characterName, sourceText)) continue;
    appearances.set(profile.characterName, { count: 0, firstShotCode: "待拆镜" });
  }

  const characterStats = [...appearances.entries()].map(([characterName, stat]) => {
    const profile = profiles.find((item) => item.characterName === characterName)!;
    const before = previousFamiliarity(episode.dramaId, episode.ord, characterName);
    return {
      characterName,
      roleTier: profile.roleTier,
      familiarityBefore: before,
      familiarityAfter: scores.get(characterName) ?? before,
      appearanceCount: stat.count,
      firstShotCode: stat.firstShotCode,
    };
  });
  const sourceHash = createHash("sha256")
    .update([episode.sourceScript, episode.synopsis, ...shots.map((shot) => shot.id + ":" + shot.updatedAt + ":" + shot.specJson)].join("\n"))
    .digest("hex")
    .slice(0, 16);
  const enabled = options.enabled !== false;
  const qc = qcReport(profiles, shotPlans, characterStats);
  const generatedAt = nowIso();
  const plan: EpisodeCognitionPlan = {
    version: CHARACTER_COGNITION_VERSION,
    episodeId: episode.id,
    episodeCode: episode.code,
    enabled,
    sourceHash,
    generatedAt,
    characters: characterStats,
    shots: shotPlans,
    qc,
  };

  const existing = get<{ id: string; created_at: string }>("SELECT id, created_at FROM episode_cognition_plans WHERE episode_id=?", episode.id);
  run(
    "INSERT INTO episode_cognition_plans (id, episode_id, enabled, version, source_hash, plan_json, qc_json, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(episode_id) DO UPDATE SET enabled=excluded.enabled, version=excluded.version, " +
      "source_hash=excluded.source_hash, plan_json=excluded.plan_json, qc_json=excluded.qc_json, updated_at=excluded.updated_at",
    existing?.id ?? newId("ecp"), episode.id, enabled ? 1 : 0, CHARACTER_COGNITION_VERSION,
    sourceHash, toJson(plan), toJson(qc), existing?.created_at ?? generatedAt, generatedAt,
  );

  if (options.applyToShots !== false) {
    for (const shotPlan of shotPlans) {
      updateShot(shotPlan.shotId, enabled
        ? { focusCharacters: shotPlan.focusCharacters, cognitionTasks: shotPlan.tasks }
        : { focusCharacters: [], cognitionTasks: [] });
    }
  }

  // 计划是该集台账的完整快照；先清掉旧快照，避免角色识别规则修正后留下幽灵记录。
  run("DELETE FROM character_familiarity_ledger WHERE episode_id=?", episode.id);
  for (const character of characterStats) {
    const evidence = shotPlans.flatMap((shotPlan) =>
      shotPlan.tasks
        .filter((task) => task.characterName === character.characterName)
        .map((task) => ({ shotId: shotPlan.shotId, shotCode: shotPlan.shotCode, type: task.type, takeaway: task.audienceTakeaway })),
    );
    run(
      "INSERT INTO character_familiarity_ledger " +
        "(id, drama_id, episode_id, character_name, familiarity_before, familiarity_after, exposure_count, evidence_json, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(episode_id, character_name) DO UPDATE SET familiarity_before=excluded.familiarity_before, " +
        "familiarity_after=excluded.familiarity_after, exposure_count=excluded.exposure_count, " +
        "evidence_json=excluded.evidence_json, updated_at=excluded.updated_at",
      newId("cfl"), episode.dramaId, episode.id, character.characterName,
      character.familiarityBefore, character.familiarityAfter, character.appearanceCount,
      toJson(evidence), generatedAt, generatedAt,
    );
  }
  return plan;
}

export function getEpisodeCognitionPlan(episodeId: string): EpisodeCognitionPlan | undefined {
  const row = get<{ plan_json: string; enabled: number }>("SELECT plan_json, enabled FROM episode_cognition_plans WHERE episode_id=?", episodeId);
  if (!row) return undefined;
  const plan = fromJson<EpisodeCognitionPlan | null>(row.plan_json, null);
  return plan ? { ...plan, enabled: row.enabled === 1 } : undefined;
}

export function listEpisodeFamiliarity(episodeId: string) {
  const rows = all<{
    character_name: string; familiarity_before: number; familiarity_after: number;
    exposure_count: number; evidence_json: string;
  }>(
    "SELECT character_name, familiarity_before, familiarity_after, exposure_count, evidence_json " +
      "FROM character_familiarity_ledger WHERE episode_id=? ORDER BY familiarity_after DESC, character_name",
    episodeId,
  );
  return rows.map((row) => ({
    characterName: row.character_name,
    familiarityBefore: row.familiarity_before,
    familiarityAfter: row.familiarity_after,
    levelBefore: familiarityLevel(row.familiarity_before),
    levelAfter: familiarityLevel(row.familiarity_after),
    exposureCount: row.exposure_count,
    evidence: fromJson<unknown[]>(row.evidence_json, []),
  }));
}

export function cognitionBriefForEpisode(episodeId: string): CharacterCognitionBrief | undefined {
  const plan = getEpisodeCognitionPlan(episodeId);
  const episode = getEpisode(episodeId);
  if (!plan?.enabled || !episode) return undefined;
  const profiles = listCharacterCognitionProfiles(episode.dramaId);
  return {
    // 历史计划也继承当前表达规则，不迁移或重写已确认分镜和台词。
    version: CHARACTER_COGNITION_VERSION,
    episodeCode: plan.episodeCode,
    directives: plan.characters
      .filter((character) => character.roleTier !== "group")
      .map((character) => {
        const profile = profiles.find((item) => item.characterName === character.characterName);
        const requiredTask: CognitionTaskType = character.familiarityBefore === 0 ? "introduce" : character.familiarityBefore < 2.5 ? "reinforce" : "payoff";
        return {
          characterName: character.characterName,
          roleTier: profile?.roleTier ?? character.roleTier,
          familiarityBefore: character.familiarityBefore,
          requiredTask,
          audienceGoal: requiredTask === "introduce"
            ? "首次出现用独立构图与标志性行动建立识别，结合已配置的姓名及已确认职务标注；必要介绍须符合听者实际需要，不强制新增自报姓名台词。"
            : requiredTask === "reinforce"
              ? "用与前次一致的立场、标志性行动、口吻或关系反应强化识别，不重复姓名职务介绍。"
              : "不重复介绍，用既有特征推动剧情并兑现人物能力或关系。",
        };
      }),
  };
}

/** 供关键帧和视频提示词共同继承，只约束认知叙事，不描述资产外观。 */
export function shotCognitionPromptBlock(shot: Pick<Shot, "focusCharacters" | "cognitionTasks">): string {
  if (!shot.focusCharacters.length || !shot.cognitionTasks.length) return "";
  const lines = [
    "【人物认知任务（系统规划）】",
    "- 本镜焦点人物：" + shot.focusCharacters.join("、") + "。非焦点人物不得抢占首次亮相、核心动作或主要反应。",
  ];
  shot.cognitionTasks.forEach((task) => {
    lines.push("- " + task.characterName + "｜" + task.type + "｜" + task.priority + "：" + task.audienceTakeaway + " 识别手段：" + task.recognitionCue);
  });
  lines.push("- 这些要求用于构图、动作、对白与反应优先级；不得据此自行编造人物外观、服装、关系或新剧情事实。");
  lines.push("- 历史任务中的姓名要求只用于人物身份对应，不要求每镜报姓名。既有对白逐字保留，不为认知任务额外补台词；人物名片只由后期字幕承担，关键帧不得生成名片文字。", NATURAL_DIALOGUE_POLICY);
  return lines.join("\n");
}
