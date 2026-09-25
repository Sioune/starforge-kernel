import type { AssetItem } from "./asset-items.ts";

export type AssetContinuityContract = {
  aliases: string[];
  locks: string[];
  distinctFrom: string[];
};

const ROLE_SYNONYMS = [
  ["病人", "患者"],
] as const;

export function normalizeEntityName(name: string): string {
  return name.replace(/[\s·・]/gu, "").trim().toLowerCase();
}

function uniqueNames(values: unknown, limit: number): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value): value is string => typeof value === "string")
    .map((value) => value.trim()).filter((value) => value.length > 0 && value.length <= limit))];
}

export function readAssetContinuity(specJson: string): AssetContinuityContract {
  try {
    const spec = JSON.parse(specJson || "{}") as Record<string, unknown>;
    const continuity = spec.continuity;
    if (!continuity || typeof continuity !== "object" || Array.isArray(continuity)) return { aliases: [], locks: [], distinctFrom: [] };
    const record = continuity as Record<string, unknown>;
    return { aliases: uniqueNames(record.aliases, 40), locks: uniqueNames(record.locks, 240), distinctFrom: uniqueNames(record.distinctFrom, 40) };
  } catch {
    return { aliases: [], locks: [], distinctFrom: [] };
  }
}

export function writeAssetContinuity(specJson: string, contract: AssetContinuityContract): string {
  let spec: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(specJson || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) spec = parsed as Record<string, unknown>;
  } catch { /* retain a valid continuity contract even for legacy malformed notes */ }
  return JSON.stringify({ ...spec, continuity: {
    aliases: uniqueNames(contract.aliases, 40),
    locks: uniqueNames(contract.locks, 240),
    distinctFrom: uniqueNames(contract.distinctFrom, 40),
  } });
}

/** Only an explicitly registered alias may silently resolve to an existing entity. */
export function resolveRegisteredEntityName(items: AssetItem[], kind: string, name: string): string | null {
  const key = normalizeEntityName(name);
  const direct = items.find((item) => item.kind === kind && normalizeEntityName(item.entityName) === key);
  if (direct) return direct.entityName;
  const names = [...new Set(items.filter((item) => item.kind === kind
    && readAssetContinuity(item.specJson).aliases.some((alias) => normalizeEntityName(alias) === key))
    .map((item) => item.entityName))];
  return names.length === 1 ? names[0]! : null;
}

/** A warning, never a proof of identity: generic roles may describe different people. */
export function possibleRoleAlias(a: string, b: string): boolean {
  const left = normalizeEntityName(a);
  const right = normalizeEntityName(b);
  if (left === right) return false;
  if (ROLE_SYNONYMS.some((group) => group.includes(left as never) && group.includes(right as never))) return true;
  // A generic patient label may be a shortened mention of a qualified patient,
  // but never silently merge them: only ask for an explicit identity decision.
  return (left === "患者" && right.endsWith("病人"))
    || (right === "患者" && left.endsWith("病人"))
    || (left === "病人" && right.endsWith("患者"))
    || (right === "病人" && left.endsWith("患者"));
}

export function unresolvedPossibleRoleAlias(items: AssetItem[], a: string, b: string): boolean {
  if (!possibleRoleAlias(a, b)) return false;
  const left = normalizeEntityName(a);
  const right = normalizeEntityName(b);
  const explicitlyDistinct = items.some((item) => {
    const name = normalizeEntityName(item.entityName);
    const other = name === left ? right : name === right ? left : "";
    return other && readAssetContinuity(item.specJson).distinctFrom.some((value) => normalizeEntityName(value) === other);
  });
  return !explicitlyDistinct;
}

function isShotContinuityRule(rule: string): boolean {
  // 资产母版的拍摄/排版规范不能强加给分镜画面，例如 1:1 展示图画幅。
  return !/(资产展示图|资产母版展示|展示画幅|中性背景|三分之四视角|四分之三视角)/u.test(rule);
}

export function assetContinuityLines(items: AssetItem[]): string[] {
  const seen = new Set<string>();
  return items.flatMap((item) => {
    const key = `${item.kind}:${item.entityName}:${item.itemType}:${item.variant}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const manual = readAssetContinuity(item.specJson).locks;
    let design: string[] = [];
    try {
      const spec = JSON.parse(item.specJson || "{}") as { aiDesignBrief?: { consistencyRules?: unknown } };
      design = uniqueNames(spec.aiDesignBrief?.consistencyRules, 240).filter(isShotContinuityRule).slice(0, 6);
    } catch { /* optional historical design brief */ }
    return [...new Set([...manual, ...design])].map((lock) => `${item.entityName}（${item.uid}）：${lock}`);
  });
}
