import { db, get } from "../db.ts";
import { createEpisode, createShot } from "../domain.ts";

export type ScriptSegment = {
  label: string;
  startSec: number;
  endSec: number;
  body: string;
};

export type PlannedShot = {
  code: string;
  title: string;
  prompt: string;
  durationMs: number;
};

export type PlannedEpisode = {
  code: string;
  title: string;
  ord: number;
  synopsis: string;
  durationMs: number;
  seasonNo: number | null;
  seasonLabel: string;
  sourceKey: string;
  sourceScript: string;
  sourceStatus: "script" | "structured-shots" | "outline" | "missing";
  shots: PlannedShot[];
};

export type ImportPlan = {
  episodes: PlannedEpisode[];
  summary: {
    episodes: number;
    shots: number;
    alreadyExists: string[];
    repairableExisting: string[];
    warnings: string[];
    totalDurationMs: number;
  };
};

export type ImportOptions = { createShots: boolean };

export type PlanResult =
  | { ok: true; plan: ImportPlan }
  | { ok: false; error: { code: string; message: string; detail?: unknown } };

/**
 * 解析剧本分段。源数据形如：
 *
 *   **0–3秒｜冷开场**
 *   巨型垃圾压缩墙合拢。...
 *
 *   **3–35秒｜能力出现**
 *   ...
 *
 * 时间码与分段名都是可选的，缺省时仍按段拆分。
 */
export function parseScriptSegments(script: string): ScriptSegment[] {
  const lines = String(script ?? "").split(/\r?\n/);
  const segments: (ScriptSegment & { bodyLines: string[] })[] = [];
  let current: (ScriptSegment & { bodyLines: string[] }) | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const header = /^\*\*(.+?)\*\*$/.exec(line);
    if (header) {
      if (current) segments.push(current);
      const parts = header[1].split(/[｜|]/);
      const range = /(\d+)\s*[–—\-~至]\s*(\d+)/.exec(parts[0]);
      current = {
        label: parts.slice(1).join("｜").trim(),
        startSec: range ? Number(range[1]) : 0,
        endSec: range ? Number(range[2]) : 0,
        body: "",
        bodyLines: [],
      };
      continue;
    }
    if (current) current.bodyLines.push(rawLine);
  }
  if (current) segments.push(current);

  return segments.map((s) => ({
    label: s.label,
    startSec: s.startSec,
    endSec: s.endSec,
    body: s.bodyLines.join("\n").trim(),
  }));
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function firstString(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = asString(row[key]);
    if (value) return value;
  }
  return "";
}

function firstNumber(row: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = asNumber(row[key]);
    if (value !== null) return value;
  }
  return null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asString(item)).filter(Boolean);
}

function importedCharacterNames(document: Record<string, unknown>, row: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string") {
      const name = value.trim();
      if (name) names.add(name);
    } else if (value && typeof value === "object") {
      const item = value as Record<string, unknown>;
      const name = firstString(item, ["name", "characterName", "角色名", "姓名"]);
      if (name) names.add(name);
    }
  };
  for (const value of Array.isArray(document.characters) ? document.characters : []) add(value);
  for (const value of Array.isArray(row.characters) ? row.characters : []) add(value);
  for (const value of Array.isArray(row.characterNames) ? row.characterNames : []) add(value);
  return [...names];
}

function parseClock(value: string): number | null {
  const parts = value.trim().split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return parts.length === 1 ? parts[0] : null;
}

function shotRange(value: unknown): { start: number; end: number } | null {
  const raw = asString(value);
  const match = /^(\d+(?::\d{1,2}){0,2})\s*[-–—~至]\s*(\d+(?::\d{1,2}){0,2})$/.exec(raw);
  if (!match) return null;
  const start = parseClock(match[1]);
  const end = parseClock(match[2]);
  return start !== null && end !== null && end > start ? { start, end } : null;
}

