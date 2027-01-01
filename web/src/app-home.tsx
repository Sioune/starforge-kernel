import { useEffect, useMemo, useState } from "react";
import { createDraftReadFence } from "./draft-read-fence.ts";
import { api, type Drama, type EpisodeSummary, type ImportPreview, type ImportResult, type ProductionContract } from "./api.ts";
import { useAsync, StudioHero, ErrorLine, useManagementConfirmation, Crumbs, prefetchEpisodeNavigation } from "./app-shared.tsx";
import { SeriesDirectorPanel } from "./series-director.tsx";
import { RECAP_TEMPLATES, type RecapTemplateId } from "../../src/shared/recap-template.ts";
import { AUTOMATIC_IMAGE_LIMIT_KEY, automaticImageLimit, MAX_AUTOMATIC_IMAGE_LIMIT, parseAutomaticImageLimit } from "../../src/shared/automatic-image-limit.ts";

export function DramaList() {
  const { data, error, reload } = useAsync(() => api.dramas(), []);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [aspectRatio, setAspectRatio] = useState("3:4");
  const [genre, setGenre] = useState("快节奏 AI 漫剧");
  const [visualLanguage, setVisualLanguage] = useState("完全真人实拍影视剧质感：真实人物与真实材质，真实摄影机语言；禁止动漫脸、建模脸、游戏 CG 脸与过度磨皮。");
  const [minShotSeconds, setMinShotSeconds] = useState(10);
  const [maxShotSeconds, setMaxShotSeconds] = useState(15);
  const [targetEpisodeSeconds, setTargetEpisodeSeconds] = useState(90);
  const [templateDramaId, setTemplateDramaId] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  const create = async () => {
    if (!title.trim()) return;
    setBusy(true); setLocalError("");
    try {
      const template = data?.dramas.find((item) => item.id === templateDramaId);
      const base = template?.productionContract;
      const contract: ProductionContract = {
        schemaVersion: 1,
        genre: genre.trim() || base?.genre || "快节奏 AI 漫剧",
        visualLanguage: visualLanguage.trim() || base?.visualLanguage || "完全真人实拍影视剧质感：真实人物与真实材质，真实摄影机语言；禁止动漫脸、建模脸、游戏 CG 脸与过度磨皮。",
        palette: base?.palette || "统一世界观色彩与材质；延续相邻镜头光线",
        worldRules: base?.worldRules || "遵守剧本世界观、空间关系、物理因果与前后状态",
        characterRules: base?.characterRules || "角色唯一实体；身份、性别、年龄、服装和伤势连续；禁止复制、分身、镜像同脸第二人",
        promptRules: base?.promptRules || "一镜一个主导视觉任务；精确时间段；对白优先、旁白仅补足画面无法交代的信息",
        forbiddenContent: base?.forbiddenContent || "不得出现与剧情无关的文字、编号、箭头、水印或品牌标识",
        pacing: { minShotSeconds, maxShotSeconds, targetEpisodeSeconds, defaultAssemblySpeed: base?.pacing.defaultAssemblySpeed ?? 1.2 },
        dialogue: base?.dialogue ?? { dialogueFirst: true, narrationPolicy: "尽量少用旁白，优先由角色对白推动剧情；旁白只补充画面和对白无法清晰交代的信息。" },
        delivery: { ...(base?.delivery ?? { resolution: "720P", fps: 25, subtitles: true, aspectRatio }), aspectRatio },
        automation: base?.automation ?? { mode: "safe-auto", maxConcurrentJobs: 3, autoSubtitles: true },
      };
      const created = await api.createDrama({
        title: title.trim(), description: description.trim(), aspectRatio, productionContract: contract,
        templateDramaId: templateDramaId || undefined, copyEnginePreferences: true,
      });
      setTitle(""); setDescription("");
      location.hash = `#/drama/${created.drama.id}`;
      reload();
    }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <StudioHero />
      <section className="studio-projects">
        <div className="studio-section-title">
          <div>
            <h2>正在创作</h2>
            <p>选择一部漫剧，继续推进剧集、分镜与成片。</p>
          </div>
          <span>{data?.dramas.length ?? 0} 个项目</span>
        </div>
      <div className="project-create">
        <div className="between">
          <div><h3>项目初始化</h3><p className="hint">先锁定这部剧自己的生产规则；只复制模板配置，不复制资产和审核记录。</p></div>
          <span className="tag ok">第二阶段</span>
        </div>
        <div className="project-wizard-grid">
          <label><span>漫剧标题</span><input value={title} placeholder="例如：首席医官" onChange={(e) => setTitle(e.target.value)} /></label>
          <label><span>项目模板</span><select value={templateDramaId} onChange={(e) => {
            const value = e.target.value; setTemplateDramaId(value);
            const source = data?.dramas.find((item) => item.id === value);
            if (source) {
              setAspectRatio(source.aspectRatio); setGenre(source.productionContract.genre);
              setVisualLanguage(source.productionContract.visualLanguage);
              setMinShotSeconds(source.productionContract.pacing.minShotSeconds);
              setMaxShotSeconds(source.productionContract.pacing.maxShotSeconds);
              setTargetEpisodeSeconds(source.productionContract.pacing.targetEpisodeSeconds);
            }
          }}><option value="">不使用模板</option>{data?.dramas.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
          <label className="project-wizard-wide"><span>项目简介</span><input value={description} placeholder="一句话说明题材、主线与受众" onChange={(e) => setDescription(e.target.value)} /></label>
          <label><span>画幅</span><select value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value)}><option>3:4</option><option>9:16</option><option>1:1</option><option>4:3</option><option>16:9</option></select></label>
          <label><span>类型 / 节奏</span><input value={genre} onChange={(e) => setGenre(e.target.value)} /></label>
          <label className="project-wizard-wide"><span>视觉语言</span><input value={visualLanguage} onChange={(e) => setVisualLanguage(e.target.value)} /></label>
          <label><span>单镜最短（秒）</span><input type="number" min={2} max={60} value={minShotSeconds} onChange={(e) => setMinShotSeconds(Number(e.target.value))} /></label>
          <label><span>单镜最长（秒）</span><input type="number" min={2} max={90} value={maxShotSeconds} onChange={(e) => setMaxShotSeconds(Number(e.target.value))} /></label>
          <label><span>单集目标（秒）</span><input type="number" min={15} max={1800} value={targetEpisodeSeconds} onChange={(e) => setTargetEpisodeSeconds(Number(e.target.value))} /></label>
          <button className="primary project-wizard-submit" onClick={() => void create()} disabled={busy || !title.trim() || maxShotSeconds < minShotSeconds}>
            {busy ? "正在初始化…" : "创建并进入项目"}
          </button>
        </div>
        <ErrorLine text={localError} />
      </div>
      <ErrorLine text={error} />
      {data && data.dramas.length === 0 && <div className="empty">还没有漫剧。从一个标题开始，让它长成完整的故事。</div>}
      <div className="project-grid">
        {data?.dramas.map((d) => (
          <a className="project-card" key={d.id} href={`#/drama/${d.id}`}>
            <span className="project-card__kicker">漫剧项目</span>
            <h3>{d.title}</h3>
            <p>{d.description || "还没有简介。进入项目后，从剧集和分镜开始构建。"}</p>
            <span className="project-card__meta">最近更新 {d.updatedAt.slice(0, 10)}</span>
          </a>
        ))}
      </div>
      </section>
    </>
  );
}

