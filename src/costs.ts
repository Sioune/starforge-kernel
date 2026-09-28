import { all, fromJson, databaseVersion } from "./db.ts";
import type { Capability, Pricing, ProviderProfile } from "./providers/types.ts";
import type { JobStatus } from "./engine/runner.ts";

/**
 * 任务创建时已经把组合（含 pricing）快照到了 jobs 表。这份汇总只读快照，
 * 因此即使后来修改了供应商的价格，也不会把历史任务按新价格“改写”。
 *
 * cost_micros 是组合在建单时给出的估算值，不是供应商账单回传值。这里刻意把
 * 成功、失败和进行中的金额拆开，避免把“可能已扣费”的失败调用悄悄算成零。
 */
export type CostCurrencyAmount = {
  currency: string;
  committedMicros: number;
  succeededMicros: number;
  failedMicros: number;
  activeMicros: number;
};

export type CostMetrics = {
  jobs: number;
  succeededJobs: number;
  failedJobs: number;
  activeJobs: number;
  queuedJobs: number;
  pricedJobs: number;
  unpricedJobs: number;
  amounts: CostCurrencyAmount[];
};

export type CostGroup = CostMetrics & {
  key: string;
  label: string;
  capability?: Capability;
};

export type CostSummary = {
  generatedAt: string;
  overall: CostMetrics;
  byCapability: CostGroup[];
  byProfile: CostGroup[];
};

type CostJobRow = {
  profile_id: string;
  profile_snapshot_json: string;
  capability: Capability;
  status: JobStatus;
  cost_micros: number;
};

type MutableMetrics = CostMetrics & { amountsByCurrency: Map<string, CostCurrencyAmount> };

function createMetrics(): MutableMetrics {
  return {
    jobs: 0,
    succeededJobs: 0,
    failedJobs: 0,
    activeJobs: 0,
    queuedJobs: 0,
    pricedJobs: 0,
    unpricedJobs: 0,
    amounts: [],
    amountsByCurrency: new Map(),
  };
}

function addJob(metrics: MutableMetrics, row: CostJobRow, pricing: Pricing | undefined): void {
  metrics.jobs += 1;
  if (row.status === "succeeded") metrics.succeededJobs += 1;
  else if (row.status === "failed") metrics.failedJobs += 1;
  else if (row.status === "queued") metrics.queuedJobs += 1;
  else metrics.activeJobs += 1;

  const micros = Math.max(0, Number(row.cost_micros) || 0);
  const currency = pricing?.currency?.trim();
  if (!currency || micros <= 0) {
    metrics.unpricedJobs += 1;
    return;
  }
  metrics.pricedJobs += 1;
  const amount = metrics.amountsByCurrency.get(currency) ?? {
    currency,
    committedMicros: 0,
    succeededMicros: 0,
    failedMicros: 0,
    activeMicros: 0,
  };
  amount.committedMicros += micros;
  if (row.status === "succeeded") amount.succeededMicros += micros;
  else if (row.status === "failed") amount.failedMicros += micros;
  else amount.activeMicros += micros;
  metrics.amountsByCurrency.set(currency, amount);
}

function publicMetrics(metrics: MutableMetrics): CostMetrics {
  const { amountsByCurrency: _amountsByCurrency, ...publicPart } = metrics;
  return {
    ...publicPart,
    amounts: [...metrics.amountsByCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

/** 返回所有历史任务的本地估算成本；不请求外部供应商，也不写数据库。 */
let cachedCosts: { version: string; value: CostSummary } | undefined;
export function summarizeCosts(): CostSummary {
  const version = databaseVersion();
  if (cachedCosts?.version === version) return structuredClone({ ...cachedCosts.value, generatedAt: new Date().toISOString() });
  const rows = all<CostJobRow>(
    `SELECT profile_id, CASE WHEN json_valid(profile_snapshot_json) THEN json_object('label',json_extract(profile_snapshot_json,'$.label'),'pricing',json_object('currency',json_extract(profile_snapshot_json,'$.pricing.currency'))) ELSE '{}' END profile_snapshot_json,
      capability,status,cost_micros FROM jobs ORDER BY created_at ASC`,
  );
  const overall = createMetrics();
  const capabilities = new Map<Capability, MutableMetrics>();
  const profiles = new Map<string, CostGroup & { amountsByCurrency: Map<string, CostCurrencyAmount> }>();

  for (const row of rows) {
    const snapshot = fromJson<ProviderProfile | null>(row.profile_snapshot_json, null);
    const pricing = snapshot?.pricing;
    addJob(overall, row, pricing);

    const capability = capabilities.get(row.capability) ?? createMetrics();
    addJob(capability, row, pricing);
    capabilities.set(row.capability, capability);

    const profile = profiles.get(row.profile_id) ?? {
      key: row.profile_id,
      label: snapshot?.label ?? row.profile_id,
      capability: row.capability,
      ...createMetrics(),
    };
    addJob(profile, row, pricing);
    profiles.set(row.profile_id, profile);
  }

  const result: CostSummary = {
    generatedAt: new Date().toISOString(),
    overall: publicMetrics(overall),
    byCapability: [...capabilities.entries()]
      .map(([capability, metrics]) => ({
        key: capability,
        label: ({ text: "文本", image: "生图", video: "生视频", voice: "配音" } as Record<string, string>)[capability] ?? capability,
        capability,
        ...publicMetrics(metrics),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, "zh-CN")),
    byProfile: [...profiles.values()]
      .map(({ amountsByCurrency: _amountsByCurrency, ...group }) => ({
        ...group,
        amounts: [..._amountsByCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
      }))
      .sort((a, b) => b.jobs - a.jobs || a.label.localeCompare(b.label, "zh-CN")),
  };
  cachedCosts = { version, value: result };
  return structuredClone(result);
}
