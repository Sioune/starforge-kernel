import { type DistributionTask } from "./api.ts";
import { mediaUrl } from "./media-source.ts";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { withPageReads } from "./api.ts";
import { api, type Asset, type AssetCategory, type AssetItem, type Job, type Profile, type AssemblyRenderFeedItem, type AssemblySubtitleFeedItem, type ProductionContract, type ReferencePackingResponse, type Rejection, type RejectionRemediationCycle } from "./api.ts";
import { APP_ENVIRONMENT_LABEL } from "./environment.ts";
import { ReviewEvidence } from "./review-evidence.ts";
import { modeAllowsAdapter, type AutomationMode } from "../../src/shared/automation-mode.ts";
import { keyframeQcRetryPresentation } from "./keyframe-qc-retry.ts";

export type Route =
  | { name: "dramas" }
  | { name: "drama"; id: string }
  | { name: "episode"; id: string; reviewJobId?: string }
  | { name: "shot"; id: string; reviewJobId?: string }
  | { name: "assembly" }
  | { name: "assemblyDetail"; id: string }
  | { name: "distribution" }
  | { name: "tasks" }
  | { name: "profiles" }
  | { name: "admin" }
  | { name: "assets" }
  | { name: "asset"; id: string; reviewJobId?: string }
  | { name: "entity"; kind: string; code: string; dramaId?: string };

export function useAsync<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const requestId = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const activeRead = useRef<{ controller: AbortController; key: number; promise?: Promise<T | undefined> } | null>(null);
  const scopeKey = useRef(0);

  const reload = useCallback(() => {
    // Duplicate observers share this read; API invalidation rereads changed
    // resources before accepting them, so no trailing stale reload is needed.
    if (activeRead.current?.key === scopeKey.current) return activeRead.current.promise ?? Promise.resolve(undefined);
    const controller = new AbortController();
    const key = scopeKey.current;
    activeRead.current = { controller, key };
    const id = ++requestId.current;
    setLoading(true);
    const promise = withPageReads(controller.signal, () => loadRef.current())
      .then((value) => {
        if (id !== requestId.current) return;
        setData(value);
        setError("");
        return value;
      })
      .catch((e: unknown) => {
        if (id === requestId.current) setError(e instanceof Error ? e.message : String(e));
        return undefined;
      })
      .finally(() => {
        if (id === requestId.current) {
          setLoading(false); activeRead.current = null;
        }
      });
    activeRead.current.promise = promise;
    return promise;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const reloadFresh = useCallback(() => {
    // A server content revision cannot reuse an already resolved older group.
    // Cancel only this page's subscriptions; other shared readers keep theirs.
    requestId.current += 1;
    activeRead.current?.controller.abort(); activeRead.current = null;
    return reload();
  }, [reload]);

  useEffect(() => {
    reload();
    return () => {
      requestId.current += 1; scopeKey.current += 1;
      activeRead.current?.controller.abort(); activeRead.current=null;
    };
  }, [reload]);

  return { data, error, loading, reload, reloadFresh };
}

export type ProjectScope = {
  dramaId: string;
  enginePreferences: Record<string, string>;
  productionContract?: ProductionContract | null;
  setEnginePreference: (key: string, value: string) => void;
};

export const ProjectScopeContext = createContext<ProjectScope>({
  dramaId: "",
  enginePreferences: {},
  productionContract: null,
  setEnginePreference: () => {},
});

export function profilesForMode<T extends { adapter: string }>(profiles: T[], mode: AutomationMode, capability: "text" | "image"): T[] {
  return profiles.filter((profile) => modeAllowsAdapter(mode, capability, profile.adapter));
}

export function useEnginePreference(key: string, fallback = ""): [string, (value: string) => void] {
  const project = useContext(ProjectScopeContext);
  const [value, setValue] = useState(() => {
    try { return project.dramaId ? (project.enginePreferences[key] ?? fallback) : (localStorage.getItem(key) ?? fallback); }
    catch { return fallback; }
  });
  useEffect(() => {
    try { setValue(project.dramaId ? (project.enginePreferences[key] ?? fallback) : (localStorage.getItem(key) ?? fallback)); }
    catch { setValue(project.enginePreferences[key] ?? fallback); }
  }, [project.dramaId, project.enginePreferences[key], key, fallback]);
  const update = useCallback((next: string) => {
    setValue(next);
    if (project.dramaId) project.setEnginePreference(key, next);
    else {
      try { localStorage.setItem(key, next); } catch { /* 无项目上下文时只保留本次页面状态 */ }
    }
  }, [key, project.dramaId, project.setEnginePreference]);
  return [value, update];
}

export type EngineTaskRole =
  | "episode-resplit"
  | "asset-mount"
  | "asset-brief"
  | "prompt-writing"
  | "keyframe-prompt-writing"
  | "video-prompt-writing"
  | "keyframe-image"
  | "asset-candidate-image"
  | "video-generation";

export const JIMENG_VIDEO_MODELS = ["Seedance 2.0 mini", "Seedance 2.5", "Seedance 2.6 Flash", "Seedance 2.5 (样片模式)"] as const;
/** The default for a new project. Updating the dropped-in model only needs
 * changing this and the model catalog/adapter mapping, not the regenerate UI. */
export const JIMENG_LATEST_VIDEO_MODEL = "Seedance 2.6 Flash" as const;
/** Both transports share the same Jimeng model selector and whole-episode
 * regenerate feature. Keep presentation checks adapter-based, not model- or
 * drama-specific. */
export function isJimengVideoAdapter(adapter: string | null | undefined): boolean {
  return adapter === "jimeng-browser" || adapter === "dreamina-canvas-cli";
}
export function isJimengVideoProfileId(profileId: string | null | undefined): boolean {
  return profileId === "video-jimeng-browser" || profileId === "video-jimeng-cli";
}

export const ENGINE_TASK_ROLE_LABEL: Record<EngineTaskRole, string> = {
  "episode-resplit": "剧集拆镜智能体",
  "asset-mount": "资产挂载智能体",
  "asset-brief": "资产设定智能体",
  "prompt-writing": "提示词写作智能体",
  "keyframe-prompt-writing": "关键帧提示词智能体",
  "video-prompt-writing": "视频提示词智能体",
  "keyframe-image": "关键帧总图智能体",
  "asset-candidate-image": "资产候选生图智能体",
  "video-generation": "视频生成通道",
};

export function localAgentBrand(adapter: string | undefined): "Codex" | "Gemini纯血" | "Gemini App" | undefined {
  if (adapter === "codex-agent" || adapter === "codex-image-agent") return "Codex";
  if (adapter === "antigravity-agent" || adapter === "antigravity-image-agent") return "Gemini纯血";
  if (adapter === "gemini-app-image-agent") return "Gemini App";
  return undefined;
}

export function engineProfileLabel(profile: Profile, role: EngineTaskRole): string {
  const brand = localAgentBrand(profile.adapter);
  if (brand) {
    const model = typeof profile.config.model === "string" && profile.config.model.trim()
      ? profile.config.model.trim()
      : "当前默认模型";
    return `${brand} · ${ENGINE_TASK_ROLE_LABEL[role]}（${model}）`;
  }
  if (profile.adapter === "jimeng-browser") return `网页自动化 · ${profile.label}`;
  // The seeded CLI label already starts with "即梦 CLI"; do not double-prefix it.
  if (profile.adapter === "dreamina-canvas-cli") return profile.label;
  if (profile.adapter.startsWith("local-")) return profile.label;
  return `API · ${profile.label}`;
}

export function displayErrorCode(code: string | undefined): string {
  // Internal legacy error codes keep the CODEX_ prefix for compatibility; show a neutral name in the UI.
  return (code ?? "").replace(/^CODEX_/, "LOCAL_AGENT_");
}

export function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return <div className="err-box">{text}</div>;
}