export function EpisodeImportPanel({ dramaId, onDone }: { dramaId: string; onDone: () => void }) {
  const [fileName, setFileName] = useState("");
  const [document, setDocument] = useState<unknown>(null);
  const [createShots, setCreateShots] = useState(true);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setError(""); setPreview(null); setResult(null);
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      setDocument(parsed);
      setFileName(file.name);
    } catch (e) {
      setDocument(null);
      setFileName("");
      setError(`文件不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const runPreview = async () => {
    if (!document) return;
    setBusy("preview"); setError(""); setResult(null);
    try {
      const res = await api.previewEpisodeImport(dramaId, document, { createShots });
      setPreview(res.preview);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const runImport = async () => {
    if (!document) return;
    setBusy("import"); setError("");
    try {
      const res = await api.importEpisodes(dramaId, document, { createShots });
      setResult(res.result);
      setPreview(null);
      onDone();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const newOnes = preview?.episodes.filter((e) => !e.exists).length ?? 0;

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <h2>导入剧集</h2>
      <p className="hint" style={{ marginBottom: 10 }}>
        选择剧集 JSON（例如“第一季80集剧情.json”），可以只导入剧集，也可以同时把剧本按段落拆成分镜。
      </p>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input type="file" accept=".json,application/json" style={{ maxWidth: 320 }}
          onChange={(e) => void pickFile(e.target.files?.[0])} />
        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={createShots} style={{ width: "auto" }}
            onChange={(e) => { setCreateShots(e.target.checked); setPreview(null); }} />
          同时按剧本创建分镜
        </label>
        <button disabled={!document || busy !== ""} onClick={() => void runPreview()}>
          {busy === "preview" ? "解析中…" : "预览"}
        </button>
        <button className="primary" disabled={!document || busy !== ""} onClick={() => void runImport()}>
          {busy === "import" ? "导入中…" : "确认导入"}
        </button>
      </div>

      {fileName && <p className="hint mono" style={{ marginTop: 6 }}>已选择：{fileName}</p>}
      <ErrorLine text={error} />

      {result && (
        <div className="err-box" style={{ background: "#12251c", borderColor: "#245c43", color: "#8ef0bf" }}>
          导入完成：新建 {result.episodesCreated} 集、{result.shotsCreated} 个分镜
          {result.episodesRepaired.length > 0 && `；补齐源数据 ${result.episodesRepaired.length} 集（${result.episodesRepaired.map((item) => item.code).join("、")}）`}
          {result.skippedEpisodes.length > 0 && `；跳过已存在的 ${result.skippedEpisodes.length} 集`}
        </div>
      )}

      {preview && (
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
            <span><strong>{newOnes}</strong> 集将新建</span>
            <span><strong>{preview.summary.shots}</strong> 个分镜</span>
            <span>总时长约 <strong>{Math.round(preview.summary.totalDurationMs / 60000)}</strong> 分钟</span>
            {preview.summary.alreadyExists.length > 0 && (
              <span className="tag warn">已存在 {preview.summary.alreadyExists.length} 集，将跳过</span>
            )}
          </div>
          {preview.summary.warnings.map((w, i) => (
            <p className="hint" key={i} style={{ color: "#e5b567", marginTop: 6 }}>⚠ {w}</p>
          ))}
          <div style={{ maxHeight: 220, overflowY: "auto", marginTop: 10, borderTop: "1px solid var(--line)" }}>
            {preview.episodes.slice(0, 30).map((e) => (
              <div className="job" key={e.code}>
                <span>
                  <span className="code">{e.code}</span>
                  {e.title}
                  <span className="hint" style={{ marginLeft: 8 }}>{e.seasonLabel}</span>
                </span>
                <span className="meta">
                  {e.shotCount} 镜 · {Math.round(e.durationMs / 1000)} 秒
                  <span className={`tag ${e.sourceStatus === "missing" ? "warn" : ""}`} style={{ marginLeft: 8 }}>
                    {e.sourceStatus === "script" && `完整剧本 ${e.sourceLength} 字`}
                    {e.sourceStatus === "structured-shots" && `结构化分镜 ${e.sourceLength} 字`}
                    {e.sourceStatus === "outline" && `剧情提纲 ${e.sourceLength} 字`}
                    {e.sourceStatus === "missing" && "未识别到本集内容"}
                  </span>
                  {e.willRepairSource
                    ? <span className="tag warn" style={{ marginLeft: 8 }}>已存在 · 将只补齐空白源数据</span>
                    : e.exists && <span className="tag warn" style={{ marginLeft: 8 }}>已存在 · 不覆盖</span>}
                </span>
              </div>
            ))}
            {preview.episodes.length > 30 && (
              <p className="hint" style={{ padding: "8px 0" }}>
                … 还有 {preview.episodes.length - 30} 集未显示
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function DramaAutomaticImageLimitSettings({ drama, onSaved, onDirtyChange }: { drama: Drama; onSaved: () => void; onDirtyChange: (dirty: boolean) => void }) {
  const [value, setValue] = useState(String(automaticImageLimit(drama.enginePreferences)));
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const fence = useMemo(() => createDraftReadFence<"limit">(), [drama.id]);
  useEffect(() => { fence.open(); return () => fence.close(); }, [fence]);
  useEffect(() => { if (fence.pristine("limit")) setValue(String(automaticImageLimit(drama.enginePreferences))); },
    [fence, drama.enginePreferences[AUTOMATIC_IMAGE_LIMIT_KEY]]);
  const limit = parseAutomaticImageLimit(value);
  useEffect(() => { onDirtyChange(busy || value !== String(automaticImageLimit(drama.enginePreferences))); },
    [busy,value,drama.enginePreferences[AUTOMATIC_IMAGE_LIMIT_KEY],onDirtyChange]);
  const save = async () => {
    if (limit === undefined) return;
    const submitted = fence.captureWrite(["limit"]);
    setBusy(true); setFeedback("");
    try {
      const result = await api.updateDramaEnginePreferences(drama.id, { [AUTOMATIC_IMAGE_LIMIT_KEY]: String(limit) });
      if (!fence.isActiveWrite(submitted)) return;
      const current = fence.isCurrentWrite(submitted);
      if (current) setValue(String(automaticImageLimit(result.drama.enginePreferences)));
      setFeedback(current ? `已保存：本剧每镜／每份资产每轮最多 ${limit} 张；已有次数保留，后续重试使用新上限。`
        : "已保存提交时的生图上限；保存期间的新修改已保留，请再次保存。");
      onSaved();
    } catch (e) { if (fence.isActiveWrite(submitted)) setFeedback(e instanceof Error ? e.message : String(e)); }
    finally { if (fence.isActiveWrite(submitted)) setBusy(false); }
  };
  return <div className="project-wizard-wide">
    <label><span>自动生图上限（张，含首次生图）</span><input aria-label="自动生图上限" type="number" min={1} max={MAX_AUTOMATIC_IMAGE_LIMIT} step={1}
      value={value} onChange={e => { fence.changed("limit"); setValue(e.target.value); onDirtyChange(busy || e.target.value !== String(automaticImageLimit(drama.enginePreferences))); setFeedback(""); }} /></label>
    <p className="hint">默认 4 张，可按本剧复杂度设为 2、5、6 张等（1–12）。逐张修复并审核，达到上限仍未通过才转人工；文字修复、复审和原任务接回不另算一张。已有收费预算和质量判断继续生效。</p>
    <button disabled={busy || limit === undefined} onClick={() => void save()}>{busy ? "保存生图上限中…" : "保存生图上限"}</button>
    {feedback && <p className="hint" role="status">{feedback}</p>}
  </div>;
}

export function ProjectControlCenter({ drama, onSaved }: { drama: Drama; onSaved: () => void }) {
  const dashboard = useAsync(() => api.dramaDashboard(drama.id), [drama.id]);
  const [contract, setContract] = useState<ProductionContract>(drama.productionContract);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imageLimitDirty, setImageLimitDirty] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const draftFence = useMemo(() => createDraftReadFence<"contract">(), [drama.id]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  useEffect(() => { if (draftFence.pristine("contract")) setContract(drama.productionContract); }, [draftFence, drama.productionContractHash, drama.productionContractVersion]);
  const changeContract: typeof setContract = (value) => { draftFence.changed("contract"); setNote(""); setContract(value); };
  const patchPacing = (patch: Partial<ProductionContract["pacing"]>) => changeContract((value) => ({ ...value, pacing: { ...value.pacing, ...patch } }));
  const patchDelivery = (patch: Partial<ProductionContract["delivery"]>) => changeContract((value) => ({ ...value, delivery: { ...value.delivery, ...patch } }));
  const save = async () => {
    const submitted = draftFence.captureWrite(["contract"]);
    setBusy(true); setError(""); setNote("");
    try {
      const result = await api.updateDrama(drama.id, { productionContract: contract, aspectRatio: contract.delivery.aspectRatio });
      if (!draftFence.isActiveWrite(submitted)) return;
      const current = draftFence.isCurrentWrite(submitted);
      if (current) { setContract(result.drama.productionContract); setEditing(false); }
      setNote(current ? "生产契约已保存并发布新版本。" : "已保存提交时的生产契约；保存期间的新修改已保留，尚未保存。");
      onSaved(); dashboard.reload();
    } catch (e) { if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isActiveWrite(submitted)) setBusy(false); }
  };
  const d = dashboard.data?.dashboard;
  const formatBytes = (bytes: number) => bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return (
    <section className="project-control-center">
      <div className="project-dashboard-head">
        <div><span className="project-dashboard-kicker">PROJECT CONTROL CENTER</span><h2>项目生产总览</h2></div>
        <button className="ghost" onClick={() => setEditing((value) => !value)}>{editing ? "收起生产设置" : "编辑基本信息与生产设置"}</button>
      </div>
      <ErrorLine text={dashboard.error} />
      <div className="project-metric-grid">
        <div><span>剧集成片</span><strong>{d?.episodes.complete ?? 0}<small> / {d?.episodes.total ?? 0}</small></strong></div>
        <div><span>分镜视频</span><strong>{d?.shots.videos ?? 0}<small> / {d?.shots.total ?? 0}</small></strong></div>
        <div><span>资产批准</span><strong>{d?.assets.approved ?? 0}<small> / {d?.assets.total ?? 0}</small></strong></div>
        <div><span>运行任务</span><strong>{d?.jobs.active ?? 0}</strong><small>{d?.jobs.failed ? ` ${d.jobs.failed} 个失败` : " 当前队列"}</small></div>
        <div><span>自动流水线</span><strong>{d?.pipelines.running ?? 0}</strong><small>{d?.pipelines.attention ? ` ${d.pipelines.attention} 个待处理` : " 正常"}</small></div>
        <div><span>项目媒体</span><strong>{d ? formatBytes(d.storage.bytes) : "—"}</strong><small>{d?.storage.files ?? 0} 个文件</small></div>
      </div>
      <div className="project-contract-summary">
        <span>契约 v{drama.productionContractVersion}</span><b>{contract.genre}</b><span>{contract.delivery.aspectRatio} · {contract.delivery.resolution}</span>
        <span>单镜 {contract.pacing.minShotSeconds}–{contract.pacing.maxShotSeconds}s</span><span>单集 {contract.pacing.targetEpisodeSeconds}s</span>
        <span>总装默认 {contract.pacing.defaultAssemblySpeed}×</span><span>{contract.dialogue.dialogueFirst ? "对白优先" : "旁白可优先"}</span>
        <span>自动生图最多 {automaticImageLimit(drama.enginePreferences)} 张／轮</span>
      </div>
      {editing && <div className="project-contract-editor">
        <DramaAutomaticImageLimitSettings drama={drama} onSaved={onSaved} onDirtyChange={setImageLimitDirty} />
        <label><span>题材与节奏</span><input value={contract.genre} onChange={(e) => changeContract({ ...contract, genre: e.target.value })} /></label>
        <label><span>画幅</span><select value={contract.delivery.aspectRatio} onChange={(e) => patchDelivery({ aspectRatio: e.target.value })}><option>3:4</option><option>9:16</option><option>1:1</option><option>4:3</option><option>16:9</option></select></label>
        <label className="project-wizard-wide"><span>视觉语言</span><input value={contract.visualLanguage} onChange={(e) => changeContract({ ...contract, visualLanguage: e.target.value })} /></label>
        <label className="project-wizard-wide"><span>世界观与连续性</span><textarea rows={2} value={contract.worldRules} onChange={(e) => changeContract({ ...contract, worldRules: e.target.value })} /></label>
        <label className="project-wizard-wide"><span>角色约束</span><textarea rows={2} value={contract.characterRules} onChange={(e) => changeContract({ ...contract, characterRules: e.target.value })} /></label>
        <label className="project-wizard-wide"><span>提示词规则</span><textarea rows={2} value={contract.promptRules} onChange={(e) => changeContract({ ...contract, promptRules: e.target.value })} /></label>
        <label><span>最短单镜（秒）</span><input type="number" value={contract.pacing.minShotSeconds} onChange={(e) => patchPacing({ minShotSeconds: Number(e.target.value) })} /></label>
        <label><span>最长单镜（秒）</span><input type="number" value={contract.pacing.maxShotSeconds} onChange={(e) => patchPacing({ maxShotSeconds: Number(e.target.value) })} /></label>
        <label><span>单集目标（秒）</span><input type="number" value={contract.pacing.targetEpisodeSeconds} onChange={(e) => patchPacing({ targetEpisodeSeconds: Number(e.target.value) })} /></label>
        <label><span>总装默认倍速</span><input type="number" min={0.25} max={4} step={0.05} value={contract.pacing.defaultAssemblySpeed} onChange={(e) => patchPacing({ defaultAssemblySpeed: Number(e.target.value) })} /></label>
        <label className="project-wizard-wide"><span>对白 / 旁白策略</span><textarea rows={2} value={contract.dialogue.narrationPolicy} onChange={(e) => changeContract({ ...contract, dialogue: { ...contract.dialogue, narrationPolicy: e.target.value } })} /></label>
        <label className="project-wizard-wide"><span>禁用内容</span><textarea rows={2} value={contract.forbiddenContent} onChange={(e) => changeContract({ ...contract, forbiddenContent: e.target.value })} /></label>
        <div className="project-contract-actions"><button className="primary" disabled={busy || imageLimitDirty || contract.pacing.maxShotSeconds < contract.pacing.minShotSeconds} onClick={() => void save()}>{busy ? "保存中…" : "保存并发布新版本"}</button><span className="hint">{imageLimitDirty ? "请先保存上方生图上限，再发布生产契约。" : "保存后供本项目后续拆镜、提示词和自动化读取。"}</span></div>
        <ErrorLine text={error} />
      </div>}
      {note && <p className="hint">{note}</p>}
    </section>
  );
}

function DramaRecapTemplateSettings({ dramaId }: { dramaId: string }) {
  const { data, error, reload } = useAsync(() => api.dramaRecapTemplate(dramaId), [dramaId]);
  const [selected, setSelected] = useState<RecapTemplateId>("original");
  useEffect(() => { if (data) setSelected(data.template.id); }, [data?.template.id]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [saveError, setSaveError] = useState("");
  const select = async (id: RecapTemplateId) => {
    const previous = selected;
    setSelected(id);
    setBusy(true); setSaveError(""); setNote("");
    try {
      const result = await api.setDramaRecapTemplate(dramaId, id);
      reload();
      setNote(`已保存「${result.template.label}」，整部剧的回顾与预告统一使用。${result.affectedSegments ? `已有 ${result.affectedSegments} 段需重新生成；` : ""}已交付成片不被覆盖。`);
    } catch (e) { setSelected(previous); setSaveError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <section className="card assembly-recap-template">
    <label>全剧片头片尾模板
      <select aria-label="项目全剧片头片尾模板" value={selected} disabled={!data || busy}
        onChange={e => void select(e.target.value as RecapTemplateId)}>
        {RECAP_TEMPLATES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </label>
    <span className="hint">{data?.template.description} 新剧开始自动化前即可选择；同剧所有集的手动生成、自动总装使用同一个模板，也可在总装页更改。</span>
    {note && <span role="status" className="hint">{note}</span>}
    <ErrorLine text={saveError || error} />
  </section>;
}

export function DramaView({ dramaId }: { dramaId: string }) {
  const { data, error, reload } = useAsync(() => api.drama(dramaId), [dramaId]);
  const { requestConfirmation, confirmationDialog } = useManagementConfirmation();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [episodeAction, setEpisodeAction] = useState<{ id: string; kind: "reset" | "delete" } | null>(null);
  const [episodeActionError, setEpisodeActionError] = useState("");
  const [episodeActionNote, setEpisodeActionNote] = useState("");
  const [dramaAction, setDramaAction] = useState<"reset" | "delete" | null>(null);
  const [dramaActionError, setDramaActionError] = useState("");
  const [dramaActionNote, setDramaActionNote] = useState("");
  const [allVideosAction, setAllVideosAction] = useState(false);
  const [allVideosError, setAllVideosError] = useState("");
  const [allVideosNote, setAllVideosNote] = useState("");
  const [showImport, setShowImport] = useState(false);

  useEffect(() => {
    const refresh = () => reload();
    window.addEventListener("starforge:assembly-status-changed", refresh);
    return () => window.removeEventListener("starforge:assembly-status-changed", refresh);
  }, [reload]);

  const create = async () => {
    if (!title.trim()) return;
    setBusy(true); setLocalError("");
    try { await api.createEpisode(dramaId, title.trim()); setTitle(""); reload(); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const regenerateAllVideos = async () => {
    const drama = data?.drama;
    if (!drama || !data) return;
    setAllVideosAction(true);
    setAllVideosError("");
    setAllVideosNote("");
    try {
      const accepted = await requestConfirmation({
        title: `用 Seedance 2.6 Flash 重做《${drama.title}》全集？`,
        message: `将保留每集全部关键帧、参考图、现有视频提示词和旧成片，逐集重新生成 ${data.episodes.length} 集的所有分镜视频并重新总装。`
          + "每集重新总装后会强制按声音时间校准（包括原本带人工字幕时间轴的集），校准完成后再烧录字幕成片。"
          + "此操作会产生模型积分消耗；只要有一集正在运行、还有视频任务在途或缺少优选关键帧，就不会启动任何一集。是否继续？",
        confirmLabel: "确认重做全集",
      });
      if (!accepted) return;
      const response = await api.regenerateDramaVideos(drama.id, "Seedance 2.6 Flash");
      const failed = response.result.episodes.filter((episode) => !episode.ok);
      setAllVideosNote(`已用 ${response.result.model} 启动全集重做：${response.result.started}/${data.episodes.length} 集。`
        + "每集都会在重新总装后走按声音时间校准；旧视频保留为候选。"
        + (failed.length ? ` 未启动：${failed.map((episode) => `${episode.code}（${episode.error || "未知原因"}）`).join("；")}` : ""));
      reload();
      window.dispatchEvent(new CustomEvent("starforge:episode-list-changed", { detail: { dramaId: drama.id, operation: "regenerate-videos" } }));
    } catch (e) {
      setAllVideosError(e instanceof Error ? e.message : String(e));
    } finally {
      setAllVideosAction(false);
    }
  };

  const refreshEpisodeLists = (episodeId: string, operation: "reset" | "delete") => {
    reload();
    window.dispatchEvent(new CustomEvent("starforge:episode-list-changed", {
      detail: { dramaId, episodeId, operation },
    }));
  };

  const resetEpisode = async (ep: EpisodeSummary) => {
    setEpisodeAction({ id: ep.id, kind: "reset" });
    setEpisodeActionError("");
    setEpisodeActionNote("");
    try {
      const { impact } = await api.episodeManagementImpact(ep.id);
      if (!impact.canReset) {
        setEpisodeActionError(impact.blockers.join("\n"));
        return;
      }
      const accepted = await requestConfirmation({
        title: `重置 ${ep.code}《${ep.title}》？`,
        message: `将清空 ${impact.shots} 个分镜、${impact.assemblies} 个总装及当前制作状态，但保留剧集编号、标题、梗概和原始剧本。\n${impact.assets} 个生成素材会保留为未挂载归档；系统不会自动重新启动任务。`,
        confirmLabel: "确认重置剧集",
      });
      if (!accepted) return;
      const response = await api.resetEpisodeForManagement(ep.id, ep.code);
      setEpisodeActionNote(
        `${ep.code} 已重置，可重新进入剧集拆镜。${response.result.detachedAssets > 0 ? ` 已保留 ${response.result.detachedAssets} 个历史素材。` : ""}`,
      );
      refreshEpisodeLists(ep.id, "reset");
    } catch (e) {
      setEpisodeActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setEpisodeAction(null);
    }
  };

  const deleteManagedEpisode = async (ep: EpisodeSummary) => {
    setEpisodeAction({ id: ep.id, kind: "delete" });
    setEpisodeActionError("");
    setEpisodeActionNote("");
    try {
      const { impact } = await api.episodeManagementImpact(ep.id);
      if (!impact.canDelete) {
        setEpisodeActionError(impact.blockers.join("\n"));
        return;
      }
      const accepted = await requestConfirmation({
        title: `删除 ${ep.code}《${ep.title}》？`,
        message: `剧集档案、${impact.shots} 个分镜和制作状态会被删除；${impact.assets} 个生成素材会保留为未挂载归档。`,
        confirmLabel: "确认删除剧集",
        requiredText: ep.code,
        danger: true,
      });
      if (!accepted) return;
      const response = await api.deleteEpisode(ep.id, ep.code);
      setEpisodeActionNote(
        `${ep.code} 已删除。${response.result.detachedAssets > 0 ? ` 已保留 ${response.result.detachedAssets} 个历史素材。` : ""}`,
      );
      refreshEpisodeLists(ep.id, "delete");
    } catch (e) {
      setEpisodeActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setEpisodeAction(null);
    }
  };

  const resetManagedDrama = async () => {
    const drama = data?.drama;
    if (!drama) return;
    setDramaAction("reset");
    setDramaActionError("");
    setDramaActionNote("");
    try {
      const { impact } = await api.dramaManagementImpact(drama.id);
      if (!impact.canReset) {
        setDramaActionError(impact.blockers.join("\n"));
        return;
      }
      const accepted = await requestConfirmation({
        title: `重置整部剧《${drama.title}》？`,
        message: `将保留项目设置，以及 ${impact.episodes} 个剧集的编号、标题、梗概和原始剧本。\n将清空 ${impact.shots} 个分镜、${impact.assemblies} 个总装和全部制作状态；${impact.assets} 个生成素材会保留为未挂载归档。\n\n系统不会自动重新启动任何任务。`,
        confirmLabel: "确认重置整部剧",
      });
      if (!accepted) return;
      const response = await api.resetDramaForManagement(drama.id, drama.title);
      setDramaActionNote(
        `《${drama.title}》已整体重置，所有剧集可重新拆镜。` +
        (response.result.detachedAssets > 0 ? ` 已保留 ${response.result.detachedAssets} 个历史素材。` : ""),
      );
      reload();
      window.dispatchEvent(new CustomEvent("starforge:episode-list-changed", { detail: { dramaId: drama.id, operation: "reset" } }));
    } catch (e) {
      setDramaActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setDramaAction(null);
    }
  };

  const deleteManagedDrama = async () => {
    const drama = data?.drama;
    if (!drama) return;
    setDramaAction("delete");
    setDramaActionError("");
    setDramaActionNote("");
    try {
      const { impact } = await api.dramaManagementImpact(drama.id);
      if (!impact.canDelete) {
        setDramaActionError(impact.blockers.join("\n"));
        return;
      }
      const accepted = await requestConfirmation({
        title: `删除整部剧《${drama.title}》？`,
        message: `将从系统中删除该项目、${impact.episodes} 个剧集、${impact.shots} 个分镜及全部制作状态。${impact.assets} 个生成素材会保留为未挂载恢复资料。`,
        confirmLabel: "确认删除整部剧",
        requiredText: drama.title,
        danger: true,
      });
      if (!accepted) return;
      await api.deleteDrama(drama.id, drama.title);
      window.dispatchEvent(new CustomEvent("starforge:drama-list-changed", { detail: { dramaId: drama.id, operation: "delete" } }));
      window.location.hash = "/dramas";
    } catch (e) {
      setDramaActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setDramaAction(null);
    }
  };

  return (
    <>
      <Crumbs items={[{ label: "漫剧", href: "#/dramas" }, { label: data?.drama.title ?? "…" }]} />
      <h1>{data?.drama.title ?? "载入中"}</h1>
      <p className="sub">{data?.drama.description || "还没有简介"}</p>

      {data?.drama && <ProjectControlCenter drama={data.drama} onSaved={reload} />}
      {data?.drama && (
        <SeriesDirectorPanel
          key={data.drama.id}
          dramaId={data.drama.id}
          episodes={data.episodes}
        />
      )}
      {data?.drama && <DramaRecapTemplateSettings key={data.drama.id} dramaId={data.drama.id} />}

      <div className="card">
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>画面比例</h2>
          <span className="hint">全剧统一，视频与关键帧总图都用它</span>
        </div>
        <div className="row">
          <select value={data?.drama.aspectRatio ?? "3:4"} style={{ maxWidth: 200 }}
            disabled={!data}
            onChange={(e) => void api.updateDrama(dramaId, { aspectRatio: e.target.value }).then(reload)}>
            <option value="3:4">3:4 竖屏（推荐 · 给发布页功能区留空间）</option>
            <option value="9:16">9:16 竖屏（全屏竖版）</option>
            <option value="1:1">1:1 方形</option>
            <option value="4:3">4:3 横向</option>
            <option value="16:9">16:9 横向</option>
          </select>
          <span className="hint">
            发布到短视频平台时，3:4 比 9:16 更安全，上下会留出评论/点赞等 UI 的位置，
            9:16 容易被平台界面压掉内容。
          </span>
        </div>
        <label className="row" style={{ marginTop: 12, cursor: data ? "pointer" : "default" }}>
          <input type="checkbox" style={{ width: "auto" }}
            checked={data?.drama.faceGridEnabled ?? false}
            disabled={!data}
            onChange={(e) => void api.updateDrama(dramaId, { faceGridEnabled: e.target.checked }).then(reload)} />
          <span>
            <strong>生视频前启用人脸井字预处理</strong>
            <span className="hint" style={{ display: "block", marginTop: 2 }}>
              只处理走外部视频 API 的临时参考图：正脸加局部井字，侧脸跳过；即梦网页通道始终使用原图直传，不执行该预处理。
            </span>
          </span>
        </label>
      </div>

      <div className="card">
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>新建剧集</h2>
          <button className="ghost" onClick={() => setShowImport((v) => !v)}>
            {showImport ? "收起导入" : "导入剧集"}
          </button>
        </div>
        <div className="row">
          <input value={title} placeholder="例如：第一集" onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
          <button className="primary" onClick={() => void create()} disabled={busy || !title.trim()}>创建</button>
        </div>
        <ErrorLine text={localError} />
      </div>

      {showImport && <EpisodeImportPanel dramaId={dramaId} onDone={reload} />}

      {data?.drama && (
        <section className="card">
          <div className="between" style={{ marginBottom: 8 }}>
            <div>
              <span className="drama-management-kicker">FULL SERIES · SEEDANCE 2.6 FLASH</span>
              <h2 style={{ margin: "4px 0 0" }}>重做全集视频</h2>
            </div>
            <button className="ghost" disabled={allVideosAction || data.episodes.length === 0}
              title="每一集都保留关键帧和参考图，逐步重做视频、重新总装；完成后必须按声音时间校准字幕"
              onClick={() => void regenerateAllVideos()}>
              {allVideosAction ? "正在启动全集重做…" : "用 Seedance 2.6 Flash 重做全集"}
            </button>
          </div>
          <p className="hint">
            一次为《{data.drama.title}》全部 {data.episodes.length} 集安排整集视频重做。每集完成后都会强制走“按声音时间校准”，
            包括原本带人工字幕时间轴的集；校准后的字幕会重新烧录到新成片。运行中、在途视频或缺少优选关键帧时，整批不会启动。
          </p>
          {allVideosNote && <p className="episode-management-note">{allVideosNote}</p>}
          <ErrorLine text={allVideosError} />
        </section>
      )}

      {data?.drama && (
        <section className="card drama-management-card">
          <div className="drama-management-copy">
            <span className="drama-management-kicker">WHOLE PROJECT MANAGEMENT</span>
            <h2>整部剧管理</h2>
            <p>重置会保留项目设置与各集原始剧本；删除会移除整部剧。执行前都会检查运行任务和发行记录。</p>
          </div>
          <div className="drama-management-summary">
            <span><strong>{data.episodes.length}</strong> 个剧集</span>
            <span>操作范围：整部剧</span>
          </div>
          <div className="drama-management-actions">
            <button className="ghost" disabled={dramaAction !== null || data.episodes.length === 0}
              title={data.episodes.length === 0 ? "当前没有剧集，无需重置" : undefined}
              onClick={() => void resetManagedDrama()}>
              {dramaAction === "reset" ? "检查全剧中…" : "重置整部剧"}
            </button>
            <button className="danger-action" disabled={dramaAction !== null}
              onClick={() => void deleteManagedDrama()}>
              {dramaAction === "delete" ? "检查全剧中…" : "删除整部剧"}
            </button>
          </div>
          {dramaActionNote && <p className="episode-management-note">{dramaActionNote}</p>}
          <ErrorLine text={dramaActionError} />
        </section>
      )}

      <ErrorLine text={error} />
      {episodeActionNote && <p className="episode-management-note">{episodeActionNote}</p>}
      <ErrorLine text={episodeActionError} />
      {data && data.episodes.length === 0 && <div className="empty">还没有剧集，可以手动新建，也可以导入。</div>}
      <div className="list">
        {data?.episodes.map((ep) => (
          <div className="item episode-management-row" key={ep.id}>
            <a className="episode-management-link" href={`#/episode/${ep.id}`}
              onMouseEnter={() => prefetchEpisodeNavigation(ep.id)}
              onFocus={() => prefetchEpisodeNavigation(ep.id)}
              title={ep.assemblyComplete ? "该集总装已完成" : undefined}>
              <span className="episode-complete-label">
                {ep.assemblyComplete && <span className="asset-complete-dot" aria-label="总装已完成" />}
                <span><span className="code">{ep.code}</span>{ep.title}</span>
              </span>
              <span className="meta">
                {ep.seasonLabel && <span className="tag" style={{ marginRight: 8 }}>{ep.seasonLabel}</span>}
                第 {ep.ord} 集
                {ep.durationMs > 0 && ` · 原标注 ${Math.round(ep.durationMs / 1000)} 秒`}
              </span>
            </a>
            <span className="episode-management-actions">
              <button className="ghost" disabled={episodeAction !== null}
                onClick={() => void resetEpisode(ep)}>
                {episodeAction?.id === ep.id && episodeAction.kind === "reset" ? "检查中…" : "重置剧集"}
              </button>
              <button className="ghost danger" disabled={episodeAction !== null}
                onClick={() => void deleteManagedEpisode(ep)}>
                {episodeAction?.id === ep.id && episodeAction.kind === "delete" ? "检查中…" : "删除剧集"}
              </button>
            </span>
          </div>
        ))}
      </div>
      {confirmationDialog}
    </>
  );
}
