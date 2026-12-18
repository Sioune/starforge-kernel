import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { mediaUrl } from "./media-source.ts";
import { startPolling } from "./polling.ts";
import { createDraftReadFence, type DraftReadToken } from "./draft-read-fence.ts";
import { assetStoryControls, assetStoryIssueFromError, type AssetStoryIssue } from "./asset-story-controls.ts";
import { assetCandidateSetupLocked } from "./asset-candidate-access.ts";
import { type AssetListItem } from "./api.ts";
import { api, type AssetCandidate, type AssetCategory, type AssetItem, type Job, type AssetEvent, type Rejection } from "./api.ts";
import { resolveAutomationMode } from "../../src/shared/automation-mode.ts";
import { useAsync, ASSET_CATEGORY_META, categoryOptionsFor, CATEGORY_ORDER, KIND_LABEL, ErrorLine, ITEM_TYPE_LABEL, statusClass, STATUS_LABEL, Crumbs, categoryLabel, ProjectScopeContext, profilesForMode, useEnginePreference, engineProfileLabel, Lightbox } from "./app-shared.tsx";

export function AssetLibraryView({ dramaId, onDramaChange }: { dramaId: string; onDramaChange: (id: string) => void }) {
  const dramas = useAsync(() => api.dramas(), []);
  const [kind, setKind] = useState("");
  const [category, setCategory] = useState("");
  const [onlyPending, setOnlyPending] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => { const timer=setTimeout(() => setSearch(query),300); return () => clearTimeout(timer); },[query]);
  const scope = JSON.stringify([dramaId,kind,category,onlyPending,search]);
  const [page, setPage] = useState<{ scope: string; cursor?: string; history: Array<string | undefined> }>({ scope, history: [] });
  const cursor = page.scope === scope ? page.cursor : undefined;

  // 记忆上次选的漫剧；若它已被删除则回落到第一个，避免选中不存在的 id 导致列表空白
  useEffect(() => {
    const list = dramas.data?.dramas ?? [];
    if (list.length === 0) return;
    const stillExists = list.some((d) => d.id === dramaId);
    if (!dramaId || !stillExists) {
      const next = list[0].id;
      onDramaChange(next);
    }
  }, [dramas.data, dramaId, onDramaChange]);

  const { data, error, reload } = useAsync(
    () => (dramaId ? api.assetPage(dramaId, { kind: kind || undefined, category: category || undefined, pending: onlyPending, q: search, cursor })
      : Promise.resolve({ items: [] as AssetListItem[], nextCursor: null, filteredTotal: 0, filteredApproved: 0, totals: { total: 0, approved: 0 }, categories: [] as Array<{category:string;n:number}> })),
    [dramaId, kind, category, onlyPending, search, cursor],
  );

  useEffect(() => {
    if (category && kind && ASSET_CATEGORY_META[category as AssetCategory]?.kind !== kind) setCategory("");
  }, [kind, category]);

  const filteredItems = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase("zh-CN");
    return (data?.items ?? []).filter((item) => {
      if (kind && item.kind !== kind) return false;
      if (category && item.category !== category) return false;
      if (onlyPending && item.status === "approved") return false;
      if (keyword && !`${item.uid} ${item.title} ${item.entityName}`.toLocaleLowerCase("zh-CN").includes(keyword)) return false;
      return true;
    });
  }, [data, kind, category, onlyPending, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, Map<string, AssetListItem[]>>();
    for (const item of filteredItems) {
      const categories = map.get(item.kind) ?? new Map<string, AssetListItem[]>();
      const list = categories.get(item.category) ?? [];
      list.push(item);
      categories.set(item.category, list);
      map.set(item.kind, categories);
    }
    return map;
  }, [filteredItems]);

  const setDrama = (id: string) => {
    onDramaChange(id);
  };

  const approvedCount = data?.totals.approved ?? 0;
  const pendingCount = (data?.totals.total ?? 0) - approvedCount;
  const availableCategories = kind ? categoryOptionsFor(kind) : CATEGORY_ORDER;

  return (
    <>
      <header className="asset-library-head">
        <div>
          <span className="section-eyebrow">制作资产中枢</span>
          <h1>资产库</h1>
          <p className="sub">按种类、业务分类与实体维护视觉锚点。AI 挂载会沿用同一套分类，减少找错和重复创建。</p>
        </div>
        <div className="asset-library-metrics" aria-label="资产库统计">
          <span><strong>{data?.totals.total ?? 0}</strong><small>资产条目</small></span>
          <span><strong>{approvedCount}</strong><small>已批准</small></span>
          <span className={pendingCount ? "needs-attention" : ""}><strong>{pendingCount}</strong><small>待处理</small></span>
        </div>
      </header>
      <div className="row" aria-label="资产分页">
        <span className="hint">匹配 {data?.filteredTotal ?? 0} 条 · 当前页最多 60 条</span>
        <button disabled={page.scope !== scope || page.history.length === 0} onClick={() => setPage(current => ({ scope, cursor: current.history.at(-1), history: current.history.slice(0,-1) }))}>上一页</button>
        <button disabled={!data?.nextCursor} onClick={() => setPage(current => ({ scope, cursor: data?.nextCursor ?? undefined, history: [...(current.scope === scope ? current.history : []), cursor] }))}>下一页</button>
      </div>

      <section className="asset-filter-bar" aria-label="资产筛选">
        <label className="asset-filter-field asset-filter-field--project">
          <span>当前漫剧</span>
          <select value={dramaId} onChange={(e) => setDrama(e.target.value)}>
            {(dramas.data?.dramas ?? []).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
          </select>
        </label>
        <label className="asset-filter-field">
          <span>二级分类</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">全部种类</option>
            {Object.entries(KIND_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </label>
        <label className="asset-filter-field">
          <span>三级分类</span>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">全部业务分类</option>
            {availableCategories.map((value) => (
              <option key={value} value={value}>{ASSET_CATEGORY_META[value].label}</option>
            ))}
          </select>
        </label>
        <label className="asset-filter-field asset-filter-field--search">
          <span>快速查找</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="名称、标题或 UID" />
        </label>
        <label className={`pending-toggle${onlyPending ? " active" : ""}`}>
          <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} />
          <span>只看待处理</span>
        </label>
        <button className="asset-refresh" onClick={reload} title="刷新资产库">↻</button>
      </section>

      <div className="asset-taxonomy-strip" aria-label="三级分类概览">
        {availableCategories.map((value) => {
          const meta = ASSET_CATEGORY_META[value];
          const count = data?.categories.find(item => item.category === value)?.n ?? 0;
          return (
            <button key={value} className={category === value ? "active" : ""}
              onClick={() => setCategory((current) => current === value ? "" : value)}>
              <span>{meta.label}</span><strong>{count}</strong>
            </button>
          );
        })}
      </div>

      <ErrorLine text={error} />
      {grouped.size === 0 && (
        <div className="empty">当前条件下没有资产。可以清除筛选，或从剧集页让 AI 分析并创建资产清单。</div>
      )}

      {[...grouped.entries()].map(([k, categories]) => (
        <section className="asset-kind-section" key={k}>
          <header>
            <div><span className="asset-kind-index">{String([...grouped.keys()].indexOf(k) + 1).padStart(2, "0")}</span><h2>{KIND_LABEL[k] ?? k}</h2></div>
            <span>{[...categories.values()].reduce((total, items) => total + items.length, 0)} 条</span>
          </header>
          <div className="asset-category-grid">
            {[...categories.entries()].sort((a, b) => CATEGORY_ORDER.indexOf(a[0] as AssetCategory) - CATEGORY_ORDER.indexOf(b[0] as AssetCategory)).map(([categoryKey, items]) => {
              const meta = ASSET_CATEGORY_META[categoryKey as AssetCategory];
              return (
                <article className="asset-category-panel" key={categoryKey}>
                  <div className="asset-category-title">
                    <div><h3>{meta?.label ?? categoryKey}</h3><p>{meta?.description ?? "业务分类"}</p></div>
                    <span>{items.length}</span>
                  </div>
                  <div className="asset-rows">
                    {items.map((item) => (
                      <a
                        className={`asset-row${item.approvedAssetId ? " has-preferred" : ""}`}
                        key={item.id}
                        href={`#/asset/${item.id}`}
                        title={item.approvedAssetId ? "已有优选结果" : undefined}
                      >
                        <span className="asset-row__identity">
                          <span className="code mono">{item.uid}</span>
                          <span className="asset-row__title">
                            {item.approvedAssetId && <span className="asset-complete-dot" aria-label="已有优选结果" />}
                            <strong>{item.title}</strong>
                          </span>
                          <small>{ITEM_TYPE_LABEL[item.itemType] ?? item.itemType}{item.variant !== "A" && ` · 变体 ${item.variant}`}</small>
                        </span>
                        <span className="asset-row__state">
                          {item.rejectionCount ? <span className="tag warn">规避 {item.rejectionCount} 条</span> : null}
                          <span className={`tag ${statusClass(item.status)}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
                        </span>
                      </a>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </>
  );
}

export function EntityView({ kind, code, dramaId }: { kind: string; code: string; dramaId: string }) {
  const scope = JSON.stringify([dramaId, kind, code]);
  const [page, setPage] = useState<{ scope: string; cursor?: string; history: Array<string | undefined> }>({ scope, history: [] });
  const cursor = page.scope === scope ? page.cursor : undefined;
  const { data, error } = useAsync(
    () => api.assetPage(dramaId, { kind, entityKey: code, cursor }),
    [dramaId, kind, code, cursor],
  );

  const items = (data?.items ?? []).filter((i) => (i.entityCode || i.entityName) === code);
  const entityName = items[0]?.entityName ?? code;
  const total = data?.filteredTotal ?? 0, approved = data?.filteredApproved ?? 0;
  const entityCategory = items[0]?.category;

  return (
    <>
      <Crumbs items={[
        { label: "资产库", href: "#/assets" },
        { label: KIND_LABEL[kind] ?? kind, href: "#/assets" },
        ...(entityCategory ? [{ label: categoryLabel(entityCategory), href: "#/assets" }] : []),
        { label: entityName },
      ]} />
      <h1>{entityName}</h1>
      <p className="sub">
        {entityCategory ? `${categoryLabel(entityCategory)} · ` : ""}共 {total} 个条目 · 已批准 {approved} · 待处理 {total - approved}
      </p>
      <ErrorLine text={error} />

      {items.length === 0 && <div className="empty">该实体下没有资产条目。</div>}

      <div className="list">
        {items.map((i) => (
          <a className="item" key={i.id} href={`#/asset/${i.id}`} title={i.approvedAssetId ? "已有优选结果" : undefined}>
            <span>
              {i.approvedAssetId && <span className="asset-complete-dot asset-complete-dot--inline" aria-label="已有优选结果" />}
              <span className="code mono">{i.uid}</span>
              <span style={{ marginLeft: 8 }}>{i.title}</span>
              <span className="hint" style={{ marginLeft: 8 }}>
                {ITEM_TYPE_LABEL[i.itemType] ?? i.itemType}
                {i.variant !== "A" && ` · 变体 ${i.variant}`} · {i.aspectRatio}
              </span>
            </span>
            <span className="row" style={{ gap: 8 }}>
              {(i.dependencies ?? []).length > 0 && (
                <span className="hint">
                  依赖 {(i.dependencies ?? []).map((d) => d.upstream?.status === "approved" ? "✓" : "○").join("")}
                </span>
              )}
              {i.rejectionCount ? <span className="tag warn">规避 {i.rejectionCount} 条</span> : null}
              <span className={`tag ${statusClass(i.status)}`}>{STATUS_LABEL[i.status] ?? i.status}</span>
            </span>
          </a>
        ))}
      </div>
      {total > 60 && <div className="row" style={{ justifyContent: "space-between", marginTop: 12 }}>
        <span className="hint">每页最多 60 个条目 · 第 {(page.scope === scope ? page.history.length : 0) + 1} 页</span>
        <div className="row">
          <button disabled={page.scope !== scope || page.history.length === 0} onClick={() => setPage(current => ({
            scope, cursor: current.history.at(-1), history: current.history.slice(0, -1),
          }))}>上一页</button>
          <button disabled={!data?.nextCursor} onClick={() => setPage(current => ({ scope, cursor: data!.nextCursor!,
            history: [...(current.scope === scope ? current.history : []), cursor],
          }))}>下一页</button>
        </div>
      </div>}
    </>
  );
}

export function AssetItemDetail({ itemId, reviewJobId }: { itemId: string; reviewJobId?: string }) {
  const { data, error, reload } = useAsync(() => api.assetItem(itemId), [itemId]);
  const project = useContext(ProjectScopeContext);
  const automationMode = resolveAutomationMode(project.enginePreferences);
  const imageProfiles = useAsync(() => api.profilesByCapability("image"), []);
  const textProfiles = useAsync(() => api.profilesByCapability("text"), []);
  const allowedImageProfiles = profilesForMode(imageProfiles.data?.profiles ?? [], automationMode, "image");
  const allowedTextProfiles = profilesForMode(textProfiles.data?.profiles ?? [], automationMode, "text");
  const [prompt, setPrompt] = useState("");
  const [negativePrompt, setNegativePrompt] = useState("");
  const [assetCategory, setAssetCategory] = useState<AssetCategory>("character-supporting");
  const [aliasesText, setAliasesText] = useState("");
  const [distinctText, setDistinctText] = useState("");
  const [locksText, setLocksText] = useState("");
  type DraftField = "prompt" | "negative" | "category" | "aliases" | "distinct" | "locks";
  type BriefReads = { prompt: DraftReadToken<DraftField>; negative: DraftReadToken<DraftField> };
  const draftFence = useMemo(() => createDraftReadFence<DraftField>(), [itemId]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const briefReads = useRef<BriefReads | null>(null);
  const [deferredBrief, setDeferredBrief] = useState<{ prompt: string; negativePrompt: string } | null>(null);
  const [imageProfileId, setImageProfileId] = useEnginePreference("kernel.engine.asset-candidate.image", "image-codex-local");
  const [briefProfileId, setBriefProfileId] = useEnginePreference("kernel.engine.asset-brief.text", "text-codex-local");
  const [briefJob, setBriefJob] = useState<string | null>(null);
  const briefReadOnly = useRef(false);
  const [pendingBriefResult, setPendingBriefResult] = useState<string | null>(null);
  const [briefNote, setBriefNote] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState("");
  const [storyFailure, setStoryFailure] = useState<{ itemId: string; issue: AssetStoryIssue } | null>(null);
  const currentItem = useRef(itemId);
  currentItem.current = itemId;
  const storyControls = assetStoryControls(data, itemId, storyFailure);
  const [rejecting, setRejecting] = useState<AssetCandidate | null>(null);
  const [reason, setReason] = useState("");
  const [viewing, setViewing] = useState<AssetCandidate | null>(null);
  const [unapproving, setUnapproving] = useState(false);
  const [unapproveReason, setUnapproveReason] = useState("");
  const loaded = useRef("");
  const restoredBriefJob = useRef("");

  useEffect(() => {
    if (data?.item.id === itemId && loaded.current !== itemId) {
      if (draftFence.pristine("prompt")) setPrompt(data.item.prompt);
      if (draftFence.pristine("negative")) setNegativePrompt(data.item.negativePrompt);
      if (draftFence.pristine("category")) setAssetCategory(data.item.category);
      try {
        const continuity = (JSON.parse(data.item.specJson || "{}") as { continuity?: { aliases?: string[]; distinctFrom?: string[]; locks?: string[] } }).continuity;
        if (draftFence.pristine("aliases")) setAliasesText(Array.isArray(continuity?.aliases) ? continuity.aliases.join("\n") : "");
        if (draftFence.pristine("distinct")) setDistinctText(Array.isArray(continuity?.distinctFrom) ? continuity.distinctFrom.join("\n") : "");
        if (draftFence.pristine("locks")) setLocksText(Array.isArray(continuity?.locks) ? continuity.locks.join("\n") : "");
      } catch {
        if (draftFence.pristine("aliases")) setAliasesText("");
        if (draftFence.pristine("distinct")) setDistinctText("");
        if (draftFence.pristine("locks")) setLocksText("");
      }
      setBriefJob(null);
      setBriefNote("");
      restoredBriefJob.current = "";
      loaded.current = data.item.id;
    }
  }, [data, itemId, draftFence]);

  const item = data?.item;
  const selectedImageProfile = (imageProfiles.data?.profiles ?? []).find((profile) => profile.id === imageProfileId);
  const imageUsesCodex = selectedImageProfile?.adapter === "codex-image-agent" || selectedImageProfile?.adapter === "antigravity-image-agent" || selectedImageProfile?.adapter === "gemini-app-image-agent" || imageProfileId === "image-codex-local";
  const selectedBriefProfile = (textProfiles.data?.profiles ?? []).find((profile) => profile.id === briefProfileId);
  const briefUsesCodex = selectedBriefProfile?.adapter === "codex-agent" || selectedBriefProfile?.adapter === "antigravity-agent" || briefProfileId === "text-codex-local";
  const hasActiveJob = data?.candidates.some(() => false) ?? false;
  useEffect(() => {
    if (item?.status === "generating" || hasActiveJob) {
      return startPolling(reload, 2000, false);
    }
  }, [item?.status, hasActiveJob, reload]);

  const save = async () => {
    const submitted = draftFence.captureWrite(["prompt", "negative", "category"]);
    setBusy("save"); setLocalError(""); setNote("");
    try {
      await api.updateAssetItem(itemId, { prompt, negativePrompt, category: assetCategory });
      if (!draftFence.isOpen()) return;
      setNote(draftFence.isCurrentWrite(submitted) ? "已保存"
        : "已保存提交时的资产设定；保存期间的新修改已保留，尚未保存。");
      reload();
    } catch (e) { if (draftFence.isOpen()) setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isOpen()) setBusy(""); }
  };

  const saveContinuity = async () => {
    const submitted = draftFence.captureWrite(["aliases", "distinct", "locks"]);
    setBusy("continuity"); setLocalError(""); setNote("");
    try {
      await api.updateAssetContinuity(itemId, {
        aliases: aliasesText.split(/\r?\n|[、，,]/u).map((value) => value.trim()).filter(Boolean),
        distinctFrom: distinctText.split(/\r?\n|[、，,]/u).map((value) => value.trim()).filter(Boolean),
        locks: locksText.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean),
      });
      if (!draftFence.isOpen()) return;
      setNote(draftFence.isCurrentWrite(submitted)
        ? "实体别名与跨镜固定属性已保存，后续挂载和生成将使用这些约束。"
        : "已保存提交时的连续性契约；保存期间的新修改已保留，尚未保存。");
      reload();
    } catch (e) { if (draftFence.isOpen()) setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isOpen()) setBusy(""); }
  };

  const acceptBriefResult = useCallback((result: { prompt: string; negativePrompt: string }, message: string, reads: BriefReads) => {
    if (!draftFence.canApply(reads.prompt) || !draftFence.canApply(reads.negative)) {
      setDeferredBrief(result);
      setBriefNote("AI 设定已完成；当前手动修改已保留，可查看结果后自行载入。");
      reload();
      return;
    }
    draftFence.changed("prompt"); draftFence.changed("negative");
    setPrompt(result.prompt);
    setNegativePrompt(result.negativePrompt);
    setDeferredBrief(null);
    setBriefNote(message);
    setNote("AI 资产设定已自动批准并回写，现在可以生成资产候选。");
    reload();
  }, [reload, draftFence]);

  const designBrief = async () => {
    briefReadOnly.current = false; setPendingBriefResult(null); setBriefJob(null);
    const reads = { prompt: draftFence.capture("prompt", true), negative: draftFence.capture("negative", true) };
    briefReads.current = reads;
    setBusy("brief"); setLocalError(""); setBriefNote("");
    try {
      const result = await api.designAssetBrief(itemId, briefProfileId || undefined);
      if (result.mode === "background") {
        setBriefJob(result.job.id);
        setBriefNote(`已交给「${result.job.profileLabel}」在后台完善资产设定。`);
        window.dispatchEvent(new CustomEvent<Job>("starforge:job-created", { detail: result.job }));
      } else {
        acceptBriefResult(
          result.result,
          `「${result.result.profileLabel ?? "AI 引擎"}」已完成资产设定，并已按默认规则审批通过。`,
          reads,
        );
      }
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  useEffect(() => {
    if (!briefJob) return;
    let active = true;
    const readOnly = briefReadOnly.current;
    const reads = briefReads.current ?? { prompt: draftFence.capture("prompt"), negative: draftFence.capture("negative") };
    briefReads.current = reads;
    const poll = async () => {
      try {
        const task = await api.assetBriefTask(itemId, briefJob, readOnly);
        if (!active) return;
        if (task.status === "pending") {
          setPendingBriefResult(task.job.id);
          setBriefNote("原任务尚无当前版本的已处理结果。查看页面不会补做批准或重试；自动化由后台继续，手动任务可继续处理。");
          return;
        }
        setPendingBriefResult(null);
        if (task.status === "queued" || task.status === "running") {
          setBriefNote(task.status === "queued" ? "资产设定任务正在排队。" : "AI 正在结合视觉母系统、相关分镜与上游资产完善设定。 ");
          return;
        }
        if (task.status === "retrying") {
          setBriefJob(task.job.id);
          setBriefNote(task.note ?? "首轮结果未通过校验，正在自动修正。 ");
          return;
        }
        setBriefJob(null);
        if (task.status === "cancelled") {
          setLocalError(""); setBriefNote("原任务已取消，不会自动恢复或重新提交。");
          return;
        }
        if (task.status === "succeeded" && task.result) {
          acceptBriefResult(
            task.result,
            `「${task.result.profileLabel ?? task.job.profileLabel}」已完成资产设定，并已自动批准回写。`,
            reads,
          );
          return;
        }
        setLocalError(task.error?.message ?? "资产设定任务没有返回可用结果");
      } catch (e) {
        if (!active) return;
        setBriefJob(null);
        setLocalError(e instanceof Error ? e.message : String(e));
      }
    };
    const stop = startPolling(poll, 2000);
    return () => { active = false; stop(); };
  }, [briefJob, itemId, acceptBriefResult, draftFence, pendingBriefResult]);

  // Historical links only observe. Advancing an unreconciled result requires
  // an explicit command; opening a page cannot approve or retry old work.
  useEffect(() => {
    if (!reviewJobId || data?.item.id !== itemId || restoredBriefJob.current === reviewJobId) return;
    restoredBriefJob.current = reviewJobId;
    let active = true;
    const reads = { prompt: draftFence.capture("prompt"), negative: draftFence.capture("negative") };
    setBriefNote("正在恢复资产设定任务…");
    setLocalError("");

    api.assetBriefTask(itemId, reviewJobId, true)
      .then((task) => {
        if (!active) return;
        if (task.status === "pending") {
          briefReads.current = reads; briefReadOnly.current = true;
          setBriefJob(task.job.id);
          setPendingBriefResult(task.job.id);
          setBriefNote("原任务尚无当前版本的已处理结果。查看页面不会补做批准或重试；自动化由后台继续，手动任务可继续处理。");
          return;
        }
        if (task.status === "queued" || task.status === "running" || task.status === "retrying") {
          briefReads.current = reads;
          briefReadOnly.current = true;
          setBriefJob(task.job.id);
          setBriefNote(task.note ?? "已恢复资产设定任务，正在等待最终结果。");
          return;
        }
        setBriefJob(null);
        if (task.status === "cancelled") {
          setLocalError(""); setBriefNote("原任务已取消，不会自动恢复或重新提交。");
          return;
        }
        if (task.status === "succeeded" && task.result) {
          acceptBriefResult(
            task.result,
            `已恢复「${task.result.profileLabel ?? task.job.profileLabel}」完成的资产设定；该设定已自动批准回写。`,
            reads,
          );
          return;
        }
        setLocalError(task.error?.message ?? "资产设定任务没有返回可用结果");
      })
      .catch((e: unknown) => {
        if (!active) return;
        setBriefJob(null);
        setLocalError(e instanceof Error ? e.message : String(e));
      });

    return () => { active = false; };
  }, [reviewJobId, data?.item.id, itemId, acceptBriefResult, draftFence]);

  const generate = async () => {
    setBusy("gen"); setLocalError(""); setNote(""); setStoryFailure(null);
    try {
      const res = await api.generateAssetItem(itemId, { profileId: imageProfileId || undefined });
      if (res.job) {
        window.dispatchEvent(new CustomEvent<Job>("starforge:job-created", { detail: res.job }));
      }
      if (res.error) {
        setLocalError(res.error.message);
        return;
      }
      setNote(
        `${res.job?.profileLabel ? `已通过「${res.job.profileLabel}」发起生成` : "已发起生成"}` +
          `${res.referenceCount ? `（自动引用 ${res.referenceCount} 张上游已批准资产）` : ""}` +
          `${res.avoidCount ? `，本次规避 ${res.avoidCount} 条历史问题` : ""}`,
      );
      reload();
    } catch (e) {
      if (currentItem.current !== itemId) return;
      const issue = assetStoryIssueFromError(e);
      setStoryFailure(issue ? { itemId, issue } : null);
      setLocalError(e instanceof Error ? e.message : String(e));
      // A failed preflight can reveal mounts made after this page was opened.
      // Re-read controls without resetting unsaved prompt/alias edits.
      await reload();
    }
    finally { if (currentItem.current === itemId) setBusy(""); }
  };

  const approve = async (assetId: string) => {
    setLocalError(""); setNote("");
    try { await api.approveAssetItem(itemId, assetId); setNote("已批准为正式版"); reload(); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  const doReject = async () => {
    if (!rejecting) return;
    setLocalError("");
    try {
      await api.rejectAssetItem(itemId, rejecting.id, reason);
      setRejecting(null);
      setReason("");
      setNote("已驳回；理由已加入「需避免」，下次生成会自动带上");
      reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  const cancelRejections = async (rejections: Rejection[]) => {
    if (rejections.length === 0) return;
    setLocalError("");
    setNote("");
    try {
      await Promise.all(rejections.map((rejection) => api.resolveRejection(rejection.id, true)));
      setNote("已取消驳回；候选恢复为可审核状态，原驳回理由保留在历史记录中");
      reload();
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    }
  };

  const doUnapprove = async () => {
    setLocalError("");
    try {
      await api.unapproveAssetItem(itemId, unapproveReason);
      setUnapproving(false);
      setUnapproveReason("");
      setNote("已撤下正式版，回到待审；理由已加入下一轮 AI 完善和生图的造型反馈，并保留审计记录");
      reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  const activeRejections = (data?.rejections ?? []).filter((r: Rejection) => !r.resolved);
  const resolvedRejections = (data?.rejections ?? []).filter((r: Rejection) => r.resolved);
  const activeRejectionsByAsset = useMemo(() => {
    const map = new Map<string, Rejection[]>();
    for (const rejection of activeRejections) {
      if (!rejection.assetId) continue;
      const list = map.get(rejection.assetId) ?? [];
      list.push(rejection);
      map.set(rejection.assetId, list);
    }
    return map;
  }, [activeRejections]);
  const viewingRejections = viewing ? activeRejectionsByAsset.get(viewing.id) ?? [] : [];

  if (!item) {
    return (
      <>
        <Crumbs items={[{ label: "资产库", href: "#/assets" }, { label: "载入中…" }]} />
        <ErrorLine text={error} />
      </>
    );
  }

  const genOk = data?.generation.ok ?? false;
  const candidateSetupLocked = assetCandidateSetupLocked(data);
  const blockedBy = data?.generation.error;
  const hasUnsavedDesign = prompt !== item.prompt || negativePrompt !== item.negativePrompt || assetCategory !== item.category;
  let savedContinuity = { aliases: [] as string[], distinctFrom: [] as string[], locks: [] as string[] };
  try {
    const parsed = JSON.parse(item.specJson || "{}") as { continuity?: { aliases?: string[]; distinctFrom?: string[]; locks?: string[] } };
    savedContinuity = {
      aliases: Array.isArray(parsed.continuity?.aliases) ? parsed.continuity.aliases : [],
      distinctFrom: Array.isArray(parsed.continuity?.distinctFrom) ? parsed.continuity.distinctFrom : [],
      locks: Array.isArray(parsed.continuity?.locks) ? parsed.continuity.locks : [],
    };
  } catch { /* historical malformed notes */ }
  const hasUnsavedContinuity = aliasesText.trim() !== savedContinuity.aliases.join("\n")
    || distinctText.trim() !== savedContinuity.distinctFrom.join("\n")
    || locksText.trim() !== savedContinuity.locks.join("\n");

  return (
    <>
      <Crumbs items={[{ label: "资产库", href: "#/assets" }, { label: item.uid }]} />
      <div className="between">
        <h1 style={{ marginBottom: 4 }}>{item.title}</h1>
        <span className="row" style={{ gap: 8 }}>
          <span className={`tag ${statusClass(item.status)}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
          {item.status === "approved" && (
            <button className="ghost" onClick={() => { setUnapproving(true); setUnapproveReason(""); }}>
              撤下正式版
            </button>
          )}
        </span>
      </div>
      <p className="sub">
        <span className="mono">{item.uid}</span> · {categoryLabel(item.category)} · {ITEM_TYPE_LABEL[item.itemType] ?? item.itemType} ·
        {" "}{item.entityName} · 变体 {item.variant} · {item.aspectRatio}
        {item.dramaId === null && <span className="tag" style={{ marginLeft: 8 }}>全局共享</span>}
      </p>
      <ErrorLine text={error} />
      <ErrorLine text={localError} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      {storyControls && <div className="card" style={{ borderColor: "#8a6929" }}>
        <h2>道具出场与人工确认 · 可在此处理</h2>
        <p className="hint">{storyControls.historical ? "最近一次生成拦截（可重新检查当前状态）：" : ""}{storyControls.issue?.reason ?? "当前资产准备检查没有拦截；仍可在这里查看关联分镜并人工裁定，无需通过填写别名来解锁。"}</p>
        <p className="hint">特批只解除所选分镜的道具剧情检查，不会发起付费生成，也不代替资产审核。共享资产有一处确认用途即可准备，其他镜头的剧情检查仍保留。</p>
        {storyControls.shots.map(shot => <div className="row" key={shot.shotId}>
          <a href={`#/shot/${shot.shotId}`}>{shot.code} {shot.title}</a>
          <button className="primary" disabled={Boolean(busy)} onClick={async () => {
            setBusy("story-approval"); setLocalError(""); setNote("");
            try {
              await api.setPropContinuityApproval(shot.shotId, true);
              if (currentItem.current !== itemId) return;
              setStoryFailure(null);
              await reload();
              if (currentItem.current !== itemId) return;
              setNote(`${shot.code} 已人工特批，道具剧情检查已解除。请使用下方生成按钮继续；本次确认未提交生图。`);
            } catch (e) { if (currentItem.current === itemId) setLocalError(e instanceof Error ? e.message : String(e)); }
            finally { if (currentItem.current === itemId) setBusy(""); }
          }}>人工特批 {shot.code}，按当前方案继续</button>
        </div>)}
        <button disabled={Boolean(busy)} onClick={() => { setStoryFailure(null); setLocalError(""); void reload(); }}>重新检查当前状态</button>
      </div>}

      {/* 依赖 */}
      <div className="card">
        <h2>上游依赖</h2>
        {item.kind === "character" && item.itemType === "stage-outfit" && (
          <p className="prompt-write-note" style={{ marginTop: 0 }}>
            全身造型必须继承同角色的面部锚点。生成时会保留全身造型提示词，并在其后追加面部身份提示词与批准图作为补充约束。
          </p>
        )}
        {data?.dependencies.length === 0 && <p className="hint">没有依赖（可作为根资产）</p>}
        {data?.dependencies.map((d) => (
          <div className="job" key={d.id}>
            <span>
              <span className="tag">{d.role}</span>{" "}
              <a href={`#/asset/${d.dependsOnId}`} style={{ marginLeft: 6 }}>
                <span className="mono">{d.upstream?.uid}</span> {d.upstream?.title}
              </a>
              {d.required && <span className="hint" style={{ marginLeft: 8 }}>必需</span>}
            </span>
            <span className={`tag ${statusClass(d.upstream?.status ?? "")}`}>
              {STATUS_LABEL[d.upstream?.status ?? ""] ?? d.upstream?.status}
            </span>
          </div>
        ))}
      </div>

      {/* 连续性契约 */}
      <div className="card">
        <div className="between"><h2 style={{ margin: 0 }}>跨镜头身份与固定属性</h2>
          <button disabled={busy !== "" || !hasUnsavedContinuity} onClick={() => void saveContinuity()}>{busy === "continuity" ? "保存中…" : "保存连续性契约"}</button>
        </div>
        <p className="hint">别名只用于指认同一个实体，不会自动合并已有资产；疑似同义称呼若确实是不同人物，可在下方明确区分。固定属性会进入关键帧和视频生成约束及质检。</p>
        <label className="asset-prompt-field"><span>同一实体的其他称呼（每行一个；仅登记确定的别名，不是人工确认入口）</span>
          <textarea value={aliasesText} onChange={(e) => { draftFence.changed("aliases"); setAliasesText(e.target.value); }} placeholder="患者" /></label>
        <label className="asset-prompt-field"><span>明确不是同一实体（每行填另一资产的主名）</span>
          <textarea value={distinctText} onChange={(e) => { draftFence.changed("distinct"); setDistinctText(e.target.value); }} placeholder="灰肺病人" /></label>
        <label className="asset-prompt-field"><span>不可随镜头漂移的属性（每行一条）</span>
          <textarea value={locksText} onChange={(e) => { draftFence.changed("locks"); setLocksText(e.target.value); }}
            placeholder="剑全长约 90 厘米，剑身与剑柄比例 4:1；相对人物身高保持一致" /></label>
      </div>

      {/* 生成 */}
      <div className="card">
        <section className="asset-brief-workflow">
          <div className="asset-brief-copy">
            <span className="prompt-engine-kicker">AI ASSET DIRECTION</span>
            <strong>AI 完善资产设定</strong>
            <span>新建资产的必经步骤：统一读取视觉母系统、相关分镜、上游资产、人工撤下和未解决驳回；将造型反馈融入新设定，完成后默认审批通过，再开放候选生成。</span>
          </div>
          <label className="asset-generation-engine asset-brief-engine">
            <span>资产设定引擎</span>
            <select value={briefProfileId} disabled={busy !== "" || briefJob !== null} onChange={(e) => setBriefProfileId(e.target.value)}>
              <option value="">自动选择资产设定引擎</option>
              {allowedTextProfiles.map((profile) => (
                <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                  {engineProfileLabel(profile, "asset-brief")}
                  {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          <button className="asset-brief-action" disabled={busy !== "" || briefJob !== null} onClick={() => void designBrief()}>
            {briefJob
              ? "后台完善中…"
              : busy === "brief"
                ? (briefUsesCodex ? "AI 分析中…" : "AI 分析中…")
                : "AI 完善并自动批准"}
          </button>
        </section>
        {briefNote && <div className="prompt-write-note">{briefNote}</div>}
        {pendingBriefResult && <button disabled={busy !== ""} onClick={() => {
          briefReadOnly.current = false;
          briefReads.current = { prompt: draftFence.capture("prompt"), negative: draftFence.capture("negative") };
          setBriefJob(pendingBriefResult); setPendingBriefResult(null);
        }}>继续处理原任务结果</button>}
        {deferredBrief && <details className="prompt-write-note">
          <summary>查看已完成的资产设定（未覆盖手动修改）</summary>
          <textarea readOnly aria-label="待载入的资产设定" value={deferredBrief.prompt} />
          <textarea readOnly aria-label="待载入的资产负向约束" value={deferredBrief.negativePrompt} />
          <button onClick={() => acceptBriefResult(deferredBrief, "已按你的选择载入完成结果。", {
            prompt: draftFence.capture("prompt", true), negative: draftFence.capture("negative", true),
          })}>载入资产设定（替换当前输入）</button>
        </details>}
        <div className="asset-generation-head">
          <div>
            <span className="prompt-engine-kicker">ASSET GENERATION</span>
            <h2>资产候选生成</h2>
            {data?.preparationWorkflow && (
              <span className={`tag ${data.preparationWorkflow.status === "brief-approved" ? "ok" : "warn"}`}>
                {data.preparationWorkflow.status === "brief-approved"
                  ? "AI 资产设定已默认批准"
                  : "等待 AI 完善资产设定"}
              </span>
            )}
          </div>
          <div className="asset-generation-controls">
            <button disabled={busy !== "" || briefJob !== null || !hasUnsavedDesign} onClick={() => void save()}>
              {busy === "save" ? "保存中…" : "保存"}
            </button>
            <label className="asset-generation-engine">
              <span>候选图引擎</span>
              <select value={imageProfileId} disabled={candidateSetupLocked || busy !== "" || briefJob !== null || item.status === "generating"} onChange={(e) => setImageProfileId(e.target.value)}>
                <option value="">自动选择资产候选生图引擎</option>
                {automationMode === "codex" && !allowedImageProfiles.some((profile) => profile.id === "image-codex-local") && (
                  <option value="image-codex-local">Codex · 资产候选生图智能体</option>
                )}
                {allowedImageProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                    {engineProfileLabel(profile, "asset-candidate-image")}
                    {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <button className="primary" disabled={candidateSetupLocked || busy !== "" || briefJob !== null || !genOk || item.status === "generating" || hasUnsavedDesign || hasUnsavedContinuity} onClick={() => void generate()}>
              {item.status === "generating"
                ? (imageUsesCodex ? "任务执行中…" : "候选生成中…")
                : busy === "gen"
                ? (imageUsesCodex ? "生图中…" : "生成中…")
                : (imageUsesCodex ? "本机智能体生成候选" : "生成候选（1 张）")}
            </button>
          </div>
        </div>
        <div className={`asset-generation-mode${imageUsesCodex ? " is-codex" : ""}`}>
          <span className="prompt-engine-pulse" />
          {candidateSetupLocked
            ? "候选生成尚未启用：请先点击上方「AI 完善并自动批准」。完成后自动开放候选图引擎与生成按钮。"
            : imageUsesCodex
            ? "使用本机智能体的内置生图能力，任务在本机后台执行，结果自动回写候选区。"
            : imageProfileId
              ? "使用指定 API 生图组合，原有参考图、历史规避与候选审核机制保持不变。"
              : "由系统按优先级自动选择可用生图组合，保持原有生成机制。"}
        </div>
        <label className="asset-category-editor">
          <span>三级分类</span>
          <select value={assetCategory} onChange={(e) => { draftFence.changed("category"); setAssetCategory(e.target.value as AssetCategory); }}>
            {categoryOptionsFor(item.kind).map((value) => (
              <option key={value} value={value}>{ASSET_CATEGORY_META[value].label} · {ASSET_CATEGORY_META[value].description}</option>
            ))}
          </select>
        </label>
        <label className="asset-prompt-field">
          <span>正向生图提示词</span>
          <textarea value={prompt} onChange={(e) => { draftFence.changed("prompt"); setPrompt(e.target.value); }}
            placeholder="描述这个资产的外观：年龄、发型、服装、材质、光线…" />
        </label>
        <label className="asset-prompt-field">
          <span>负向约束</span>
          <textarea className="asset-negative-prompt" value={negativePrompt} onChange={(e) => { draftFence.changed("negative"); setNegativePrompt(e.target.value); }}
            placeholder="需要排除的风格、元素、结构错误和不希望出现的内容…" />
        </label>
        {hasUnsavedDesign && (
          <p className="hint" style={{ color: "#e5b567", marginTop: 7 }}>请先保存当前手动修改，再生成候选，确保提交的是最新版本。</p>
        )}
        {hasUnsavedContinuity && <p className="hint" style={{ color: "#e5b567", marginTop: 7 }}>请先保存上方的实体别名与固定属性，再生成候选。</p>}
        {!genOk && blockedBy && (
          <p className="hint" style={{ color: "#e5b567", marginTop: 8 }}>⚠ 暂不能生成：{blockedBy}</p>
        )}
        <p className="hint" style={{ marginTop: 6 }}>
          新建资产必须先完成并默认批准 AI 资产设定；生成时会自动把<strong>已批准的上游资产</strong>当参考图传入，并带上「需避免」清单。
        </p>
        {data?.isolationBlock && (
          <details style={{ marginTop: 8 }}>
            <summary className="hint" style={{ cursor: "pointer", color: "#e5b567" }}>
              ⚙ 系统会额外附加「画面隔离要求」（防止资产图混入无关内容），点击查看
            </summary>
            <pre className="hint" style={{
              marginTop: 6, paddingLeft: 10, borderLeft: "2px solid var(--line)",
              whiteSpace: "pre-wrap", fontFamily: "inherit", lineHeight: 1.7,
            }}>{data.isolationBlock.trim()}</pre>
          </details>
        )}
      </div>

      {/* 需避免 */}
      {(activeRejections.length > 0 || resolvedRejections.length > 0) && (
        <div className="card">
          <h2>需避免（{activeRejections.length} 条生效）</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            驳回时填的理由。生效中的会在下次生成时追加到提示词末尾。
          </p>
          {activeRejections.map((r: Rejection) => (
            <div className="job" key={r.id}>
              <span>• {r.reason}</span>
              <span className="row" style={{ gap: 6 }}>
                <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                  onClick={() => void api.resolveRejection(r.id, true).then(reload)}>取消驳回</button>
                <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                  onClick={() => void api.deleteRejection(r.id).then(reload)}>删除</button>
              </span>
            </div>
          ))}
          {resolvedRejections.map((r: Rejection) => (
            <div className="job" key={r.id} style={{ opacity: 0.5 }}>
              <span>• {r.reason}（已解决，不再拼进提示词）</span>
              <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                onClick={() => void api.resolveRejection(r.id, false).then(reload)}>恢复驳回</button>
            </div>
          ))}
        </div>
      )}

      {/* 候选图 */}
      <h2>候选产出（{data?.candidates.length ?? 0}）</h2>
      {data?.candidates.length === 0 && <div className="empty">还没有产出，点上面的「生成候选」。</div>}
      {data && data.candidates.length > 0 && (
        <>
        <div className="assets">
          {data.candidates.map((c) => {
            const rejections = activeRejectionsByAsset.get(c.id) ?? [];
            const rejected = rejections.length > 0;
            return (
            <div className={`asset clickable${c.selected ? " selected" : ""}${rejected ? " rejected" : ""}`} key={c.id}>
              <img src={mediaUrl(`/api/assets/${c.id}/thumbnail?size=512`)} alt="" title="点击查看原图" loading="lazy" decoding="async"
                onClick={() => setViewing(c)} />
              <div className="bar">
                <span>
                  {c.width}×{c.height}
                  {c.bytes ? ` · ${(c.bytes / 1024 / 1024).toFixed(2)}MB` : ""}
                </span>
                {rejected ? (
                  <span className="row" style={{ gap: 4 }}>
                    <span className="tag err">已驳回</span>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => void cancelRejections(rejections)}>取消驳回</button>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => setViewing(c)}>看原图</button>
                  </span>
                ) : c.selected ? <span>正式版</span> : (
                  <span className="row" style={{ gap: 4 }}>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => setViewing(c)}>看原图</button>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => void approve(c.id)}>批准</button>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => { setRejecting(c); setReason(""); }}>驳回</button>
                  </span>
                )}
              </div>
              {rejected && (
                <div className="hint" style={{ padding: "0 9px 9px", color: "#e5b567", lineHeight: 1.6 }}>
                  驳回理由：{rejections.map((rejection) => rejection.reason).join("；")}
                </div>
              )}
            </div>
            );
          })}
        </div>

        {viewing && (
          <Lightbox
            url={mediaUrl(`/api/assets/${viewing.id}/file`)}
            kind="image"
            title={item.title}
            meta={`${viewing.width}×${viewing.height} · ${(viewing.bytes / 1024 / 1024).toFixed(2)}MB · ${viewing.selected ? "当前正式版" : "候选"}`}
            actions={viewingRejections.length > 0 ? (
              <button className="primary" onClick={() => void cancelRejections(viewingRejections).then(() => setViewing(null))}>
                取消驳回
              </button>
            ) : viewing.selected ? null : (
              <>
                <button className="primary" onClick={() => { void approve(viewing.id); setViewing(null); }}>
                  批准为正式版
                </button>
                <button onClick={() => { setRejecting(viewing); setReason(""); setViewing(null); }}>
                  驳回
                </button>
              </>
            )}
            onClose={() => setViewing(null)}
          />
        )}
        </>
      )}

      {/* 撤下正式版 */}
      {unapproving && (
        <div className="card" style={{ borderColor: "#5c4a24", marginTop: 12 }}>
          <h2 style={{ marginTop: 0 }}>撤下正式版</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            该条目当前已批准。撤下后回到<strong>待审</strong>，不再被下游引用；
            <strong>理由必填</strong>，将指导下一轮 AI 完善和生图，并保留审计记录。
          </p>
          <textarea value={unapproveReason} onChange={(e) => setUnapproveReason(e.target.value)}
            placeholder="请写具体造型要求，例如：剑身过长，改为宽厚短剑；服装应为红色而非白色" />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" disabled={!unapproveReason.trim()} onClick={() => void doUnapprove()}>确认撤下</button>
            <button className="ghost" onClick={() => { setUnapproving(false); setUnapproveReason(""); }}>取消</button>
          </div>
        </div>
      )}

      {(data?.designFeedback?.count ?? 0) > 0 && (
        <details className="card">
          <summary>下一轮资产造型反馈（{data!.designFeedback.count}）</summary>
          <p className="hint">AI 完善与实际生图共用以下反馈，最新反馈优先；已取消的驳回不参与。</p>
          {data!.designFeedback.truncated && <p className="hint">反馈较多，本轮使用去重后最新 20 条。</p>}
          <pre style={{ whiteSpace: "pre-wrap" }}>{data!.designFeedback.block.trim()}</pre>
        </details>
      )}

      {/* 审计时间线 */}
      {(data?.events?.length ?? 0) > 0 && (
        <div className="card">
          <h2>审计时间线（{data!.events.length}）</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            正式版的每一次批准、撤下与驳回都记在这里，可追溯是谁在什么时候改的。
          </p>
          {data!.events.map((e: AssetEvent) => {
            const label: Record<string, string> = {
              approved: "批准为正式版",
              unapproved: "撤下正式版",
              rejected: "驳回候选",
              rejection_cancelled: "取消驳回",
              rejection_restored: "恢复驳回",
              candidate_deleted: "删除候选",
            };
            const cls = e.action === "approved" ? "ok" : e.action === "unapproved" ? "warn" : "err";
            return (
              <div className="job" key={e.id} style={{ alignItems: "flex-start" }}>
                <span style={{ flex: 1 }}>
                  <span className={`tag ${cls}`}>{label[e.action] ?? e.action}</span>
                  <span className="mono" style={{ marginLeft: 8, fontSize: 12 }}>
                    {e.createdAt.replace("T", " ").slice(0, 19)}
                  </span>
                  <span className="hint" style={{ marginLeft: 8 }}>{e.actor}</span>
                  {e.previousAssetId && e.previousAssetId !== e.assetId && (
                    <span className="hint" style={{ marginLeft: 8 }}>
                      （替换了 {e.previousAssetId}）
                    </span>
                  )}
                  {e.reason && <div className="hint" style={{ marginTop: 4 }}>{e.reason}</div>}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* 驳回弹层 */}
      {rejecting && (
        <div className="card" style={{ borderColor: "#5c4a24", marginTop: 12 }}>
          <h2 style={{ marginTop: 0 }}>驳回这张候选图</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            <strong>理由必填</strong>。它会被追加到下次生成的提示词末尾（「需避免」区块），
            避免同一个毛病反复出现。
          </p>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="例如：脸型偏圆，与角色设定不符；左手多出一根手指" />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" disabled={!reason.trim()} onClick={() => void doReject()}>确认驳回</button>
            <button className="ghost" onClick={() => { setRejecting(null); setReason(""); }}>取消</button>
          </div>
        </div>
      )}
    </>
  );
}
