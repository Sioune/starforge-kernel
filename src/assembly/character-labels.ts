import { all, fromJson, get, newId, nowIso, run } from "../db.ts";
import { CHARACTER_LABEL_STYLE_IDS, type CharacterLabelStyleId } from "../shared/character-label-style.ts";
export { CHARACTER_LABEL_STYLE_IDS };
export type { CharacterLabelStyleId };

/** 九宫格锚点：标注贴在画面哪个位置（方案 A）。 */
export type CharacterLabelAnchor =
  | "top-left" | "top-center" | "top-right"
  | "middle-left" | "middle-center" | "middle-right"
  | "bottom-left" | "bottom-center" | "bottom-right";

/** 可选的标注样式。渲染时每个样式对应一条独立的 ASS Style。 */

export const CHARACTER_LABEL_ANCHORS: readonly CharacterLabelAnchor[] = [
  "top-left", "top-center", "top-right",
  "middle-left", "middle-center", "middle-right",
  "bottom-left", "bottom-center", "bottom-right",
];


export type CharacterLabel = {
  id: string;
  dramaId: string;
  characterName: string;
  /** 第二行：职务或一句话简介。 */
  subtitle: string;
  enabled: boolean;
  styleId: CharacterLabelStyleId;
  anchor: CharacterLabelAnchor;
  /** 单条标注在画面上的停留时长（毫秒）。 */
  holdMs: number;
  /** 淡入/淡出时长（毫秒），两边相同。 */
  fadeMs: number;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

type CharacterLabelRow = {
  id: string;
  drama_id: string;
  character_name: string;
  subtitle: string;
  enabled: number;
  style_id: string;
  anchor: string;
  hold_ms: number;
  fade_ms: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

type LabelCandidate = { characterName: string; subtitle: string; enabled: boolean };

function sourceRecord(json: string): Record<string, unknown> {
  const value = fromJson<unknown>(json, {});
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function characterName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.replace(/\s+/gu, " ").trim();
  return name && name.length <= 40 && !/^(?:旁白|画外音|配音|无|无对白|无人|narrator|voiceover)$/iu.test(name) ? name : "";
}

/** Only reuse short identity statements already present in the project's records. No AI call or title guessing. */
export function characterLabelSubtitle(name: string, source: Record<string, unknown>): string {
  const compact = (value: unknown) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  const brief = source.aiDesignBrief && typeof source.aiDesignBrief === "object"
    ? source.aiDesignBrief as Record<string, unknown> : {};
  for (const record of [source, brief]) {
    for (const key of ["labelSubtitle", "jobTitle", "occupation", "职务", "职业", "身份"]) {
      const text = compact(record[key]);
      if (text && text.length <= 60) return text;
    }
  }
  // Imported character bibles use e.g. 女主｜28岁｜危机供应链工程师.
  const position = compact(source.定位);
  if (position) {
    const parts = position.split(/[｜|]/u).filter(part => part.trim() && !/^(?:[男女]主(?:角)?|配角|\d+\s*岁(?:左右)?)$/u.test(part.trim()));
    const text = parts.map(part => part.trim()).join(" · ");
    if (text && text.length <= 40) return text;
  }
  // A visual brief can start with a literal identity sentence; never copy its facial/wardrobe instructions.
  const identity = compact(brief.visualIdentity ?? source.identityHook);
  if (!identity.startsWith(name)) return "";
  const head = identity.slice(name.length).replace(/^[，,:：\s]+/u, "").split(/[。；;，,]/u)
    .filter(part => part && !/^(?:约?\d+[^岁]*岁.*|(?:成年|青年|中年|老年)?[男女]性)$/u.test(part));
  let text = (head[0] ?? "").replace(/^是/u, "").replace(/^.*?剧中的/u, "")
    .replace(/^(?:青年至壮年之间的)?成年[男女]性/u, "").trim();
  if (!text || text.length > 24 || /(?:面部|锚点|骨相|肤色|五官|脸|外观|造型|服装|身形|体型|气质|资产|角色|未知|不明|不能|不赋予|并非|不是|待确认|未确认|身份未|神秘|真实|演员|\d)/u.test(text)) text = "";
  return text;
}

/** All sources are scoped to this drama; drafts and variants never overwrite an existing label. */
export function characterLabelCandidates(dramaId: string): LabelCandidate[] {
  const candidates = new Map<string, LabelCandidate>();
  const add = (raw: unknown, subtitle = "", enabled = true) => {
    const name = characterName(raw);
    if (!name) return;
    const current = candidates.get(name);
    if (!current) candidates.set(name, { characterName: name, subtitle, enabled });
    else {
      if (!current.subtitle && subtitle) current.subtitle = subtitle;
      current.enabled = current.enabled && enabled;
    }
  };
  for (const row of all<{ entity_name: string; category: string; spec_json: string }>(
    `SELECT entity_name, category, spec_json FROM asset_items WHERE drama_id=? AND kind='character' AND status<>'archived'
      ORDER BY CASE item_type WHEN 'identity-face' THEN 0 ELSE 1 END, CASE status WHEN 'approved' THEN 0 ELSE 1 END, updated_at DESC, id`, dramaId,
  )) {
    const source = sourceRecord(row.spec_json);
    const brief = source.aiDesignBrief as { visualIdentity?: unknown } | undefined;
    const group = typeof brief?.visualIdentity === "string" && /群体|群像/u.test(brief.visualIdentity.split(/[。；]/u)[0] ?? "");
    add(row.entity_name, characterLabelSubtitle(row.entity_name, source), row.category !== "character-one-off" && !group);
  }
  for (const row of all<{ character_name: string; identity_hook: string; role_tier: string; source_json: string }>(
    "SELECT character_name,identity_hook,role_tier,source_json FROM character_cognition_profiles WHERE drama_id=? ORDER BY character_name", dramaId,
  )) {
    add(row.character_name, characterLabelSubtitle(row.character_name, { ...sourceRecord(row.source_json), identityHook: row.identity_hook }), !["one-off", "group"].includes(row.role_tier));
  }
  const shots = all<{ focus_characters_json: string; spec_json: string }>(
    `SELECT s.focus_characters_json,s.spec_json FROM shots s JOIN episodes e ON e.id=s.episode_id
      WHERE e.drama_id=? ORDER BY e.ord,s.ord`, dramaId,
  );
  for (const row of shots) {
    const focus = fromJson<unknown>(row.focus_characters_json, []);
    if (Array.isArray(focus)) for (const name of focus) add(name);
  }
  for (const row of shots) {
    const spec = sourceRecord(row.spec_json);
    if (Array.isArray(spec.dialogue)) for (const line of spec.dialogue) {
      if (line && typeof line === "object") {
        const name = characterName((line as { speaker?: unknown }).speaker);
        // Letter-reading/recording/voiceover can be stored in dialogue. Retain the entry for editing,
        // but don't automatically introduce it as a person without a roster, focus or character record.
        add(name, "", candidates.has(name));
      }
    }
  }
  for (const row of all<{ source_script: string }>("SELECT source_script FROM episodes WHERE drama_id=? ORDER BY ord", dramaId)) {
    for (const match of row.source_script.matchAll(/【项目具名角色[^】]*】([^\n]+)/gu)) {
      for (const name of match[1]!.split(/[、，,]/u)) add(name);
    }
  }
  return [...candidates.values()];
}

function normalizeAnchor(value: unknown, fallback: CharacterLabelAnchor = "bottom-left"): CharacterLabelAnchor {
  return CHARACTER_LABEL_ANCHORS.includes(value as CharacterLabelAnchor) ? value as CharacterLabelAnchor : fallback;
}

function normalizeStyleId(value: unknown, fallback: CharacterLabelStyleId = "card-dark"): CharacterLabelStyleId {
  return CHARACTER_LABEL_STYLE_IDS.includes(value as CharacterLabelStyleId) ? value as CharacterLabelStyleId : fallback;
}

/** New costume-drama cards start in the paper style; existing/manual selections are preserved. */
function defaultCharacterStyle(dramaId: string): CharacterLabelStyleId {
  const drama = get<{ description: string; production_contract_json: string }>("SELECT description,production_contract_json FROM dramas WHERE id=?", dramaId);
  if (!drama) return "card-dark";
  const genre = sourceRecord(drama.production_contract_json).genre;
  return /古装|古风|古代/u.test(`${typeof genre === "string" ? genre : ""}\n${drama.description}`) ? "ink-scroll" : "card-dark";
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function toCharacterLabel(row: CharacterLabelRow): CharacterLabel {
  return {
    id: row.id,
    dramaId: row.drama_id,
    characterName: row.character_name,
    subtitle: row.subtitle,
    enabled: Boolean(row.enabled),
    styleId: normalizeStyleId(row.style_id),
    anchor: normalizeAnchor(row.anchor),
    holdMs: clampNumber(row.hold_ms, 800, 12_000, 3600),
    fadeMs: clampNumber(row.fade_ms, 0, 2000, 400),
    sortOrder: Number(row.sort_order) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listCharacterLabels(dramaId: string): CharacterLabel[] {
  return all<CharacterLabelRow>(
    "SELECT * FROM character_labels WHERE drama_id=? ORDER BY sort_order ASC, character_name ASC",
    dramaId,
  ).map(toCharacterLabel);
}

export function getCharacterLabel(id: string): CharacterLabel | null {
  const row = get<CharacterLabelRow>("SELECT * FROM character_labels WHERE id=?", id);
  return row ? toCharacterLabel(row) : null;
}

export type CharacterLabelEdit = Partial<CharacterLabel> & { id: string };

/** Existing labels only. A stale editor never overwrites another saved revision. */
export function saveCharacterLabelBatch(dramaId: string, input: {
  labels?: CharacterLabelEdit[];
  expectedUpdatedAt?: Record<string, string>;
}) {
  if (!input || !Array.isArray(input.labels) || input.labels.length > 500) {
    return { ok: false as const, conflict: false, error: "请提交有效的人物标注列表，一次最多保存500条" };
  }
  const edits = input.labels;
  const ids = edits.map(edit => typeof edit?.id === "string" ? edit.id : "");
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) {
    return { ok: false as const, conflict: false, error: "人物标注编号缺失或重复" };
  }
  for (const edit of edits) {
    const strings = [edit.characterName, edit.subtitle, edit.styleId, edit.anchor];
    const numbers = [edit.holdMs, edit.fadeMs, edit.sortOrder];
    if (strings.some(value => value !== undefined && typeof value !== "string")
      || numbers.some(value => value !== undefined && (typeof value !== "number" || !Number.isFinite(value)))
      || (edit.enabled !== undefined && typeof edit.enabled !== "boolean")
      || (edit.styleId !== undefined && !CHARACTER_LABEL_STYLE_IDS.includes(edit.styleId))
      || (edit.anchor !== undefined && !CHARACTER_LABEL_ANCHORS.includes(edit.anchor))) {
      return { ok: false as const, conflict: false, error: "人物标注字段格式无效；姓名、职务、样式和位置需为文字，显示设置需为有效数字或开关" };
    }
  }
  run("BEGIN IMMEDIATE");
  try {
    const current = listCharacterLabels(dramaId);
    const byId = new Map(current.map(label => [label.id, label]));
    for (const edit of edits) {
      const label = byId.get(edit.id);
      if (!label || typeof input.expectedUpdatedAt?.[edit.id] !== "string"
        || input.expectedUpdatedAt[edit.id] !== label.updatedAt) {
        run("ROLLBACK");
        return { ok: false as const, conflict: true, error: "人物标注已被其他操作更新，请先核对已保存版本；当前草稿已保留" };
      }
    }
    // Check the final names before writing, including labels outside this batch.
    const finalNames = new Map(current.map(label => [label.id, label.characterName]));
    for (const edit of edits) finalNames.set(edit.id, String(edit.characterName ?? byId.get(edit.id)!.characterName).trim().slice(0, 40));
    const names = [...finalNames.values()];
    if (names.some(name => !name) || new Set(names).size !== names.length) {
      run("ROLLBACK");
      return { ok: false as const, conflict: false, error: "请填写人物姓名，并保证同一人物只有一条标注" };
    }
    // Release old unique names inside the same transaction, so a valid name swap
    // is atomic. Temporary names are never visible outside this transaction.
    for (const edit of edits) if (finalNames.get(edit.id) !== byId.get(edit.id)!.characterName) {
      run("UPDATE character_labels SET character_name=? WHERE id=?", newId("clb_pending"), edit.id);
    }
    for (const edit of edits) {
      const result = upsertCharacterLabel(dramaId, { ...edit, characterName: finalNames.get(edit.id) });
      if (!result.ok) {
        run("ROLLBACK");
        return { ok: false as const, conflict: false, error: result.error };
      }
    }
    const labels = listCharacterLabels(dramaId);
    run("COMMIT");
    return { ok: true as const, saved: edits.length, labels };
  } catch (error) {
    run("ROLLBACK");
    throw error;
  }
}

export function upsertCharacterLabel(
  dramaId: string,
  input: {
    id?: string;
    characterName?: string;
    subtitle?: string;
    enabled?: boolean;
    styleId?: string;
    anchor?: string;
    holdMs?: number;
    fadeMs?: number;
    sortOrder?: number;
    createOnly?: boolean;
  },
) {
  if (!get("SELECT id FROM dramas WHERE id=?", dramaId)) return { ok: false as const, error: "项目不存在" };
  const current = input.id ? get<CharacterLabelRow>("SELECT * FROM character_labels WHERE id=?", input.id) : undefined;
  if (input.id && (!current || current.drama_id !== dramaId)) {
    return { ok: false as const, error: "人物标注不存在或不属于当前项目" };
  }
  const characterName = String(input.characterName ?? current?.character_name ?? "").trim().slice(0, 40);
  if (!characterName) return { ok: false as const, error: "请填写人物名称" };
  const duplicate = get<{ id: string }>("SELECT id FROM character_labels WHERE drama_id=? AND character_name=?", dramaId, characterName);
  if (input.createOnly && duplicate) return { ok: false as const, error: "该人物已有标注，请编辑已有记录" };
  if (current && duplicate && duplicate.id !== current.id) return { ok: false as const, error: "该人物已有标注，请编辑已有记录" };
  const subtitle = String(input.subtitle ?? current?.subtitle ?? "").replace(/\s+/gu, " ").trim().slice(0, 60);
  const enabled = input.enabled === undefined ? (current ? Boolean(current.enabled) : true) : Boolean(input.enabled);
  const requestedStyle = input.styleId ?? current?.style_id;
  const styleId = CHARACTER_LABEL_STYLE_IDS.includes(requestedStyle as CharacterLabelStyleId)
    ? requestedStyle as CharacterLabelStyleId : defaultCharacterStyle(dramaId);
  const anchor = normalizeAnchor(input.anchor ?? current?.anchor);
  const holdMs = clampNumber(input.holdMs ?? current?.hold_ms, 800, 12_000, 3600);
  const fadeMs = clampNumber(input.fadeMs ?? current?.fade_ms, 0, 2000, 400);
  const sortOrder = Math.max(0, Math.round(Number(input.sortOrder ?? current?.sort_order ?? 0)) || 0);
  // Millisecond equality must not allow a second editor to miss an intervening save.
  const now = new Date(Math.max(Date.now(), Date.parse(current?.updated_at ?? "") + 1 || 0)).toISOString();

  if (current) {
    run(
      `UPDATE character_labels
          SET character_name=?, subtitle=?, enabled=?, style_id=?, anchor=?, hold_ms=?, fade_ms=?, sort_order=?, updated_at=?
        WHERE id=?`,
      characterName, subtitle, enabled ? 1 : 0, styleId, anchor, holdMs, fadeMs, sortOrder, now, current.id,
    );
    return { ok: true as const, label: getCharacterLabel(current.id)! };
  }

  const existing = get<CharacterLabelRow>(
    "SELECT * FROM character_labels WHERE drama_id=? AND character_name=?",
    dramaId, characterName,
  );
  if (existing) {
    const existingNow = new Date(Math.max(Date.now(), Date.parse(existing.updated_at) + 1 || 0)).toISOString();
    run(
      `UPDATE character_labels
          SET subtitle=?, enabled=?, style_id=?, anchor=?, hold_ms=?, fade_ms=?, sort_order=?, updated_at=?
        WHERE id=?`,
      subtitle, enabled ? 1 : 0, styleId, anchor, holdMs, fadeMs, sortOrder, existingNow, existing.id,
    );
    return { ok: true as const, label: getCharacterLabel(existing.id)! };
  }

  const id = newId("clb");
  run(
    `INSERT INTO character_labels
       (id, drama_id, character_name, subtitle, enabled, style_id, anchor, hold_ms, fade_ms, sort_order, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, dramaId, characterName, subtitle, enabled ? 1 : 0, styleId, anchor, holdMs, fadeMs, sortOrder, now, now,
  );
  return { ok: true as const, label: getCharacterLabel(id)! };
}

export function deleteCharacterLabel(id: string) {
  const current = get<CharacterLabelRow>("SELECT * FROM character_labels WHERE id=?", id);
  if (!current) return { ok: false as const, error: "人物标注不存在" };
  run("DELETE FROM character_labels WHERE id=?", id);
  return { ok: true as const };
}

/**
 * 按角色圣经补齐缺失的人物标注。
 *
 * 只在“项目里确实存在这个角色、且还没有标注记录”时写入，已有记录一律不覆盖；
 * 重复执行是安全的。
 */
export function ensureCharacterLabels(dramaId: string) {
  if (!get<{ id: string }>("SELECT id FROM dramas WHERE id=?", dramaId)) {
    return { ok: false as const, error: "项目不存在" };
  }
  const labels = listCharacterLabels(dramaId);
  const existing = new Set(labels.map((label) => label.characterName));
  const nextOrder = labels.reduce((max, label) => Math.max(max, label.sortOrder + 1), 0);
  let created = 0;
  characterLabelCandidates(dramaId).forEach((item, index) => {
    if (existing.has(item.characterName)) return;
    const result = upsertCharacterLabel(dramaId, {
      characterName: item.characterName,
      subtitle: item.subtitle,
      enabled: item.enabled,
      styleId: defaultCharacterStyle(dramaId),
      anchor: "bottom-left",
      holdMs: 3600,
      fadeMs: 400,
      sortOrder: nextOrder + index,
    });
    if (result.ok) created += 1;
  });
  return { ok: true as const, created, labels: listCharacterLabels(dramaId) };
}