function formatStructuredShots(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const sections: string[] = [];
  value.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const shot = item as Record<string, unknown>;
    const range = shotRange(shot.timecode ?? shot.timeCode ?? shot.range);
    const label = firstString(shot, ["scene", "title", "label"]) || `镜头 ${index + 1}`;
    const header = range
      ? `**${range.start}–${range.end}秒｜${label}**`
      : `**镜头 ${index + 1}｜${label}**`;
    const lines = [header];
    const add = (name: string, text: string) => { if (text) lines.push(`${name}：${text}`); };
    add("画面", firstString(shot, ["visual", "action", "description", "content"]));
    add("场景", firstString(shot, ["scene", "location"]));
    add("镜头", firstString(shot, ["shot_type", "shotType", "camera"]));
    add("表演", firstString(shot, ["performance"]));
    const dialogue = Array.isArray(shot.dialogue) ? shot.dialogue : [];
    for (const entry of dialogue) {
      if (!entry || typeof entry !== "object") continue;
      const line = entry as Record<string, unknown>;
      const speaker = firstString(line, ["speaker", "character", "name"]);
      const text = firstString(line, ["line", "text", "content"]);
      if (text) lines.push(`对白：${speaker ? `${speaker}：` : ""}${text}`);
    }
    for (const line of stringList(shot.voiceover ?? shot.narration)) lines.push(`旁白：${line}`);
    const audio = stringList(shot.audio);
    if (audio.length > 0) lines.push(`声音：${audio.join("；")}`);
    add("参考图", firstString(shot, ["reference_image", "referenceImage"]));
    if (lines.length > 1) sections.push(lines.join("\n"));
  });
  return sections.join("\n\n");
}

function formatOutline(row: Record<string, unknown>, synopsis: string): string {
  const lines: string[] = [];
  if (synopsis) lines.push(`剧情梗概：${synopsis}`);
  const beats = stringList(row.key_beats ?? row.keyBeats ?? row.beats);
  if (beats.length > 0) lines.push("关键情节：", ...beats.map((beat, index) => `${index + 1}. ${beat}`));
  const hook = firstString(row, ["ending_hook", "endingHook", "hook"]);
  if (hook) lines.push(`结尾钩子：${hook}`);
  return lines.join("\n");
}