export function stripClientReferenceManifests(prompt: string): string {
  let current = prompt;
  const pattern = /\n?【(?:实际参考附件映射|参考图上传顺序与作用)[^】]*】[\s\S]*?(?=\n【(?:必须优先规避|实际参考附件映射|参考图上传顺序与作用)|$)/gu;
  let next = current.replace(pattern, "");
  while (next !== current) {
    current = next;
    next = current.replace(pattern, "");
  }
  return current.trimEnd();
}

export function ReferencePackingPreviewCard({ result, error }: {
  result: ReferencePackingResponse | null;
  error: string;
}) {
  if (error) return <div className="reference-packing-preview is-error">参考图编排暂不可用：{error}</div>;
  if (!result) return <div className="reference-packing-preview is-loading">正在计算参考图编排…</div>;
  const { preview, blocked, readiness } = result;
  const overBudget = preview.physicalCount > preview.maxReferences;
  return (
    <div className={`reference-packing-preview${overBudget || blocked.length > 0 ? " is-error" : ""}`}>
      <div className="reference-packing-head">
        <span className="reference-packing-kicker">REFERENCE PACK</span>
        <strong>{preview.logicalCount} 项逻辑资产 → {preview.physicalCount}/{preview.maxReferences} 张物理参考图 · {preview.strategy === "individual" ? "逐张直传" : "机械拼版"}</strong>
        <span>{preview.profileLabel}</span>
      </div>
      {preview.slots.length > 0 ? (
        <div className="reference-packing-slots">
          {preview.slots.map((slot, index) => (
            <span key={slot.key} className={`reference-packing-slot ${slot.kind}`} title={slot.members.map((item) => `${item.uid || item.label} ${item.title}`).join("\n")}>
              <b>{index + 1}</b>
              {slot.label}
              {slot.kind === "board" && <i>{slot.members.length} 项</i>}
            </span>
          ))}
        </div>
      ) : <div className="hint">当前没有可用参考资产，将按纯提示词生成。</div>}
      {blocked.length > 0 && <div className="reference-packing-warning">未就绪：{blocked.map((item) => item.uid || item.title).join("、")}</div>}
      {readiness && readiness.level !== "normal" && <div className="reference-packing-warning">
        {readiness.level === "review" ? "高品质分段自动化生图前需调整构图：" : "空间关系提醒："}{readiness.issues.join("；")}
      </div>}
      {preview.warnings.map((warning) => <div key={warning} className="reference-packing-warning">{warning}</div>)}
    </div>
  );
}

