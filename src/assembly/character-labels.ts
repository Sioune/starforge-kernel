import { all, get, newId, nowIso, run } from "../db.ts";

/** 九宫格锚点：标注贴在画面哪个位置（方案 A）。 */
export type CharacterLabelAnchor =
  | "top-left" | "top-center" | "top-right"
  | "middle-left" | "middle-center" | "middle-right"
  | "bottom-left" | "bottom-center" | "bottom-right";

/** 可选的标注样式。渲染时每个样式对应一条独立的 ASS Style。 */
export type CharacterLabelStyleId = "card-dark" | "clean-white" | "gold-title" | "tech-cyan";

export const CHARACTER_LABEL_ANCHORS: readonly CharacterLabelAnchor[] = [
  "top-left", "top-center", "top-right",
  "middle-left", "middle-center", "middle-right",
  "bottom-left", "bottom-center", "bottom-right",
];

export const CHARACTER_LABEL_STYLE_IDS: readonly CharacterLabelStyleId[] = [
  "card-dark", "clean-white", "gold-title", "tech-cyan",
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

/**
 * 《流放垃圾星》第一季角色圣经的主要人物标注文案。
 *
 * 只作为“首次生成”时的默认值：按角色名与项目里已有的角色档案/分镜焦点匹配，
 * 匹配不上的不会写入，也不会覆盖人工改过的内容。
 */
export const CHARACTER_LABEL_DEFAULTS: readonly { characterName: string; subtitle: string }[] = [
  { characterName: "林见星", subtitle: "危机供应链工程师" },
  { characterName: "祁野", subtitle: "被通缉的前联邦试飞员" },
  { characterName: "鹿岚", subtitle: "废舰拆解师" },
  { characterName: "唐小满", subtitle: "无声地图师" },
  { characterName: "螺丝", subtitle: "维修机器人" },
  { characterName: "石砾", subtitle: "铁犬队首领" },
  { characterName: "沈雾白", subtitle: "天穹资源区域董事" },
  { characterName: "段魁", subtitle: "锈星管制官" },
];

function normalizeAnchor(value: unknown, fallback: CharacterLabelAnchor = "bottom-left"): CharacterLabelAnchor {
  return CHARACTER_LABEL_ANCHORS.includes(value as CharacterLabelAnchor) ? value as CharacterLabelAnchor : fallback;
}

function normalizeStyleId(value: unknown, fallback: CharacterLabelStyleId = "card-dark"): CharacterLabelStyleId {
  return CHARACTER_LABEL_STYLE_IDS.includes(value as CharacterLabelStyleId) ? value as CharacterLabelStyleId : fallback;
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
  },
) {
  const current = input.id ? get<CharacterLabelRow>("SELECT * FROM character_labels WHERE id=?", input.id) : undefined;
  if (input.id && (!current || current.drama_id !== dramaId)) {
    return { ok: false as const, error: "人物标注不存在或不属于当前项目" };
  }
  const characterName = String(input.characterName ?? current?.character_name ?? "").trim().slice(0, 40);
  if (!characterName) return { ok: false as const, error: "请填写人物名称" };
  const subtitle = String(input.subtitle ?? current?.subtitle ?? "").replace(/\s+/gu, " ").trim().slice(0, 60);
  const enabled = input.enabled === undefined ? (current ? Boolean(current.enabled) : true) : Boolean(input.enabled);
  const styleId = normalizeStyleId(input.styleId ?? current?.style_id);
  const anchor = normalizeAnchor(input.anchor ?? current?.anchor);
  const holdMs = clampNumber(input.holdMs ?? current?.hold_ms, 800, 12_000, 3600);
  const fadeMs = clampNumber(input.fadeMs ?? current?.fade_ms, 0, 2000, 400);
  const sortOrder = Math.max(0, Math.round(Number(input.sortOrder ?? current?.sort_order ?? 0)) || 0);
  const now = nowIso();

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
    run(
      `UPDATE character_labels
          SET subtitle=?, enabled=?, style_id=?, anchor=?, hold_ms=?, fade_ms=?, sort_order=?, updated_at=?
        WHERE id=?`,
      subtitle, enabled ? 1 : 0, styleId, anchor, holdMs, fadeMs, sortOrder, now, existing.id,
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
  const known = new Set<string>();
  for (const row of all<{ character_name: string }>(
    "SELECT character_name FROM character_cognition_profiles WHERE drama_id=?", dramaId,
  )) known.add(row.character_name);
  for (const row of all<{ focus_characters_json: string }>(
    `SELECT s.focus_characters_json FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE e.drama_id=?`,
    dramaId,
  )) {
    try {
      for (const name of JSON.parse(row.focus_characters_json || "[]") as string[]) known.add(String(name));
    } catch { /* 忽略历史脏数据 */ }
  }
  const existing = new Set(listCharacterLabels(dramaId).map((label) => label.characterName));
  let created = 0;
  CHARACTER_LABEL_DEFAULTS.forEach((item, index) => {
    if (existing.has(item.characterName) || !known.has(item.characterName)) return;
    const result = upsertCharacterLabel(dramaId, {
      characterName: item.characterName,
      subtitle: item.subtitle,
      enabled: true,
      styleId: "card-dark",
      anchor: "bottom-left",
      holdMs: 3600,
      fadeMs: 400,
      sortOrder: index,
    });
    if (result.ok) created += 1;
  });
  return { ok: true as const, created, labels: listCharacterLabels(dramaId) };
}
