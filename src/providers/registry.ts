import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { validateProfile } from "./adapters/index.ts";
import type {
  Capability,
  JobRequirement,
  ProviderProfile,
  TransferRequirement,
} from "./types.ts";

type ProfileRow = {
  id: string;
  label: string;
  capability: Capability;
  adapter: string;
  enabled: number;
  priority: number;
  config_json: string;
  secret_ref: string | null;
  transfer_json: string;
  features_json: string;
  pricing_json: string | null;
};

function toProfile(row: ProfileRow): ProviderProfile {
  return {
    id: row.id,
    label: row.label,
    capability: row.capability,
    adapter: row.adapter,
    enabled: row.enabled === 1,
    priority: row.priority,
    config: fromJson<Record<string, unknown>>(row.config_json, {}),
    secretRef: row.secret_ref ?? undefined,
    transfer: fromJson(row.transfer_json, {
      dataClasses: [],
      payloadShape: "json-inline" as const,
    }),
    features: fromJson<Record<string, unknown>>(row.features_json, {}),
    pricing: fromJson(row.pricing_json, undefined as never) ?? undefined,
  };
}

// ── 密钥：界面填写，存本地库；环境变量作为兜底 ──────────────────
export function setProfileSecret(id: string, value: string): boolean {
  if (!getProfile(id)) return false;
  run("UPDATE provider_profiles SET secret_value=?, updated_at=? WHERE id=?", value.trim(), nowIso(), id);
  return true;
}

export function clearProfileSecret(id: string): boolean {
  if (!getProfile(id)) return false;
  run("UPDATE provider_profiles SET secret_value=NULL, updated_at=? WHERE id=?", nowIso(), id);
  return true;
}

function storedSecret(id: string): string | undefined {
  const row = get<{ secret_value: string | null }>(
    "SELECT secret_value FROM provider_profiles WHERE id=?", id,
  );
  const value = row?.secret_value?.trim();
  return value ? value : undefined;
}

/** 密钥解析顺序：界面填写（本地库） → 环境变量 */
export function resolveSecretValue(profile: ProviderProfile): string | undefined {
  const stored = storedSecret(profile.id);
  if (stored) return stored;
  if (!profile.secretRef) return undefined;
  const fromEnv = process.env[profile.secretRef]?.trim();
  return fromEnv ? fromEnv : undefined;
}

/** 掩码：只用于界面显示，永不回传原值 */
export function maskSecret(value: string | undefined): string {
  if (!value) return "";
  if (value.length <= 8) return "已设置";
  return `${value.slice(0, 3)}…${value.slice(-4)}`;
}

export type ProfileHealth = {
  ok: boolean;
  problems: string[];
  secretSet: boolean;
  secretSource: "stored" | "env" | "none";
  secretHint: string;
};

/** 组合是否真的可用：适配器配置齐全 + 密钥存在 */
export function profileHealth(profile: ProviderProfile): ProfileHealth {
  const stored = storedSecret(profile.id);
  const fromEnv = profile.secretRef ? process.env[profile.secretRef]?.trim() : undefined;
  const value = stored ?? (fromEnv || undefined);
  const secretSource: ProfileHealth["secretSource"] = stored ? "stored" : fromEnv ? "env" : "none";
  const validation = validateProfile(profile, { secretConfigured: Boolean(value) });
  return {
    ok: validation.ok,
    problems: validation.problems,
    secretSet: Boolean(value),
    secretSource: profile.secretRef ? secretSource : "none",
    secretHint: maskSecret(value),
  };
}

export function listProfiles(capability?: Capability): ProviderProfile[] {
  const rows = capability
    ? all<ProfileRow>(
        "SELECT * FROM provider_profiles WHERE capability = ? ORDER BY priority ASC, id ASC",
        capability,
      )
    : all<ProfileRow>("SELECT * FROM provider_profiles ORDER BY capability ASC, priority ASC, id ASC");
  return rows.map(toProfile);
}

export function getProfile(id: string): ProviderProfile | undefined {
  const row = get<ProfileRow>("SELECT * FROM provider_profiles WHERE id = ?", id);
  return row ? toProfile(row) : undefined;
}