export function RejectionRemediationNotice({
  cycle,
  onRetry,
  busy,
}: {
  cycle: RejectionRemediationCycle;
  onRetry?: () => void;
  busy?: boolean;
}) {
  const missing = cycle.audit.missing ?? [];
  const isError = cycle.status === "audit_failed" || cycle.status === "failed";
  const title = cycle.status === "audit_failed"
    ? "驳回理由未被完全吸收，已拦截"
    : cycle.status === "failed"
      ? "驳回修复未完成"
      : cycle.status === "ready"
        ? "已通过驳回吸收审计"
        : cycle.status === "applied"
          ? "驳回修复提示词已应用"
          : cycle.status === "assets_pending"
            ? "正在自动补齐审计发现的资产"
            : "关键帧提示词正在自动重写";
  const detail = cycle.status === "ready"
    ? "请复核下方新提示词并保存，然后再生成关键帧总图。未经审计的新提示词不会自动覆盖旧版本。"
    : cycle.status === "applied"
      ? "下一步请重新生成并优选关键帧总图；涉及视频驳回时，还应基于新关键帧重写视频提示词。"
      : cycle.status === "audit_failed" || cycle.status === "failed"
        ? (cycle.audit.summary || "独立审计没有通过，请按缺失项处理后重试。")
        : cycle.status === "assets_pending"
          ? "系统正在生成并质检缺口资产；全部就绪后会自动重写提示词、重新审计。质量不合格会停下并说明原因。"
        : "系统已把驳回理由逐条转成强制画面修复项，并会在模型产出后做独立吸收审计；未通过会自动返工一次。";
  return (
    <div className={`remediation-notice${isError ? " is-error" : cycle.status === "ready" || cycle.status === "applied" ? " is-ready" : " is-running"}`}>
      <div className="remediation-notice-head">
        <strong>{title}</strong>
        <span className="tag">{cycle.rejectionSnapshot.length} 条驳回理由</span>
        <span className="hint">周期 {cycle.id}</span>
      </div>
      <p>{detail}</p>
      {cycle.audit.assetCooperation && (
        cycle.audit.assetCooperation.requested > 0
        || cycle.audit.assetCooperation.createdItems > 0
        || cycle.audit.assetCooperation.addedRefs > 0
        || cycle.audit.assetCooperation.skipped.length > 0
      ) && (
        <div className="remediation-assets">
          <strong>资产自动配合</strong>
          <span>
            发现 {cycle.audit.assetCooperation.requested} 项资产缺口，
            新建 {cycle.audit.assetCooperation.createdItems} 条，
            新增挂载 {cycle.audit.assetCooperation.addedRefs} 条。
          </span>
          {cycle.audit.assetCooperation.createdUids.length > 0 && (
            <span>新建资产：{cycle.audit.assetCooperation.createdUids.join("、")}。{cycle.status === "assets_pending" ? "正在自动完善设定、生图并质检。" : "请核对生成与审核状态。"}</span>
          )}
          {cycle.audit.assetCooperation.skipped.length > 0 && (
            <span className="is-error">未补齐：{cycle.audit.assetCooperation.skipped.map((item) => `${item.name}（${item.reason}）`).join("；")}</span>
          )}
        </div>
      )}
      {missing.length > 0 && (
        <ul>
          {missing.map((item) => (
            <li key={item.rejectionId}>
              <b>{item.rejectionId}</b>：{item.missingInstruction || item.evidence || "需要补写具体可执行的画面约束"}
            </li>
          ))}
        </ul>
      )}
      {isError && onRetry && (
        <button className="primary" disabled={busy} onClick={onRetry}>
          {busy ? "重启中…" : "重新执行驳回修复"}
        </button>
      )}
    </div>
  );
}

export type JobNotice = {
  noticeId: string;
  job: Job;
};

export type AssemblyNotice = {
  noticeId: string;
  render: AssemblyRenderFeedItem;
};

export type SubtitleNotice = {
  noticeId: string;
  track: AssemblySubtitleFeedItem;
};

export function jobResultLabel(job: Job): string {
  if (job.reviewKind === "keyframe-prompt") return "关键帧提示词写作（不是生图）";
  if (job.reviewKind === "video-prompt") { const brand = localAgentBrand(job.adapter); return brand ? `${brand} 视频提示词` : "视频提示词"; }
  if (job.reviewKind === "asset-brief") return "AI 资产设定";
  if (job.reviewKind === "episode-resplit") return "正式分镜 · 对白优先";
  if (job.reviewKind === "asset-mount") return "AI 分析并挂载资产";
  if (job.targetType === "asset-item" && job.adapter === "codex-image-agent") return "Codex 资产候选";
  if (job.targetType === "asset-item" && job.adapter === "antigravity-image-agent") return "Gemini纯血 资产候选";
  if (job.targetType === "asset-item" && job.adapter === "gemini-app-image-agent") return "Gemini App 资产候选";
  if (job.targetType === "asset-item") return "资产候选";
  if (job.adapter === "codex-image-agent") return "Codex 关键帧总图生成";
  if (job.adapter === "antigravity-image-agent") return "Gemini纯血 关键帧总图生成";
  if (job.adapter === "gemini-app-image-agent") return "Gemini App 关键帧总图生成";
  if (job.adapter === "codex-agent") return "Codex 智能体方案";
  if (job.adapter === "antigravity-agent") return "Gemini纯血 智能体方案";
  if (job.capability === "video") return "视频";
  if (job.capability === "image") return "关键帧总图";
  return "生成结果";
}

export function jobTargetHref(job: Job): string | null {
  if (job.targetType === "shot" && job.reviewKind) return `#/shot/${job.targetId}/review/${job.id}`;
  if (job.targetType === "shot") return `#/shot/${job.targetId}`;
  if (job.targetType === "asset-item" && job.reviewKind === "asset-brief") return `#/asset/${job.targetId}`;
  if (job.targetType === "asset-item") return `#/asset/${job.targetId}`;
  if (job.targetType === "episode" && job.reviewKind) return `#/episode/${job.targetId}/review/${job.id}`;
  if (job.targetType === "episode") return `#/episode/${job.targetId}`;
  return null;
}

export function completedJobAction(job: Job): string {
  if (job.status === "failed") return "查看原因";
  if (job.reviewKind === "asset-brief") return "查看已批准设定";
  return job.reviewKind ? "去审核" : "查看结果";
}