/** 解析导入文档并生成执行计划（不写库） */
export function planEpisodeImport(document: unknown, options: ImportOptions): PlanResult {
  const root = document as Record<string, unknown> | null;
  if (!root || typeof root !== "object" || !Array.isArray(root.episodes)) {
    return {
      ok: false,
      error: { code: "INVALID_DOCUMENT", message: "文件里没有 episodes 数组，请确认是本工具的剧集 JSON。" },
    };
  }
  if (root.episodes.length === 0) {
    return { ok: false, error: { code: "EMPTY_DOCUMENT", message: "episodes 是空数组，没有可导入的内容。" } };
  }

  const episodes: PlannedEpisode[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  root.episodes.forEach((item, index) => {
    const row = item as Record<string, unknown>;
    const title = firstString(row, ["title", "episodeTitle", "name", "标题", "剧集标题"]);
    if (!title) {
      warnings.push(`第 ${index + 1} 条缺少 title，已跳过`);
      return;
    }
    const ord = firstNumber(row, ["episodeOrder", "episode", "ord", "order", "episodeNo", "集数"]) ?? index + 1;
    const code = firstString(row, ["displayCode", "code", "episodeCode", "集号"]) || `E${String(ord).padStart(2, "0")}`;
    if (seen.has(code)) {
      warnings.push(`${code} 在文件里重复出现，已跳过后面那条`);
      return;
    }
    seen.add(code);

    const durationMsDirect = firstNumber(row, ["durationMs", "duration_ms"]);
    const durationSeconds = firstNumber(row, ["durationSeconds", "durationSec", "duration_target_seconds", "episodeDurationSeconds"]);
    const durationMs = Math.max(0, Math.round(durationMsDirect ?? ((durationSeconds ?? 0) * 1000)));
    const synopsis = firstString(row, ["synopsis", "summary", "outline", "剧情梗概", "梗概"]);
    const directScript = firstString(row, ["sourceScript", "script", "episodeScript", "content", "body", "原始剧本", "剧本"]);
    const structuredScript = formatStructuredShots(row.shots);
    const outlineScript = formatOutline(row, synopsis);
    const characterNames = importedCharacterNames(root, row);
    const sourceStatus: PlannedEpisode["sourceStatus"] = directScript
      ? "script"
      : structuredScript
        ? "structured-shots"
        : outlineScript
          ? "outline"
          : "missing";
    const identityHeader = characterNames.length > 0
      ? `【项目具名角色（仅用于姓名对应，不表示全部在本集出场）】${characterNames.join("、")}`
      : "";
    const sourceScript = [identityHeader, directScript || structuredScript || outlineScript].filter(Boolean).join("\n\n");
    if (sourceStatus === "missing") {
      warnings.push(`${code}《${title}》没有识别到剧本、梗概或结构化 shots；可以建档，但系统将禁止 AI 拆镜，直至补齐本集内容。`);
    } else if (sourceStatus === "outline") {
      warnings.push(`${code}《${title}》只有剧情梗概/关键情节，没有逐镜或完整剧本；可拆镜，但原始台词无法逐字保留。`);
    }

    const shots: PlannedShot[] = [];
    if (options.createShots) {
      const segments = parseScriptSegments(sourceScript);
      if (segments.length === 0) {
        // 没有分段脚本时，用梗概兜底成一个分镜，避免整集没有可生产单元
        shots.push({
          code: "SH001",
          title: title.slice(0, 60),
          prompt: synopsis || title,
          durationMs: durationMs || 5000,
        });
      } else {
        segments.forEach((segment, i) => {
          const declared = Math.max(0, (segment.endSec - segment.startSec) * 1000);
          shots.push({
            code: `SH${String(i + 1).padStart(3, "0")}`,
            title: segment.label || `镜头 ${i + 1}`,
            prompt: segment.body || synopsis || title,
            durationMs: declared || (durationMs ? Math.round(durationMs / segments.length) : 5000),
          });
        });
      }
    }

    episodes.push({
      code,
      title,
      ord,
      synopsis,
      durationMs,
      seasonNo: asNumber(row.seasonNo),
      seasonLabel: asString(row.seasonLabel),
      sourceKey: asString(row.sourceKey),
      sourceScript,
      sourceStatus,
      shots,
    });
  });

  if (episodes.length === 0) {
    return { ok: false, error: { code: "NO_VALID_EPISODE", message: "没有任何一条能导入的剧集（都缺少标题）。" } };
  }

  // 脚本声明的总时长与该集 durationMs 不一致时提示出来，避免默默丢信息
  const mismatched = episodes.filter((e) => {
    if (!e.durationMs || e.shots.length === 0) return false;
    const declared = e.shots.reduce((sum, s) => sum + s.durationMs, 0);
    return Math.abs(declared - e.durationMs) > 1000;
  });
  if (mismatched.length > 0) {
    warnings.push(
      `${mismatched.length} 集的脚本分段总时长与该集 durationMs 不一致（例如 ${mismatched[0].code}：脚本 ${Math.round(
        mismatched[0].shots.reduce((s, x) => s + x.durationMs, 0) / 1000,
      )} 秒 vs 标注 ${Math.round(mismatched[0].durationMs / 1000)} 秒），分镜时长按脚本原值导入，可后续调整`,
    );
  }

  return {
    ok: true,
    plan: {
      episodes,
      summary: {
        episodes: episodes.length,
        shots: episodes.reduce((sum, e) => sum + e.shots.length, 0),
        alreadyExists: [],
        repairableExisting: [],
        warnings,
        totalDurationMs: episodes.reduce((sum, e) => sum + e.durationMs, 0),
      },
    },
  };
}

export type ExecuteResult = {
  episodesCreated: number;
  episodesRepaired: { code: string; fields: string[] }[];
  shotsCreated: number;
  skippedEpisodes: string[];
};

/** 执行导入；已存在的剧集编号默认跳过，不覆盖已产出的内容 */
export function executeEpisodeImport(dramaId: string, plan: ImportPlan): ExecuteResult {
  const existing = new Map(
    (
      db.prepare("SELECT id,code,synopsis,source_script,duration_ms,season_no,season_label,source_key FROM episodes WHERE drama_id=?").all(dramaId) as {
        id: string; code: string; synopsis: string; source_script: string; duration_ms: number;
        season_no: number | null; season_label: string; source_key: string;
      }[]
    ).map((row) => [row.code, row]),
  );

  const result: ExecuteResult = { episodesCreated: 0, episodesRepaired: [], shotsCreated: 0, skippedEpisodes: [] };
  const ordered = [...plan.episodes].sort((a, b) => a.ord - b.ord);

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const planned of ordered) {
      const current = existing.get(planned.code);
      if (current) {
        const fields: string[] = [];
        const synopsis = current.synopsis.trim() || planned.synopsis;
        const sourceScript = current.source_script.trim() || planned.sourceScript;
        const durationMs = current.duration_ms > 0 ? current.duration_ms : planned.durationMs;
        const seasonNo = current.season_no ?? planned.seasonNo;
        const seasonLabel = current.season_label.trim() || planned.seasonLabel;
        const sourceKey = current.source_key.trim() || planned.sourceKey;
        if (!current.synopsis.trim() && synopsis) fields.push("synopsis");
        if (!current.source_script.trim() && sourceScript) fields.push("sourceScript");
        if (current.duration_ms <= 0 && durationMs > 0) fields.push("durationMs");
        if (current.season_no === null && seasonNo !== null) fields.push("seasonNo");
        if (!current.season_label.trim() && seasonLabel) fields.push("seasonLabel");
        if (!current.source_key.trim() && sourceKey) fields.push("sourceKey");
        if (fields.length > 0) {
          db.prepare(
            "UPDATE episodes SET synopsis=?,source_script=?,duration_ms=?,season_no=?,season_label=?,source_key=?,updated_at=? WHERE id=?",
          ).run(synopsis, sourceScript, durationMs, seasonNo, seasonLabel, sourceKey, new Date().toISOString(), current.id);
          result.episodesRepaired.push({ code: planned.code, fields });
        } else {
          result.skippedEpisodes.push(planned.code);
        }
        continue;
      }
      const episode = createEpisode({
        dramaId,
        code: planned.code,
        title: planned.title,
        ord: planned.ord,
        synopsis: planned.synopsis,
        sourceScript: planned.sourceScript,
        seasonNo: planned.seasonNo,
        seasonLabel: planned.seasonLabel,
        sourceKey: planned.sourceKey,
        durationMs: planned.durationMs,
      });
      result.episodesCreated += 1;
      for (const shot of planned.shots) {
        createShot({
          episodeId: episode.id,
          code: shot.code,
          title: shot.title,
          ord: Number(shot.code.replace(/\D/g, "")) || 1,
          durationMs: shot.durationMs,
          prompt: shot.prompt,
        });
        result.shotsCreated += 1;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return result;
}

/** 预览时标注哪些编号已存在 */
export function annotateExisting(dramaId: string, plan: ImportPlan): ImportPlan {
  const existing = (
    db.prepare("SELECT code,synopsis,source_script FROM episodes WHERE drama_id=?").all(dramaId) as {
      code: string; synopsis: string; source_script: string;
    }[]
  );
  const imported = new Map(plan.episodes.map((episode) => [episode.code, episode]));
  const repairableExisting = existing
    .filter((row) => {
      const incoming = imported.get(row.code);
      return Boolean(incoming && (
        (!row.source_script.trim() && incoming.sourceScript)
        || (!row.synopsis.trim() && incoming.synopsis)
      ));
    })
    .map((row) => row.code);
  const warnings = repairableExisting.length > 0
    ? [...plan.summary.warnings, `已有剧集 ${repairableExisting.join("、")} 的源数据不完整；确认导入时只补齐空白的剧本/梗概/时长等字段，不覆盖现有分镜和素材。`]
    : plan.summary.warnings;
  return {
    ...plan,
    summary: {
      ...plan.summary,
      alreadyExists: existing.map((row) => row.code),
      repairableExisting,
      warnings,
    },
  };
}

export function episodeExists(episodeId: string): boolean {
  return Boolean(get<{ id: string }>("SELECT id FROM episodes WHERE id=?", episodeId));
}