export function upsertProfile(input: Partial<ProviderProfile> & {
  label: string;
  capability: Capability;
  adapter: string;
}): ProviderProfile {
  const now = nowIso();
  const existing = input.id ? getProfile(input.id) : undefined;
  const id = input.id ?? newId("prf");
  const merged: ProviderProfile = {
    id,
    label: input.label,
    capability: input.capability,
    adapter: input.adapter,
    enabled: input.enabled ?? existing?.enabled ?? true,
    priority: input.priority ?? existing?.priority ?? 100,
    config: input.config ?? existing?.config ?? {},
    secretRef: input.secretRef ?? existing?.secretRef,
    transfer: input.transfer ?? existing?.transfer ?? {
      dataClasses: ["prompt"],
      payloadShape: "json-inline",
    },
    features: input.features ?? existing?.features ?? {},
    pricing: input.pricing ?? existing?.pricing,
  };
  if (existing) {
    run(
      `UPDATE provider_profiles
         SET label=?, capability=?, adapter=?, enabled=?, priority=?,
             config_json=?, secret_ref=?, transfer_json=?, features_json=?, pricing_json=?, updated_at=?
       WHERE id=?`,
      merged.label,
      merged.capability,
      merged.adapter,
      merged.enabled ? 1 : 0,
      merged.priority,
      toJson(merged.config),
      merged.secretRef ?? null,
      toJson(merged.transfer),
      toJson(merged.features),
      merged.pricing ? toJson(merged.pricing) : null,
      now,
      id,
    );
  } else {
    run(
      `INSERT INTO provider_profiles
         (id, label, capability, adapter, enabled, priority, config_json, secret_ref,
          transfer_json, features_json, pricing_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      merged.label,
      merged.capability,
      merged.adapter,
      merged.enabled ? 1 : 0,
      merged.priority,
      toJson(merged.config),
      merged.secretRef ?? null,
      toJson(merged.transfer),
      toJson(merged.features),
      merged.pricing ? toJson(merged.pricing) : null,
      now,
      now,
    );
  }
  // 显式重新创建同 id 的组合视为恢复。默认种子会先检查 tombstone，不会误清除。
  run("DELETE FROM provider_profile_tombstones WHERE id=?", id);
  return merged;
}

export function listDeletedProfileIds(): string[] {
  return all<{ id: string }>("SELECT id FROM provider_profile_tombstones").map((row) => row.id);
}

export function deleteProfile(id: string): boolean {
  if (!getProfile(id)) return false;
  run(
    `INSERT INTO provider_profile_tombstones (id, deleted_at) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET deleted_at=excluded.deleted_at`,
    id,
    nowIso(),
  );
  const result = run("DELETE FROM provider_profiles WHERE id = ?", id);
  return Number(result.changes) === 1;
}

/** 传递模式是否满足要求 */
export function transferSatisfies(
  transfer: ProviderProfile["transfer"],
  requirement: TransferRequirement | undefined,
): { ok: boolean; reason?: string } {
  if (!requirement) return { ok: true };
  const allowed = requirement.allowedDataClasses;
  if (allowed) {
    const excess = transfer.dataClasses.filter((d) => !allowed.includes(d));
    if (excess.length) {
      return { ok: false, reason: `会把未授权内容外发: ${excess.join(", ")}` };
    }
  }
  if (requirement.forbidTrainingOnInput && transfer.retention?.trainsOnInput === true) {
    return { ok: false, reason: "供应商声明会用输入训练模型" };
  }
  if (requirement.requireRegion && transfer.region !== requirement.requireRegion) {
    return { ok: false, reason: `处理地 ${transfer.region ?? "未声明"} 不满足 ${requirement.requireRegion}` };
  }
  return { ok: true };
}

/** 能力参数是否满足需求 */
export function featuresSatisfy(
  features: ProviderProfile["features"],
  needs: Record<string, unknown> | undefined,
): { ok: boolean; reason?: string } {
  if (!needs) return { ok: true };
  for (const [key, value] of Object.entries(needs)) {
    if (key === "aspectRatio") {
      const list = (features.aspectRatios as string[] | undefined) ?? [];
      if (list.length && !list.includes(String(value))) {
        return { ok: false, reason: `不支持比例 ${String(value)}` };
      }
      continue;
    }
    if (key === "durationSeconds") {
      const seconds = Number(value);
      const list = (features.durations as number[] | undefined) ?? [];
      if (list.length && !list.includes(seconds)) {
        return { ok: false, reason: `不支持时长 ${seconds} 秒（仅支持 ${list.join("/")} 秒）` };
      }
      const range = features.durationRange as [number, number] | undefined;
      if (Array.isArray(range) && (seconds < range[0] || seconds > range[1])) {
        return { ok: false, reason: `不支持时长 ${seconds} 秒（仅支持 ${range[0]}–${range[1]} 秒）` };
      }
      continue;
    }
    const declared = features[key];
    if (declared !== undefined && declared !== value) {
      return { ok: false, reason: `特性 ${key} 不匹配（需要 ${String(value)}，实际 ${String(declared)}）` };
    }
  }
  return { ok: true };
}

export type SelectionResult =
  | { ok: true; profile: ProviderProfile; considered: number; skipped: { id: string; reason: string }[] }
  | { ok: false; error: { code: string; message: string; skipped: { id: string; reason: string }[] } };

/**
 * 选型：人工指定优先；否则在能力域内按传递模式、能力参数过滤后按优先级取第一条。
 * 未来"按特性自动选择"的规则都收敛在这里，新增供应商不需要改调用方。
 */
export function resolveProfile(requirement: JobRequirement): SelectionResult {
  const skipped: { id: string; reason: string }[] = [];

  if (requirement.profileId) {
    const profile = getProfile(requirement.profileId);
    if (!profile) {
      return { ok: false, error: { code: "PROFILE_NOT_FOUND", message: `组合 ${requirement.profileId} 不存在`, skipped } };
    }
    if (!profile.enabled) {
      return { ok: false, error: { code: "PROFILE_DISABLED", message: `组合 ${profile.label} 已停用`, skipped } };
    }
    if (profile.capability !== requirement.capability) {
      return {
        ok: false,
        error: {
          code: "PROFILE_CAPABILITY_MISMATCH",
          message: `组合 ${profile.label} 属于 ${profile.capability}，不能执行 ${requirement.capability} 任务`,
          skipped,
        },
      };
    }
    const v = profileHealth(profile);
    if (!v.ok) {
      return {
        ok: false,
        error: {
          code: "PROFILE_NOT_CONFIGURED",
          message: `组合 ${profile.label} 尚未配置完成：${v.problems.join("；")}`,
          skipped,
        },
      };
    }
    return { ok: true, profile, considered: 1, skipped };
  }

  const candidates = listProfiles(requirement.capability).filter((p) => p.enabled);
  if (!candidates.length) {
    return {
      ok: false,
      error: { code: "NO_PROFILE", message: `能力域 ${requirement.capability} 没有启用的组合`, skipped },
    };
  }
  for (const profile of candidates) {
    // 未配置密钥/仍是占位地址的组合不参与选型，自动落到下一条（通常是本地占位）
    const v = profileHealth(profile);
    if (!v.ok) {
      skipped.push({ id: profile.id, reason: v.problems[0]! });
      continue;
    }
    const t = transferSatisfies(profile.transfer, requirement.transfer);
    if (!t.ok) {
      skipped.push({ id: profile.id, reason: t.reason! });
      continue;
    }
    const f = featuresSatisfy(profile.features, requirement.needs);
    if (!f.ok) {
      skipped.push({ id: profile.id, reason: f.reason! });
      continue;
    }
    return { ok: true, profile, considered: candidates.length, skipped };
  }
  // 报错必须说清"缺哪一项"，否则界面只能显示一句笼统的话，用户无从下手
  const reasonText = skipped.length
    ? `没有可用组合：${skipped.map((s) => s.reason).join("；")}`
    : "没有满足本次传递模式与能力要求的组合";
  return {
    ok: false,
    error: { code: "NO_MATCHING_PROFILE", message: reasonText, skipped },
  };
}