export function collapseLogicalJobs(jobs: Job[], activeOnly = false): Job[] {
  const retryParents = new Set(jobs.map((job) => job.retryOfJobId).filter((id): id is string => Boolean(id)));
  const withoutParents = jobs.filter((job) => !retryParents.has(job.id));
  const latestRetries = new Map<string, Job>();
  const standalone: Job[] = [];
  for (const job of withoutParents) {
    if (!job.retryOfJobId) {
      standalone.push(job);
      continue;
    }
    const current = latestRetries.get(job.retryOfJobId);
    const jobTime = Date.parse(job.finishedAt ?? job.createdAt);
    const currentTime = current ? Date.parse(current.finishedAt ?? current.createdAt) : 0;
    if (!current || jobTime > currentTime) latestRetries.set(job.retryOfJobId, job);
  }
  const logicalJobs = [...standalone, ...latestRetries.values()];
  if (!activeOnly) return logicalJobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const result: Job[] = [];
  const grouped = new Map<string, Job>();
  for (const job of logicalJobs) {
    if (!job.reviewKind) {
      result.push(job);
      continue;
    }
    const key = `${job.targetType}:${job.targetId}:${job.reviewKind}:${job.workerLane}`;
    const current = grouped.get(key);
    if (
      !current
      || (job.status === "running" && current.status !== "running")
      || (job.status === current.status && job.pinned && !current.pinned)
    ) grouped.set(key, job);
  }
  return [...result, ...grouped.values()].sort(queuePriorityCompare);
}

export function queuePriorityCompare(
  a: { status: string; pinned: boolean; prioritizedAt: string | null; createdAt: string },
  b: { status: string; pinned: boolean; prioritizedAt: string | null; createdAt: string },
) {
  const rank = (item: typeof a) => item.pinned ? 0 : item.status === "running" ? 1 : 2;
  const rankDelta = rank(a) - rank(b);
  if (rankDelta !== 0) return rankDelta;
  if (a.pinned || b.pinned) {
    const priorityDelta = Date.parse(b.prioritizedAt ?? b.createdAt) - Date.parse(a.prioritizedAt ?? a.createdAt);
    if (priorityDelta !== 0) return priorityDelta;
  }
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

export function prefetchEpisodeNavigation(episodeId: string) {
  void api.episodeNav(episodeId).catch(() => {});
  void api.episode(episodeId).catch(() => {});
}

export function Crumbs({ items }: { items: { label: string; href?: string }[] }) {
  return (
    <div className="crumbs">
      {items.map((item, i) => (
        <span key={i}>
          {i > 0 && " / "}
          {item.href ? <a href={item.href}>{item.label}</a> : <span>{item.label}</span>}
        </span>
      ))}
    </div>
  );
}

export type ManagementConfirmationRequest = {
  id: number;
  title: string;
  message: string;
  confirmLabel: string;
  requiredText?: string;
  danger?: boolean;
};

export function ManagementConfirmationDialog({ request, onResolve }: {
  request: ManagementConfirmationRequest;
  onResolve: (accepted: boolean) => void;
}) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const matches = request.requiredText === undefined || value.trim() === request.requiredText;

  useEffect(() => {
    if (request.requiredText) inputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onResolve(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request.requiredText, onResolve]);

  return (
    <div className="management-confirm-backdrop" role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onResolve(false); }}>
      <form className="management-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby={`management-confirm-title-${request.id}`}
        onSubmit={(event) => { event.preventDefault(); if (matches) onResolve(true); }}>
        <span className="management-confirm-kicker">{request.danger ? "DESTRUCTIVE ACTION" : "PROJECT RESET"}</span>
        <h2 id={`management-confirm-title-${request.id}`}>{request.title}</h2>
        <p>{request.message}</p>
        {request.requiredText !== undefined && (
          <label>
            <span>请输入 <strong>{request.requiredText}</strong> 确认</span>
            <input ref={inputRef} value={value} autoComplete="off" spellCheck={false}
              onChange={(event) => setValue(event.target.value)} />
          </label>
        )}
        <div className="management-confirm-actions">
          <button type="button" className="ghost" onClick={() => onResolve(false)}>取消</button>
          <button type="submit" className={request.danger ? "danger-action" : "primary"} disabled={!matches}>
            {request.confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

export function useManagementConfirmation() {
  const [request, setRequest] = useState<ManagementConfirmationRequest | null>(null);
  const resolverRef = useRef<((accepted: boolean) => void) | null>(null);
  const sequenceRef = useRef(0);

  const resolve = useCallback((accepted: boolean) => {
    const resolver = resolverRef.current;
    resolverRef.current = null;
    setRequest(null);
    resolver?.(accepted);
  }, []);

  const requestConfirmation = useCallback((options: Omit<ManagementConfirmationRequest, "id">) => {
    resolverRef.current?.(false);
    return new Promise<boolean>((resolver) => {
      resolverRef.current = resolver;
      setRequest({ ...options, id: ++sequenceRef.current });
    });
  }, []);

  useEffect(() => () => {
    resolverRef.current?.(false);
    resolverRef.current = null;
  }, []);

  return {
    requestConfirmation,
    confirmationDialog: request ? <ManagementConfirmationDialog key={request.id} request={request} onResolve={resolve} /> : null,
  };
}

export function StudioHero() {
  return (
    <section className="studio-hero">
      <div className="studio-hero__copy">
        <span className="studio-hero__eyebrow">星火内核 · {APP_ENVIRONMENT_LABEL}</span>
        <h1>从第一句剧情，<br />到每一帧宇宙。</h1>
        <p>剧本、分镜、资产、生成与总装，现在汇入同一条创作链路。</p>
        <div className="studio-hero__actions">
          <a className="primary hero-cta" href="#/assembly">查看总装成片</a>
          <a className="hero-link" href="#/assets">浏览资产库</a>
        </div>
      </div>
      <figure className="studio-hero__visual">
        <img src="/starforge-hero.png" alt="创作者在星舰蓝图与分镜画面前制作漫剧" />
      </figure>
    </section>
  );
}

export function Lightbox({ url, kind, title, meta, actions, onClose }: {
  url: string;
  kind: string;
  title: string;
  meta?: string;
  actions?: ReactNode;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="lightbox" onClick={onClose} role="dialog" aria-modal="true">
      {kind === "video" ? (
        <video className="lightbox-media" src={url} controls autoPlay loop
          onClick={(e) => e.stopPropagation()} />
      ) : (
        <img className="lightbox-media" src={url} alt={title}
          onClick={(e) => e.stopPropagation()} />
      )}
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-meta">
          <strong>{title}</strong>
          {meta ? ` · ${meta}` : ""}
        </div>
        <div className="row" style={{ gap: 8 }}>
          {actions}
          <button className="ghost" onClick={onClose}>关闭（Esc）</button>
        </div>
      </div>
    </div>
  );
}

export const KIND_LABEL: Record<string, string> = {
  "visual-system": "全局 · 视觉母系统",
  character: "人物",
  location: "场景",
  prop: "道具",
};

export const ITEM_TYPE_LABEL: Record<string, string> = {
  "style-master": "视觉母系统",
  "identity-face": "面部身份锚点",
  "stage-outfit": "服装造型",
  "location-master": "空间身份锚点",
  "prop-master": "道具形制锚点",
};

export const ASSET_CATEGORY_META: Record<AssetCategory, { label: string; description: string; kind: AssetItem["kind"] }> = {
  "visual-system": { label: "视觉母系统", description: "全剧共享的色彩、材质与风格基准", kind: "visual-system" },
  "character-main": { label: "主要角色", description: "贯穿主线，需要长期保持身份一致", kind: "character" },
  "character-supporting": { label: "剧情配角", description: "承担明确剧情功能，可能跨集复用", kind: "character" },
  "character-one-off": { label: "一次性角色", description: "只在少量镜头或单集短暂出现", kind: "character" },
  "location-core": { label: "核心场景", description: "故事主舞台，需要稳定空间规则", kind: "location" },
  "location-recurring": { label: "常驻场景", description: "多集或多个段落反复出现", kind: "location" },
  "location-one-off": { label: "临时场景", description: "只服务单集或单段剧情", kind: "location" },
  "prop-key": { label: "关键道具", description: "推动剧情或承载关键信息", kind: "prop" },
  "prop-recurring": { label: "常用道具", description: "跨镜头复用，需要统一形制", kind: "prop" },
  "prop-one-off": { label: "一次性道具", description: "仅在单个场景短暂出现", kind: "prop" },
};

export const CATEGORY_ORDER = Object.keys(ASSET_CATEGORY_META) as AssetCategory[];

export const categoryOptionsFor = (kind: string) => CATEGORY_ORDER.filter((category) => ASSET_CATEGORY_META[category].kind === kind);

export const categoryLabel = (category: string | undefined) =>
  category && category in ASSET_CATEGORY_META ? ASSET_CATEGORY_META[category as AssetCategory].label : "未分类";

export const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  generating: "生成中",
  generated: "待审",
  approved: "已批准",
  archived: "已废弃",
};

export const statusClass = (s: string) =>
  s === "approved" ? "ok" : s === "generated" ? "accent" : s === "generating" ? "warn" : s === "archived" ? "err" : "";

export function RejectionListCard({
  title, description, rejections, onChanged,
}: {
  title: string;
  description: string;
  rejections: Rejection[];
  onChanged: () => void;
}) {
  if (rejections.length === 0) return null;
  return (
    <div className="card" style={{ borderColor: "#5c4a24" }}>
      <h2>{title}（{rejections.length} 条生效）</h2>
      <p className="hint" style={{ marginTop: 0 }}>{description}</p>
      {rejections.map((r) => (
        <div className="job" key={r.id}>
          <span>• {r.reason}</span>
          <span className="row" style={{ gap: 6 }}>
            <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
              onClick={() => void api.resolveRejection(r.id, true).then(onChanged)}>取消驳回</button>
            <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
              onClick={() => void api.deleteRejection(r.id).then(onChanged)}>删除</button>
          </span>
        </div>
      ))}
    </div>
  );
}

export function JobRow({ job }: { job: Job }) {
  const [currentJob, setCurrentJob] = useState(job);
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => setCurrentJob(job), [job]);
  const tag = currentJob.browserAttention ? "warn" : currentJob.status === "succeeded" ? "ok"
    : currentJob.status === "failed" ? "err"
    : currentJob.status === "running" ? "accent" : "warn";
  const cancel = async () => {
    if (currentJob.status !== "queued") return;
    if (!window.confirm(`取消排队任务 ${currentJob.id}？\n该任务尚未执行，不会调用供应商或消耗积分。`)) return;
    setCancelling(true);
    try {
      const result = await api.cancelJob(currentJob.id);
      setCurrentJob(result.job);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      setCancelling(false);
    }
  };
  return (
    <div className="job">
      <span className="job-row-identity">
        <span>
          <span className="tag">{currentJob.capability}</span>{" "}
          <span style={{ marginLeft: 8 }}>{currentJob.profileLabel}</span>
        </span>
        <span className="job-task-id" title={currentJob.id}>任务编号 {currentJob.id}</span>
      </span>
      <span className="row">
        {currentJob.status === "queued" && (
          <button type="button" className="job-cancel-action" disabled={cancelling} onClick={() => void cancel()}>
            {cancelling ? "取消中…" : "取消排队"}
          </button>
        )}
        {currentJob.reviewKind && (currentJob.status === "succeeded" || currentJob.status === "failed") && (
          <a className="job-review-link" href={`#/shot/${currentJob.targetId}/review/${currentJob.id}`}>
            {currentJob.status === "failed" ? "查看原因" : "审核结果"}
          </a>
        )}
        {currentJob.status === "running" && !currentJob.browserAttention && currentJob.progress != null && (
          <span className="meta">{Math.round(currentJob.progress * 100)}%</span>
        )}
        <span className={`tag ${tag}`}>{currentJob.browserAttention ? "需要处理" : currentJob.status}</span>
      </span>
      {(currentJob.browserError || currentJob.error) && <span className="meta">{(currentJob.browserError || currentJob.error?.message || '').slice(0, 180)}</span>}
    </div>
  );
}

export function AssetCard({
  asset, onPick, rejectedReason, onReject, onUnreject, onIdentityQc, identityQcAllowed = true, identityQcBusy = false,
  onKeyframeQc, keyframeQcBusy = false, onDelete, deleteBusy = false,
  onManualReview, manualReviewRequest,
}: {
  asset: Asset;
  onPick: () => void;
  rejectedReason?: string;
  onReject?: () => void;
  onUnreject?: () => void;
  onIdentityQc?: () => void;
  identityQcAllowed?: boolean;
  identityQcBusy?: boolean;
  onKeyframeQc?: () => void;
  keyframeQcBusy?: boolean;
  onDelete?: () => void;
  deleteBusy?: boolean;
  manualReviewRequest?: number;
  onManualReview?: (body: { decision: "approve" | "revoke"; reason: string; confirmed: boolean; expectedSignature: string }) => Promise<void>;
}) {
  const [viewing, setViewing] = useState(false);
  const [manualDecision, setManualDecision] = useState<"approve" | "revoke" | null>(null);
  const [manualReason, setManualReason] = useState("");
  const [manualConfirmed, setManualConfirmed] = useState(false);
  const [manualSignature, setManualSignature] = useState("");
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState("");
  const url = mediaUrl(`/api/assets/${asset.id}/file`);
  const rejected = Boolean(rejectedReason);
  const manual = asset.keyframeQc?.manualReview;
  const qcRetry = keyframeQcRetryPresentation(asset.keyframeQc);
  const keyframeBlocked = asset.kind === "image" && !manual?.valid && ["failed", "error", "stale"].includes(asset.keyframeQc?.status ?? "");
  const beginManual = (decision: "approve" | "revoke") => {
    setManualDecision(decision); setManualReason(""); setManualConfirmed(false); setManualError("");
    setManualSignature(asset.keyframeQc?.reviewSignature ?? "");
  };
  useEffect(() => {
    if (manualReviewRequest && onManualReview && keyframeBlocked) beginManual("approve");
  }, [manualReviewRequest]);
  useEffect(() => {
    if (!manualDecision || viewing) return;
    const onEscape = (event: KeyboardEvent) => { if (event.key === "Escape" && !manualBusy) setManualDecision(null); };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [manualDecision, manualBusy, viewing]);
  const submitManual = async () => {
    if (!manualDecision || !onManualReview || !manualReason.trim() || !manualConfirmed || manualBusy) return;
    setManualBusy(true); setManualError("");
    try {
      await onManualReview({ decision: manualDecision, reason: manualReason.trim(), confirmed: true, expectedSignature: manualSignature });
      setManualDecision(null);
    } catch (error) { setManualError(error instanceof Error ? error.message : String(error)); }
    finally { setManualBusy(false); }
  };
  return (
    <>
      <div id={`keyframe-asset-${asset.id}`} className={`asset${asset.selected ? " selected" : ""}${asset.kind === "image" ? " clickable" : ""}`}>
        {asset.kind === "video"
          ? <video
              src={url}
              controls
              loop
              preload="metadata"
              onLoadedMetadata={(event) => { event.currentTarget.muted = false; }}
            />
          : <img src={mediaUrl(`/api/assets/${asset.id}/thumbnail?size=512`)} alt="" title="点击查看全图" loading="lazy" decoding="async" onClick={() => setViewing(true)} />}
        <div className="bar">
          <span>
            {asset.kind} · {asset.width}×{asset.height}
            {asset.kind === "video" && asset.durationMs ? ` · ${(asset.durationMs / 1000).toFixed(1)} 秒` : ""}
            {asset.kind === "video" && asset.manualEditId ? " · 人工精剪" : asset.kind === "video" && !asset.jobId ? " · 外部回传" : ""}
          </span>
          <span className="row" style={{ gap: 4 }}>
            {asset.kind === "video" && asset.identityQc?.status === "passed" && (
              <span className={`tag ${asset.identityQc.report?.overall === "inconclusive" ? "warn" : "ok"}`}>
                {asset.identityQc.report?.overall === "inconclusive" ? "身份 QC 通过 · 有提醒" : "身份 QC 通过"}
              </span>
            )}
            {asset.kind === "video" && asset.identityQc?.status === "failed" && <span className="tag err">身份 QC 未通过</span>}
            {asset.kind === "video" && asset.identityQc?.status === "error" && <span className="tag err">身份 QC 异常</span>}
            {asset.kind === "video" && ["pending", "running"].includes(asset.identityQc?.status ?? "") && <span className="tag warn">身份 QC 中</span>}
            {asset.kind === "image" && asset.keyframeQc?.status === "passed" && <span className="tag ok">自动质检通过</span>}
            {asset.kind === "image" && asset.keyframeQc?.status === "warning" && <span className="tag warn">质检通过 · 有提醒</span>}
            {asset.kind === "image" && asset.keyframeQc?.status === "failed" && <span className="tag err">自动质检未通过</span>}
            {asset.kind === "image" && manual?.valid && <span className="tag ok">人工复核采纳</span>}
            {asset.kind === "image" && manual?.decision === "approve" && !manual.valid && <span className="tag warn">人工复核已失效</span>}
            {asset.kind === "image" && asset.keyframeQc?.status === "error" && <span className={`tag ${qcRetry ? "warn" : "err"}`}>{qcRetry?.label ?? "自动质检异常"}</span>}
            {asset.kind === "image" && asset.keyframeQc?.status === "stale" && <span className="tag warn">跨镜质检待更新</span>}
            {asset.kind === "image" && ["pending", "running"].includes(asset.keyframeQc?.status ?? "") && <span className="tag warn">自动质检中</span>}
            {rejected
              ? <span className="tag err">已驳回</span>
              : asset.selected
                ? <span>已优选</span>
                : keyframeBlocked
                  ? null
                  : <button className="ghost" disabled={deleteBusy} style={{ padding: "2px 8px" }} onClick={onPick}>优选</button>}
            {!rejected && onReject && (
              <button className="ghost" disabled={deleteBusy} style={{ padding: "2px 8px" }} onClick={onReject}>驳回</button>
            )}
            {rejected && onUnreject && (
              <button className="ghost" style={{ padding: "2px 8px" }} onClick={onUnreject}>取消驳回</button>
            )}
            {onDelete && (
              <button className="danger-action" style={{ padding: "2px 8px" }} disabled={deleteBusy} onClick={onDelete}>
                {deleteBusy ? "删除处理中…" : "删除视频"}
              </button>
            )}
            {asset.kind === "image" && (
              <button className="ghost" style={{ padding: "2px 8px" }} onClick={() => setViewing(true)}>看全图</button>
            )}
            {asset.kind === "image" && onKeyframeQc && (
              <button className="ghost" style={{ padding: "2px 8px" }} disabled={keyframeQcBusy} onClick={onKeyframeQc}>
                {keyframeQcBusy ? "检查中…" : asset.keyframeQc ? "重新质检" : "自动质检"}
              </button>
            )}
            {asset.kind === "image" && onManualReview && keyframeBlocked && (
              <button className="primary" style={{ padding: "2px 8px" }} disabled={rejected || manualBusy}
                title={rejected ? "请先取消人工驳回，再复核此图" : "保留自动结论，由人工明确采纳此图"}
                onClick={() => beginManual("approve")}>人工复核并优选</button>
            )}
            {asset.kind === "image" && onManualReview && manual?.decision === "approve" && (
              <button className="ghost" style={{ padding: "2px 8px" }} disabled={manualBusy}
                onClick={() => beginManual("revoke")}>撤销人工采纳</button>
            )}
            {asset.kind === "video" && onIdentityQc && identityQcAllowed && (
              <button className="ghost" style={{ padding: "2px 8px" }} disabled={identityQcBusy} onClick={onIdentityQc}>
                {identityQcBusy ? "检查中…" : asset.identityQc ? "重新身份 QC" : "身份 QC"}
              </button>
            )}
          </span>
        </div>
        {asset.kind === "video" && asset.identityQc && (
          <div className="hint" style={{ padding: "0 9px 9px", color: asset.identityQc.status === "passed" ? "#79d6a3" : "#e5b567", lineHeight: 1.6 }}>
            {asset.identityQc.report?.summary || asset.identityQc.error?.message || "正在抽取真实视频帧并核对人物身份。"}
            {asset.identityQc.report?.characters?.filter((character) => character.status !== "pass")
              .map((character) => ` ${character.name}：${(character.issues ?? []).join("；") || character.evidence || "无法核验"}`)
              .join("") || ""}
            <ReviewEvidence report={asset.identityQc.report} assetId={asset.id} />
          </div>
        )}
        {asset.kind === "image" && asset.keyframeQc && (
          <div className="hint" style={{ padding: "0 9px 9px", color: ["passed", "warning"].includes(asset.keyframeQc.status) ? "#79d6a3" : "#e5b567", lineHeight: 1.6 }}>
            {qcRetry?.message || asset.keyframeQc.report?.summary || asset.keyframeQc.error?.message || "正在使用本次生成的真实参考图核对关键帧候选。"}
            {asset.keyframeQc.report?.hardIssues?.length ? ` 硬门禁：${asset.keyframeQc.report.hardIssues.join("；")}` : ""}
            <ReviewEvidence report={asset.keyframeQc.report} assetId={asset.id}
              stale={asset.keyframeQc.status === "stale"} references={asset.keyframeQc.references} />
            {asset.keyframeQc.report?.warnings?.length ? ` 提醒：${asset.keyframeQc.report.warnings.join("；")}` : ""}
          </div>
        )}
        {asset.kind === "image" && manual && (
          <div className="hint" style={{ padding: "0 9px 9px", lineHeight: 1.6 }}>
            {manual.decision === "revoke" ? "人工采纳已撤销" : manual.valid ? "人工决定生效" : "上下文或驳回状态已变化，需重新复核"}
            ：{manual.reason} · {new Date(manual.createdAt).toLocaleString()}
            <details><summary>复核时保留的自动结论</summary>
              {keyframeQcRetryPresentation(manual.reviewedQc)?.message || manual.reviewedQc.report?.summary || manual.reviewedQc.error?.message || manual.reviewedQc.status}
              {manual.reviewedQc.report?.hardIssues?.length ? `；${manual.reviewedQc.report.hardIssues.join("；")}` : ""}
              <ReviewEvidence report={manual.reviewedQc.report} assetId={asset.id} />
            </details>
          </div>
        )}
        {rejectedReason && (
          <div className="hint" style={{ padding: "0 9px 9px", color: "#e5b567", lineHeight: 1.6 }}>
            驳回理由：{rejectedReason}
          </div>
        )}
      </div>
      {manualDecision && !viewing && (
        <div className="management-confirm-backdrop" role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget && !manualBusy) setManualDecision(null); }}>
          <form className="management-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby={`manual-qc-${asset.id}`}
            style={{ maxHeight: "85vh", overflowY: "auto" }}
            onSubmit={(event) => { event.preventDefault(); void submitManual(); }}>
            <h2 id={`manual-qc-${asset.id}`}>{manualDecision === "approve" ? "人工复核并优选关键帧" : "撤销人工采纳"}</h2>
            <p>{manualDecision === "approve"
              ? "请先查看全图并核对当前剧情、资产和前后镜连续性。确认后此图将作为优选供下游使用，AI 原报告仍保留；输入变化后需重新复核，不会自动替您续跑已暂停的流水线。"
              : "将取消此图的人工放行及优选。若流水线正在运行，会暂停并保留检查点，不自动补图。"}</p>
            <p className="hint">自动结论：{qcRetry?.message || asset.keyframeQc?.report?.summary || asset.keyframeQc?.error?.message}
              {asset.keyframeQc?.report?.hardIssues?.length ? `；${asset.keyframeQc.report.hardIssues.join("；")}` : ""}</p>
            <button type="button" className="ghost" onClick={() => setViewing(true)}>查看全图</button>
            <label><span>复核理由（必填）</span>
              <textarea autoFocus rows={3} maxLength={2000} value={manualReason} disabled={manualBusy}
                placeholder="例如：已逐格核对，人物与前镜一致，AI 将合法分隔线误判为拼贴" onChange={(event) => setManualReason(event.target.value)} />
            </label>
            <label className="row"><input type="checkbox" checked={manualConfirmed} disabled={manualBusy} onChange={(event) => setManualConfirmed(event.target.checked)} />
              {manualDecision === "approve" ? "我已人工检查并确认采纳此图，了解上述风险" : "我确认撤销人工采纳"}</label>
            {manualError && <p className="error">{manualError}</p>}
            <div className="management-confirm-actions">
              <button type="button" className="ghost" disabled={manualBusy} onClick={() => setManualDecision(null)}>取消</button>
              <button type="submit" className="primary" disabled={!manualReason.trim() || !manualConfirmed || manualBusy}>
                {manualBusy ? "保存中…" : manualDecision === "approve" ? "确认人工复核并优选" : "确认撤销"}</button>
            </div>
          </form>
        </div>
      )}
      {viewing && (
        <Lightbox
          url={url}
          kind={asset.kind}
          title={asset.kind === "image" ? "关键帧总图" : "视频"}
          meta={`${asset.width}×${asset.height}${asset.bytes ? ` · ${(asset.bytes / 1024 / 1024).toFixed(2)}MB` : ""}${asset.selected ? " · 已优选" : ""}`}
          actions={rejected && onUnreject ? (
            <button className="primary" onClick={() => { setViewing(false); onUnreject(); }}>取消驳回</button>
          ) : null}
          onClose={() => setViewing(false)}
        />
      )}
    </>
  );
}

export type TaskCenterStatus = "queued" | "running" | "paused" | "attention" | "succeeded" | "failed" | "cancelled" | "waiting-upload";

export const DISTRIBUTION_STATUS_LABEL: Record<DistributionTask["status"], string> = {
  draft: "待编排",
  awaiting_manual_publish: "等待人工发布",
  queued_prepare: "等待网页接管",
  preparing: "上传视频与封面",
  awaiting_confirmation: "自动复核待提交",
  queued_publish: "等待平台发布",
  publishing: "正在提交平台",
  queued_reconcile: "等待核对平台",
  reconciling: "正在核对平台",
  platform_reviewing: "平台审核中",
  platform_scheduled: "平台定时发布中",
  published: "平台发布完成",
  rejected: "平台审核退回",
  needs_revision: "平台要求修改",
  failed: "发布失败",
  cancelled: "已取消",
};

export function distributionPlatformLabel(task: Pick<DistributionTask, "platform">) {
  return task.platform === "xiaohongshu" ? "小红书" : task.platform === "douyin" ? "抖音" : task.platform === "bilibili" ? "哔哩哔哩" : "快手";
}

export function distributionTaskCenterStatus(task: Pick<DistributionTask, "status">): TaskCenterStatus {
  if (task.status === "queued_prepare" || task.status === "queued_publish" || task.status === "queued_reconcile") return "queued";
  if (task.status === "preparing" || task.status === "publishing" || task.status === "reconciling") return "running";
  if (task.status === "draft" || task.status === "awaiting_manual_publish" || task.status === "awaiting_confirmation" || task.status === "platform_reviewing" || task.status === "platform_scheduled" || task.status === "rejected" || task.status === "needs_revision") return "attention";
  if (task.status === "published") return "succeeded";
  return task.status === "cancelled" ? "cancelled" : "failed";
}

export function distributionTaskProgress(task: Pick<DistributionTask, "status">): number | null {
  const progress: Partial<Record<DistributionTask["status"], number>> = {
    draft: 0.05, awaiting_manual_publish: 0.8, queued_prepare: 0.12, preparing: 0.45, awaiting_confirmation: 0.75,
    queued_publish: 0.82, publishing: 0.92, queued_reconcile: 0.84, reconciling: 0.94,
    platform_reviewing: 0.96, platform_scheduled: 0.97, rejected: 0.96, needs_revision: 0.96, published: 1,
  };
  return progress[task.status] ?? null;
}
