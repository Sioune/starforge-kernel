import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { mediaUrl } from "./media-source.ts";
import { startPolling } from "./polling.ts";
import { PipelineContentReadTracker } from "./pipeline-content-refresh.ts";
import { IdentityDecisionCard } from "./identity-decision-card.tsx";
import {PipelineMessage} from "./pipeline-message.tsx";
import { createDraftReadFence } from "./draft-read-fence.ts";
import { type AssetListItem } from "./api.ts";
import { api, invalidateEpisodeContentReads, type EpisodePipeline, type Job, type EpisodeMountPlan, type MountedEntity, type PropRemovalPlan, type ShotAssetRef, type ReplaceBlocked, type ResplitPlan, type ResplitShot, type Shot, type ShotReference } from "./api.ts";
import { AUTOMATION_MODE_DEFAULTS, resolveAutomationMode } from "../../src/shared/automation-mode.ts";
import { PIPELINE_EXECUTION_MODE_LABELS, type PipelineExecutionMode } from "../../src/shared/pipeline-mode.ts";
import { PROP_STATES, PROP_STATE_LABELS, type PropState } from "../../src/shots/prop-state-evidence.ts";
import { DEFAULT_EPISODE_PACING, episodePacingSource, explicitPacingOverride, resolveEpisodePacing } from "../../src/shared/episode-pacing.ts";
import { BlindAudiencePanel, DirectorPrevisPanel, StoryCausalityPanel } from "./previs-panel.tsx";
import { stripClientReferenceManifests, ErrorLine, useEnginePreference, ProjectScopeContext, useAsync, profilesForMode, engineProfileLabel, displayErrorCode, JIMENG_VIDEO_MODELS, JIMENG_LATEST_VIDEO_MODEL, isJimengVideoAdapter, isJimengVideoProfileId, Crumbs, categoryLabel, ITEM_TYPE_LABEL, STATUS_LABEL, KIND_LABEL, categoryOptionsFor, ASSET_CATEGORY_META } from "./app-shared.tsx";

export function ScriptBody({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const lines = String(text ?? "").split(/\r?\n/);
    const out: { header: string; body: string[] }[] = [];
    let current: { header: string; body: string[] } | null = null;
    for (const raw of lines) {
      const line = raw.trim();
      const m = /^\*\*(.+?)\*\*$/.exec(line);
      if (m) {
        if (current) out.push(current);
        current = { header: m[1], body: [] };
        continue;
      }
      if (!current) current = { header: "", body: [] };
      if (line) current.body.push(line);
    }
    if (current) out.push(current);
    return out;
  }, [text]);

  if (blocks.length === 0) return <p className="hint">（无剧本原文）</p>;
  return (
    <div>
      {blocks.map((b, i) => (
        <div key={i} style={{ marginBottom: 12 }}>
          {b.header && (
            <div className="mono" style={{ color: "var(--accent)", fontSize: 12, marginBottom: 4 }}>
              {b.header}
            </div>
          )}
          {b.body.map((line, j) => (
            <p key={j} style={{ margin: "0 0 3px", lineHeight: 1.75 }}>{line}</p>
          ))}
        </div>
      ))}
    </div>
  );
}

export function ShotDetail({ shot, onSaved }: { shot: Shot; onSaved: () => void }) {
  const draftFence = useMemo(() => createDraftReadFence<"prompt" | "keyframe" | "video">(), [shot.id]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const spec = useMemo(() => {
    if (!shot.specJson) return null;
    try {
      return JSON.parse(shot.specJson) as ResplitShot;
    } catch {
      return null;
    }
  }, [shot.specJson]);
  const [prompt, setPrompt] = useState(shot.prompt);
  const [keyframePrompt, setKeyframePrompt] = useState(shot.keyframePrompt || spec?.imagePrompt || "");
  const [videoPrompt, setVideoPrompt] = useState(stripClientReferenceManifests(shot.videoPrompt || spec?.videoPrompt || ""));
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (draftFence.pristine("prompt")) setPrompt(shot.prompt);
    if (draftFence.pristine("keyframe")) setKeyframePrompt(shot.keyframePrompt || spec?.imagePrompt || "");
    if (draftFence.pristine("video")) setVideoPrompt(stripClientReferenceManifests(shot.videoPrompt || spec?.videoPrompt || ""));
  }, [draftFence, shot.prompt, shot.keyframePrompt, shot.videoPrompt, spec?.imagePrompt, spec?.videoPrompt]);

  const dirty =
    prompt !== shot.prompt ||
    keyframePrompt !== (shot.keyframePrompt || spec?.imagePrompt || "") ||
    videoPrompt !== stripClientReferenceManifests(shot.videoPrompt || spec?.videoPrompt || "");

  const save = async () => {
    const submitted = draftFence.captureWrite(["prompt", "keyframe", "video"]);
    setSaving(true); setError(""); setNote("");
    try {
      await api.updateShot(shot.id, { prompt, keyframePrompt, videoPrompt });
      if (!draftFence.isActiveWrite(submitted)) return;
      setNote(draftFence.isCurrentWrite(submitted) ? "已保存。后续生图、生视频和 AI 总装都会使用这份最新提示词。"
        : "已保存提交时的分镜提示词；保存期间的新修改已保留，尚未保存。");
      onSaved();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (draftFence.isActiveWrite(submitted)) setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: 8, paddingLeft: 10, borderLeft: "2px solid var(--line)" }}>
      <IdentityDecisionCard key={shot.id} episodeId={shot.episodeId} shotId={shot.id} onChanged={onSaved} />
      {spec ? (
        <>
          {spec.logline && (
            <p className="hint" style={{ marginTop: 0 }}><strong>剧情任务：</strong>{spec.logline}</p>
          )}
          {spec.beats?.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 3 }}>分段节拍</div>
              {spec.beats.map((b, i) => (
                <div key={i} className="row" style={{ alignItems: "flex-start", gap: 8, marginBottom: 3 }}>
                  <span className="tag" style={{ minWidth: 62, textAlign: "center" }}>{b.startSec}-{b.endSec}s</span>
                  <span style={{ flex: 1, lineHeight: 1.7 }}>{b.action}</span>
                </div>
              ))}
            </div>
          )}
          {spec.dialogue?.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 3 }}>台词</div>
              {spec.dialogue.map((d, i) => (
                <p key={i} style={{ margin: "0 0 3px" }}>
                  <span className="tag accent" style={{ marginRight: 6 }}>{d.speaker}</span>
                  「{d.line}」
                  <span className="hint" style={{ marginLeft: 6 }}>{d.startSec}-{d.endSec}s</span>
                </p>
              ))}
            </div>
          )}
          <dl className="kv" style={{ marginTop: 8 }}>
            {spec.firstFrame && (<><dt>首帧</dt><dd>{spec.firstFrame}</dd></>)}
            {spec.performance && (<><dt>可见表演</dt><dd>{spec.performance}</dd></>)}
            {spec.camera && (<><dt>摄影</dt><dd>{spec.camera}</dd></>)}
            {spec.lastFrame && (<><dt>尾帧 / 交接</dt><dd>{spec.lastFrame}</dd></>)}
          </dl>
        </>
      ) : (
        <p className="hint" style={{ marginTop: 6 }}>这个分镜没有结构化拆镜结果，但仍可修改并保存提示词。</p>
      )}

      <div className="card" style={{ marginTop: 10, marginBottom: 0, background: "#12151b" }}>
        <div className="between" style={{ marginBottom: 8 }}>
          <strong>分镜提示词</strong>
          <button className="primary" disabled={saving || !dirty} onClick={() => void save()}>
            {saving ? "保存中…" : "保存并生效"}
          </button>
        </div>
        <label className="assembly-field">基础提示词
          <textarea rows={4} value={prompt} onChange={(e) => { draftFence.changed("prompt"); setNote(""); setPrompt(e.target.value); }}
            placeholder="分镜的基础画面与内容描述" />
        </label>
        <label className="assembly-field">关键帧生图提示词
          <textarea rows={6} value={keyframePrompt} onChange={(e) => { draftFence.changed("keyframe"); setNote(""); setKeyframePrompt(e.target.value); }}
            placeholder="用于生成关键帧总图的完整提示词" />
        </label>
        <label className="assembly-field">生视频提示词
          <textarea rows={6} value={videoPrompt} onChange={(e) => { draftFence.changed("video"); setNote(""); setVideoPrompt(e.target.value); }}
            placeholder="动作、运镜、台词和关键帧区域对应的完整提示词" />
        </label>
        <p className="hint">保存后，下一次生图、生视频会优先使用这里的关键帧/视频提示词；AI 总装导演也会读取最新版本。</p>
        {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
        {error && <ErrorLine text={error} />}
      </div>
    </div>
  );
}

type ResplitSettings = { minSeconds: number; maxSeconds: number; targetSeconds: number; profileId?: string; narrativeEnhancement: boolean };
type ReviewedResplit = { plan: ResplitPlan; settings: ResplitSettings };
type PacingField = "minSeconds" | "maxSeconds" | "targetSeconds";
type PacingDraft = Partial<Record<PacingField, string>>;
export type EpisodeWorkspaceTab = "content" | "pipeline" | "cognition" | "causality" | "previs" | "blind";
export type EpisodeWorkspaceFocus = "shots" | "animatic" | "canvas";

export function ResplitPanel({ episodeId, episodeLabel, targetSec, onApplied, initialReviewJobId }: {
  episodeId: string;
  episodeLabel: string;
  targetSec: number;
  onApplied: () => void;
  initialReviewJobId?: string;
}) {
  const draftFence = useMemo(() => createDraftReadFence<"settings" | "plan">(), [episodeId]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const request = useRef<{ tokens: ReturnType<typeof draftFence.captureWrite>; settings: ResplitSettings } | null>(null);
  const restoredJob = useRef<string | null>(null);
  const project = useContext(ProjectScopeContext);
  const projectPacing = project.productionContract?.pacing;
  const projectPacingResolved = resolveEpisodePacing(undefined, projectPacing);
  const [pacingDrafts, setPacingDrafts] = useState<PacingDraft>({});
  const [narrativeEnhancement, setNarrativeEnhancement] = useState(true);
  const [profileId, setProfileId] = useEnginePreference("kernel.engine.episode-resplit.text", "text-codex-local");
  const [plan, setPlan] = useState<ResplitPlan | null>(null);
  const [planSettings, setPlanSettings] = useState<ResplitSettings | null>(null);
  const [pendingPlan, setPendingPlan] = useState<ReviewedResplit | null>(null);
  const [busy, setBusy] = useState(initialReviewJobId ? "codex" : "");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [blocked, setBlocked] = useState<ReplaceBlocked | null>(null);
  const [codexJobId, setCodexJobId] = useState<string | null>(initialReviewJobId ?? null);
  const resultReadOnly = useRef(Boolean(initialReviewJobId));
  const [pendingTaskResult, setPendingTaskResult] = useState<string | null>(null);

  const automationMode = resolveAutomationMode(project.enginePreferences);
  const pacingOverrides = explicitPacingOverride(pacingDrafts);
  const effectivePacing = resolveEpisodePacing(pacingOverrides, projectPacing);
  const pacingSource = episodePacingSource(pacingOverrides, projectPacing);
  const profiles = useAsync(() => api.profilesByCapability("text"), []);
  const allowedProfiles = profilesForMode(profiles.data?.profiles ?? [], automationMode, "text");
  const modeDefaultProfileId = AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.episode-resplit.text"];
  const effectiveProfileId = allowedProfiles.some((profile) => profile.id === profileId)
    ? profileId
    : modeDefaultProfileId;
  const usesCodex = automationMode !== "deepseek";

  // The effective mode-compatible profile is a read-time view. Do not persist
  // it merely because this page or the profile catalogue finished loading.

  const settings = (enhancement = narrativeEnhancement): ResplitSettings => ({
    minSeconds: effectivePacing.minSeconds,
    maxSeconds: effectivePacing.maxSeconds,
    targetSeconds: effectivePacing.targetSeconds, profileId: effectiveProfileId, narrativeEnhancement: enhancement,
  });
  const changeSettings = () => {
    draftFence.changed("settings"); setNote(""); setBlocked(null);
    if (plan && planSettings) { setPendingPlan({ plan, settings: planSettings }); setPlan(null); setPlanSettings(null); }
  };
  const updatePacingDraft = (key: PacingField, value: string) => {
    changeSettings();
    setPacingDrafts((current): PacingDraft => ({ ...current, [key]: value }));
  };
  const receivePlan = (reviewed: ReviewedResplit, tokens: ReturnType<typeof draftFence.captureWrite>) => {
    if (!draftFence.isActiveWrite(tokens)) return;
    if (!draftFence.isCurrentWrite(tokens)) {
      setPendingPlan(reviewed);
      setNote("拆镜方案对应提交时的设置；你随后修改的设置已保留。可明确载入原方案及原设置，或按新设置重新生成。");
      return;
    }
    setNarrativeEnhancement(reviewed.settings.narrativeEnhancement);
    setPlan(reviewed.plan); setPlanSettings(reviewed.settings); setPendingPlan(null); setBlocked(null);
    setNote("拆镜审阅方案已通过校验；当前分镜和既有素材均未改动。");
  };
  const loadPendingPlan = () => {
    if (!pendingPlan || busy) return;
    draftFence.changed("settings"); draftFence.changed("plan");
    const reviewed = pendingPlan;
    if (reviewed.settings.profileId && reviewed.settings.profileId !== effectiveProfileId) setProfileId(reviewed.settings.profileId);
    setPacingDrafts({
      minSeconds: String(reviewed.settings.minSeconds),
      maxSeconds: String(reviewed.settings.maxSeconds),
      targetSeconds: String(reviewed.settings.targetSeconds),
    });
    setNarrativeEnhancement(reviewed.settings.narrativeEnhancement);
    receivePlan(reviewed, draftFence.captureWrite(["settings", "plan"]));
  };
  useEffect(() => {
    if (!initialReviewJobId || restoredJob.current === initialReviewJobId) return;
    restoredJob.current = initialReviewJobId; draftFence.changed("plan");
    resultReadOnly.current = true;
    request.current = { tokens: draftFence.captureWrite(["settings", "plan"]), settings: settings() };
    setPlan(null); setPlanSettings(null); setPendingPlan(null); setBlocked(null);
    setBusy("codex"); setCodexJobId(initialReviewJobId);
  }, [draftFence, initialReviewJobId]);

  const run = async () => {
    if (busy) return;
    resultReadOnly.current = false; setPendingTaskResult(null);
    draftFence.changed("plan");
    const submittedSettings = settings(true);
    const submitted = { tokens: draftFence.captureWrite(["settings", "plan"]), settings: submittedSettings };
    request.current = submitted;
    // 新生成任务一律进入已批准的正式规则；narrativeEnhancement=false 只用于忠实恢复历史审核稿。
    setNarrativeEnhancement(true);
    setBusy("preview");
    setError("");
    setNote("");
    setPlan(null);
    setPlanSettings(null); setPendingPlan(null); setBlocked(null);
    setCodexJobId(null);
    try {
      // 未手动修改的时长字段不随请求提交，由后端跟随当前项目设置；方案仍绑定请求时实际生效值。
      const body = {
        ...explicitPacingOverride(pacingDrafts),
        profileId: submittedSettings.profileId,
        narrativeEnhancement: true,
      };
      if (automationMode !== "deepseek") {
        const queued = await api.queueCodexResplit(episodeId, body);
        if (!draftFence.isActiveWrite(submitted.tokens)) return;
        setCodexJobId(queued.job.id);
        setBusy("codex");
        setNote("已交给本机智能体，任务正在后台队列中等待执行。你可以继续浏览页面。")
        return;
      }
      const res = await api.resplitPreview(episodeId, body);
      receivePlan({ plan: res.plan, settings: submittedSettings }, submitted.tokens);
    } catch (e) {
      if (draftFence.isActiveWrite(submitted.tokens)) { setError(e instanceof Error ? e.message : String(e)); setBusy(""); }
    } finally {
      if (automationMode === "deepseek" && draftFence.isActiveWrite(submitted.tokens)) setBusy("");
    }
  };

  useEffect(() => {
    if (!codexJobId) return;
    const submitted = request.current;
    if (!submitted) return;
    let active = true;
    const readOnly = resultReadOnly.current;
    const poll = async () => {
      try {
        const task = await api.codexResplitTask(episodeId, codexJobId, readOnly);
        if (!active || !draftFence.isActiveWrite(submitted.tokens)) return;
        if (task.status === "pending") {
          setBusy(""); setPendingTaskResult(task.job.id);
          setNote("已找到原拆镜任务，尚无当前版本的已处理结果。查看不会自动修复或替换分镜；可继续处理原结果。");
          return;
        }
        setPendingTaskResult(null);
        if (task.status === "queued" || task.status === "running") {
          setNote(task.status === "queued" ? "本机智能体任务已入队，等待本机执行。" : "本机智能体正在阅读剧本并按 EP 约束拆分镜。")
          return;
        }
        if (task.status === "retrying") {
          setCodexJobId(task.job.id);
          setNote(task.note ?? "本机智能体正在根据校验结果修正拆镜方案。")
          return;
        }
        setBusy("");
        setCodexJobId(null);
        if (task.status === "cancelled") {
          setError(""); setNote("原任务已取消，不会自动恢复或重新提交。");
          return;
        }
        if (task.status === "succeeded" && task.plan) {
          receivePlan({ plan: task.plan, settings: { ...submitted.settings, ...task.options,
            narrativeEnhancement: task.options?.narrativeEnhancement === true } }, submitted.tokens);
          return;
        }
        setError(task.error?.message ?? "本机智能体拆镜任务没有返回可用方案");
      } catch (e) {
        if (!active || !draftFence.isActiveWrite(submitted.tokens)) return;
        setBusy("");
        setCodexJobId(null);
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    const stop = startPolling(poll, 2000);
    return () => {
      active = false;
      stop();
    };
  }, [codexJobId, episodeId, draftFence, pendingTaskResult]);

  /**
   * 应用拆镜结果。
   * 被"已有产出"拦下时不当作报错，这是需要用户明确决定的事，
   * 所以单独进入确认状态，而不是扔一句红字让人没路可走。
   */
  const apply = async (force = false) => {
    if (!plan || !planSettings || busy) return;
    const submitted = draftFence.captureWrite(["settings", "plan"]);
    setBusy("apply");
    setError("");
    setNote("");
    try {
      const res = await api.resplitApply(episodeId, {
        ...planSettings,
        plan,
        force,
      });
      if (!draftFence.isActiveWrite(submitted)) return;
      if (res.applied === false) {
        // 需要用户明确确认：进入确认态，而不是当成报错
        if (draftFence.isCurrentWrite(submitted)) setBlocked(res.blocked);
        else setNote("提交时的方案未替换已有产出；设置已变化，旧强制确认已失效。");
        return;
      }
      const kept = res.result.detachedAssets ?? 0;
      setNote(
        `已应用提交时的方案：移除 ${res.result.removed} 个旧分镜，新建 ${res.result.created} 个` +
          (kept > 0 ? `；${kept} 张旧产出已从旧分镜上脱离并保留` : ""),
      );
      if (draftFence.isCurrentWrite(submitted)) { setPlan(null); setPlanSettings(null); }
      else setNote("已应用提交时的拆镜方案；应用期间的新设置已保留，尚未应用。");
      setBlocked(null);
      onApplied();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (draftFence.isActiveWrite(submitted)) setBusy("");
    }
  };

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>AI 重新拆分镜</h2>
        <span className={`tag ${narrativeEnhancement ? "ok" : "warn"}`}>
          {narrativeEnhancement ? "正式规则 · 对白优先" : "历史方案 · 旧版 EP"}
        </span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        按 EP 方法论重拆本集：<strong>单镜 {effectivePacing.minSeconds}-{effectivePacing.maxSeconds} 秒 / 目标总时长 {effectivePacing.targetSeconds} 秒</strong>、
        一镜一个主视觉任务、至多一处情绪转折、至多一个主运镜；
        分段从 0 连续覆盖到镜头结束，台词逐字保留。
      </p>

      {narrativeEnhancement && (
        <p className="hint" style={{ margin: "8px 0 0", color: "var(--accent-bright)" }}>
          正式工作流默认执行：命令、计划、判断和风险由在场角色自然说出；只有角色无法表达的背景、跨场压缩与钩子才使用旁白。生成后仍先审核，不会直接覆盖现有分镜。
        </p>
      )}
      {!narrativeEnhancement && (
        <p className="hint" style={{ margin: "8px 0 0", color: "#e5b567" }}>
          当前正在查看按旧规则生成的历史方案；若重新生成，将自动使用正式“对白优先”规则。
        </p>
      )}

      <p className="hint" style={{ margin: "6px 0 0" }}>
        时长优先级：手动修改 &gt; 当前项目生产设置 &gt; 系统默认（{DEFAULT_EPISODE_PACING.minSeconds}–{DEFAULT_EPISODE_PACING.maxSeconds} 秒 / 目标 {DEFAULT_EPISODE_PACING.targetSeconds} 秒）。
        当前实际生效：<strong>单镜 {effectivePacing.minSeconds}–{effectivePacing.maxSeconds} 秒 / 目标总时长 {effectivePacing.targetSeconds} 秒</strong>
        （当前生效来源：{pacingSource === "manual" ? "手动覆盖" : pacingSource === "project" ? "当前项目设置" : "系统默认"}；
        未改字段跟随当前项目 {projectPacingResolved.minSeconds}–{projectPacingResolved.maxSeconds} 秒 / 目标 {projectPacingResolved.targetSeconds} 秒；留空或非法值不会冒充手动覆盖）。
      </p>

      <div className="grid cols-2" style={{ marginTop: 10 }}>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>单镜时长区间（秒）</div>
          <div className="row">
            <input aria-label="拆镜最短时长" value={pacingDrafts.minSeconds ?? String(effectivePacing.minSeconds)}
              placeholder={String(projectPacingResolved.minSeconds)} onChange={(e) => updatePacingDraft("minSeconds", e.target.value)} style={{ width: 80 }} />
            <span className="hint">-</span>
            <input aria-label="拆镜最长时长" value={pacingDrafts.maxSeconds ?? String(effectivePacing.maxSeconds)}
              placeholder={String(projectPacingResolved.maxSeconds)} onChange={(e) => updatePacingDraft("maxSeconds", e.target.value)} style={{ width: 80 }} />
          </div>
        </div>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>
            目标总时长（秒，硬上限；当前项目 {projectPacingResolved.targetSeconds} 秒）
          </div>
          <input aria-label="拆镜目标总时长" value={pacingDrafts.targetSeconds ?? String(effectivePacing.targetSeconds)}
            placeholder={String(projectPacingResolved.targetSeconds)} onChange={(e) => updatePacingDraft("targetSeconds", e.target.value)} />
        </div>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>执行引擎</div>
          <select aria-label="拆镜执行引擎" value={effectiveProfileId} onChange={(e) => { changeSettings(); setProfileId(e.target.value); }}>
            {allowedProfiles.map((p) => (
              <option key={p.id} value={p.id} disabled={p.health ? !p.health.ok : false}>
                {engineProfileLabel(p, "episode-resplit")}{p.health && !p.health.ok ? "（未配置）" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>

      {usesCodex && (
        <p className="hint" style={{ margin: "10px 0 0", color: "var(--accent-bright)" }}>
          将以本机智能体（Codex纯血 / Gemini纯血）创建只读后台任务，输出先经过 EP 校验，再交由你决定是否应用。
        </p>
      )}
      {!usesCodex && (
        <p className="hint" style={{ margin: "10px 0 0", color: "#79b8ff" }}>
          当前为 DeepSeek 模式：正式拆镜只走外部 API 与普通 JSON 校验，不会创建本机智能体任务，也不会携带其严格 Schema。
        </p>
      )}

      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" disabled={busy !== ""} onClick={() => void run()}>
          {busy === "codex" ? "本机智能体生成正式分镜中…" : busy === "preview" ? "生成正式分镜中…（可能需 1 分钟）" : "生成正式拆镜方案"}
        </button>
        {plan && blocked === null && (
          <button disabled={busy !== ""} onClick={() => void apply()}>
            {busy === "apply" ? "应用中…" : `应用到本集（${plan.shots.length} 镜）`}
          </button>
        )}
        {plan && <button className="ghost" disabled={busy !== ""} onClick={() => { draftFence.changed("plan"); setPlan(null); setPlanSettings(null); setBlocked(null); }}>放弃</button>}
      </div>

      {pendingPlan && <div className="hint" style={{ marginTop: 12 }}>
        已保留 {pendingPlan.plan.shots.length} 镜原方案（单镜 {pendingPlan.settings.minSeconds}–{pendingPlan.settings.maxSeconds} 秒 / 目标 {pendingPlan.settings.targetSeconds} 秒）。不会按新设置自动应用。
        <button disabled={busy !== ""} onClick={loadPendingPlan}>载入原方案及原设置</button>
        <button className="ghost" disabled={busy !== ""} onClick={() => setPendingPlan(null)}>放弃保留方案</button>
      </div>}

      {pendingTaskResult && <button disabled={busy !== ""} onClick={() => {
        resultReadOnly.current = false;
        request.current = { tokens: draftFence.captureWrite(["settings", "plan"]), settings: settings() };
        setCodexJobId(pendingTaskResult); setPendingTaskResult(null); setBusy("codex");
      }}>继续处理原任务结果</button>}

      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      <ErrorLine text={error} />

      {blocked && (
        <div className="err-box" style={{ background: "#2a2418", borderColor: "#5c4a24", color: "#f0d9a8", marginTop: 12 }}>
          <strong>⚠ 这一集已有产出，需要你明确确认</strong>
          <div style={{ margin: "8px 0" }}>
            {blocked.shots.map((s) => (
              <div key={s.code} className="row" style={{ gap: 8 }}>
                <span className="tag" style={{ minWidth: 58, textAlign: "center" }}>{s.code}</span>
                <span style={{ flex: 1 }}>{s.title}</span>
                <span>{s.assets} 张</span>
              </div>
            ))}
          </div>
          <p style={{ margin: "8px 0", lineHeight: 1.7 }}>
            强制替换会移除这 {blocked.shots.length} 个旧分镜，但
            <strong>不会销毁那 {blocked.totalAssets} 张图</strong>，
            它们会从旧分镜上脱离、继续留在素材库里，只是暂时不挂在任何分镜上。
          </p>
          <div className="row">
            <button className="primary" disabled={busy !== ""} onClick={() => void apply(true)}>
              {busy === "apply" ? "应用中…" : `我确认，强制替换（${plan?.shots.length ?? 0} 镜）`}
            </button>
            <button className="ghost" disabled={busy !== ""} onClick={() => setBlocked(null)}>取消</button>
          </div>
        </div>
      )}

      {(busy === "preview" || busy === "codex") && (
        <p className="hint" style={{ marginTop: 8 }}>
          {busy === "codex"
            ? "本机智能体在后台按 EP 规则重排分镜；首轮结果不合格时会自动修正一次。"
            : "正在调用模型按 EP 规则重排分镜，并校验时长与分段连续性；不合格会自动重试一次。"}
        </p>
      )}

      {plan && (
        <div style={{ marginTop: 14 }}>
          <div className="row" style={{ flexWrap: "wrap", gap: 14, marginBottom: 8 }}>
            <span><strong>{plan.shots.length}</strong> 个镜头</span>
            <span>合计 <strong>{plan.totalSeconds}</strong> 秒</span>
            {plan.variantLabel && <span className="tag accent">{plan.variantLabel}</span>}
            {planSettings && (
              <span className={plan.totalSeconds > planSettings.targetSeconds ? "tag err" : "tag ok"}>
                方案绑定 单镜 {planSettings.minSeconds}–{planSettings.maxSeconds} 秒 / 硬上限 {planSettings.targetSeconds} 秒
              </span>
            )}
            <span className="hint">模型：{plan.profileLabel ?? "自动"}</span>
            <span className="hint">单镜：{plan.shots.map((s) => s.durationSec).join("/")} 秒</span>
          </div>
          {plan.narrativeAudit && (
            <div className="row" style={{ flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
              <span className="tag ok">有声覆盖 {plan.narrativeAudit.speechCoveragePercent}%</span>
              <span className="tag">对白 {plan.narrativeAudit.dialogueSeconds}s / 覆盖 {plan.narrativeAudit.dialogueCoveragePercent}%</span>
              <span className="tag accent">旁白 {plan.narrativeAudit.narrationSeconds}s / {plan.narrativeAudit.narrationCount} 段 · 有声占比 {plan.narrativeAudit.narrationSharePercent}%</span>
              {plan.narrativeAudit.silentShotCount > 0 && <span className="tag warn">全静默镜头 {plan.narrativeAudit.silentShotCount}</span>}
            </div>
          )}
          {plan.warnings.map((w, i) => (
            <p className="hint" key={i} style={{ color: "#e5b567" }}>⚠ {w}</p>
          ))}
          <div style={{ maxHeight: 460, overflowY: "auto", borderTop: "1px solid var(--line)" }}>
            {plan.shots.map((s: ResplitShot, i: number) => (
              <div key={i} style={{ padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
                <div className="between">
                  <strong>
                    <span className="code">SH{String(i + 1).padStart(3, "0")}</span>
                    {s.title}
                  </strong>
                  <span className="tag accent">{s.durationSec} 秒</span>
                </div>
                <p className="hint" style={{ margin: "4px 0" }}>{s.logline}</p>
                {(s.focusCharacters ?? []).length > 0 && (
                  <div className="hint" style={{ marginTop: 4, color: "var(--accent-bright)" }}>
                    <strong>人物认知：</strong>{s.focusCharacters.join("、")}
                    {(s.cognitionTasks ?? []).map((task) => (
                      <span key={`${task.characterName}-${task.type}`} style={{ marginLeft: 10 }}>
                        {task.characterName} · {cognitionTaskLabel[task.type] ?? task.type}
                      </span>
                    ))}
                  </div>
                )}
                <div className="hint" style={{ marginTop: 4 }}>
                  <strong>分段：</strong>
                  {s.beats.map((b, j) => (
                    <span key={j} style={{ marginRight: 10 }}>
                      {b.startSec}-{b.endSec}s {b.action}
                    </span>
                  ))}
                </div>
                {s.dialogue.length > 0 && (
                  <div className="hint" style={{ marginTop: 4 }}>
                    <strong>台词：</strong>
                    {s.dialogue.map((d, j) => (
                      <span key={j} style={{ marginRight: 12 }}>{d.speaker}「{d.line}」{d.startSec}-{d.endSec}s</span>
                    ))}
                  </div>
                )}
                {(s.narration ?? []).length > 0 && (
                  <div className="hint" style={{ marginTop: 4, color: "#c9b8ff" }}>
                    <strong>画外旁白：</strong>
                    {s.narration.map((n, j) => (
                      <span key={j} style={{ marginRight: 12 }}>「{n.line}」{n.startSec}-{n.endSec}s · {n.purpose}</span>
                    ))}
                  </div>
                )}
                <div className="hint" style={{ marginTop: 4 }}><strong>摄影：</strong>{s.camera}</div>
                <div className="hint" style={{ marginTop: 4 }}><strong>尾帧：</strong>{s.lastFrame}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export const PIPELINE_STEPS: { stage: EpisodePipeline["stage"]; label: string }[] = [
  { stage: "resplit", label: "重拆" },
  { stage: "mount-assets", label: "挂载" },
  { stage: "prepare-assets", label: "资产" },
  { stage: "write-keyframe-prompts", label: "帧提示词" },
  { stage: "generate-keyframes", label: "关键帧" },
  { stage: "keyframe-review", label: "帧确认" },
  { stage: "write-video-prompts", label: "视频提示词" },
  { stage: "generate-videos", label: "视频" },
  { stage: "create-assembly", label: "建总装" },
  { stage: "technical-trim", label: "技术修剪" },
  { stage: "director-review", label: "导演审片" },
  { stage: "assembly-qc", label: "总装 QC" },
  { stage: "assembly-package", label: "回顾/预告" },
  { stage: "render-master", label: "母版" },
  { stage: "generate-subtitles", label: "字幕稿" },
  { stage: "render-subtitles", label: "字幕成片" },
  { stage: "await-upscale", label: "超分回传" },
  { stage: "delivery-qc", label: "终检" },
];

export function EpisodePipelinePanel({ episodeId, onChanged, onContentChanged, shots: episodeShots, hasExistingAssembly = false, onOpenWorkspace }: {
  episodeId: string; onChanged: () => Promise<unknown>; onContentChanged: () => Promise<unknown>; shots?: Pick<Shot, "id" | "hasPreferredVideo">[]; hasExistingAssembly?: boolean;
  onOpenWorkspace?: (tab: EpisodeWorkspaceTab, focus?: EpisodeWorkspaceFocus) => void;
}) {
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const pipelineResult = useAsync(() => api.episodePipeline(episodeId, showDiagnostics), [episodeId, showDiagnostics]);
  const [forceResplit, setForceResplit] = useState(false);
  const [showResumePreview,setShowResumePreview]=useState(false);
  const previewResult = useAsync<{preview: Awaited<ReturnType<typeof api.episodePipelinePreview>>["preview"] | null}>(
    () => showResumePreview ? api.episodePipelinePreview(episodeId, forceResplit ? "rebuild" : "continue") : Promise.resolve({preview:null}),
    [episodeId, forceResplit, showResumePreview],
  );
  const project = useContext(ProjectScopeContext);
  const projectPacing = project.productionContract?.pacing;
  const [pacingDrafts, setPacingDrafts] = useState<PacingDraft>({});
  useEffect(() => { setPacingDrafts({}); }, [episodeId]);
  const pacingOverrides = explicitPacingOverride(pacingDrafts);
  const projectPacingResolved = resolveEpisodePacing(undefined, projectPacing);
  const effectivePacing = resolveEpisodePacing(pacingOverrides, projectPacing);
  const updatePacing = (key: PacingField, value: string) => {
    setPacingDrafts((current): PacingDraft => ({ ...current, [key]: value }));
  };
  const pacingSource = episodePacingSource(pacingOverrides, projectPacing);
  const automationMode = resolveAutomationMode(project.enginePreferences);
  const textProfiles = useAsync(() => api.profilesByCapability("text"), []);
  const imageProfiles = useAsync(() => api.profilesByCapability("image"), []);
  const videoProfiles = useAsync(() => api.profilesByCapability("video"), []);
  const allowedTextProfiles = profilesForMode(textProfiles.data?.profiles ?? [], automationMode, "text");
  const allowedImageProfiles = profilesForMode(imageProfiles.data?.profiles ?? [], automationMode, "image");
  const [textProfileId, setTextProfileId] = useEnginePreference("kernel.engine.pipeline.text", "text-codex-local");
  const [imageProfileId, setImageProfileId] = useEnginePreference("kernel.engine.pipeline.image", "image-codex-local");
  const [videoProfileId, setVideoProfileId] = useEnginePreference("kernel.engine.pipeline.video", "video-jimeng-cli");
  const [jimengModel, setJimengModel] = useEnginePreference("kernel.engine.pipeline.jimeng-model", JIMENG_LATEST_VIDEO_MODEL);
  const [executionMode, setExecutionMode] = useEnginePreference("kernel.engine.pipeline.execution-mode", "keyframe-gated");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [directorNotes, setDirectorNotes] = useState<Record<string, string>>({});
  const pipeline = pipelineResult.data?.pipeline ?? null;
  const contentReads = useMemo(() => new PipelineContentReadTracker(), [episodeId]);
  const [contentReadConfirmed, setContentReadConfirmed] = useState(false);
  useEffect(() => {
    if (!pipelineResult.data || pipeline && pipeline.episodeId !== episodeId) { setContentReadConfirmed(false); return; }
    let active = true;
    setContentReadConfirmed(contentReads.confirmed(pipeline));
    void contentReads.refresh(pipeline, onContentChanged, episodeId)
      .then(confirmed => { if (active) setContentReadConfirmed(confirmed); })
      .catch(() => { if (active) setContentReadConfirmed(false); });
    return () => { active = false; };
  }, [episodeId, contentReads, pipelineResult.data, onContentChanged]);
  const preview = previewResult.data?.preview ?? null;
  const running = pipeline?.status === "running";
  const keyframeGatePaused = Boolean(pipeline && pipeline.status === "paused" && pipeline.stage === "keyframe-review");
  const chosenJimengModel = JIMENG_VIDEO_MODELS.find((model) => model === jimengModel) ?? JIMENG_LATEST_VIDEO_MODEL;
  const selectedVideoProfile = (videoProfiles.data?.profiles ?? []).find((profile) => profile.id === videoProfileId);
  const usesJimeng = isJimengVideoAdapter(selectedVideoProfile?.adapter) || isJimengVideoProfileId(videoProfileId);
  const chosenExecutionMode: PipelineExecutionMode = executionMode === "end-to-end" ? "end-to-end" : "keyframe-gated";

  useEffect(() => {
    if (pipeline) setForceResplit(pipeline.config.resplitPolicy === "rebuild");
  }, [pipeline?.id]);

  useEffect(() => {
    if (contentReadConfirmed && (!pipeline || (pipeline.status !== "running" && pipeline.status !== "attention"))) return;
    return startPolling(async signal => {
      const next = await pipelineResult.reload();
      if (!signal.aborted && next) await contentReads.refresh(next.pipeline, onContentChanged, episodeId);
    }, !contentReadConfirmed ? 2000 : showDiagnostics ? 15_000 : pipeline?.status === "attention" ? 10_000 : 2000, false);
  }, [pipeline?.id, pipeline?.status, pipelineResult.reload, onContentChanged, showDiagnostics, contentReads, contentReadConfirmed]);

  const start = async () => {
    if (forceResplit && !window.confirm("将忽略并重建现有分镜。旧分镜会从本集制作链中移除；已有图片或视频文件会保留为脱离分镜的归档，但不再计入本集成果。是否继续？")) return;
    setBusy("start"); setError("");
    try {
      const config = {
        textProfileId: textProfileId || AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.pipeline.text"],
        imageProfileId: imageProfileId || AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.pipeline.image"],
        videoProfileId: videoProfileId || "video-jimeng-cli",
        jimengModel: chosenJimengModel,
        // 只提交显式手动修改的时长字段；未改字段由后端跟随当前项目设置或系统默认。
        ...pacingOverrides,
        executionMode: chosenExecutionMode,
        finishTarget: "subtitled-final" as const,
        assemblyMode: "safe-auto" as const,
        autoSubtitles: true as const,
      };
      if (forceResplit && pipeline) {
        await api.resetEpisodePipeline(episodeId, { mode: "from-script", config,
          reason: "用户勾选忽略现有分镜并确认从剧本重新拆分" });
      } else {
        await api.startEpisodePipeline(episodeId, { ...config, resplitPolicy: forceResplit ? "rebuild" : "continue" });
      }
      pipelineResult.reload();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const startAssembly = async () => {
    if (!window.confirm("将按当前最新优选视频重新同步总装，并重新执行技术修剪、导演审片、下集预告、BGM、人物首次出场标记、母版和字幕成片。默认不加入前情回顾。旧成片与历史 EDL 会保留。是否继续？")) return;
    setBusy("assembly"); setError("");
    try {
      await api.startAssemblyAutomation(episodeId, {
        includeRecap: false,
        includePreview: true,
        includeBgm: true,
        includeCharacterLabels: true,
      });
      pipelineResult.reload();
      onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const pause = async () => {
    setBusy("pause"); setError("");
    try { await api.pauseEpisodePipeline(episodeId); pipelineResult.reload(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const cancel = async () => {
    if (!window.confirm("取消自动化？已完成的分镜、资产和成片都会保留，当前活动 Job 将从流水线解除；之后可以修改配置并重新启动。")) return;
    setBusy("cancel"); setError("");
    try { await api.cancelEpisodePipeline(episodeId); pipelineResult.reload(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const resume = async () => {
    setBusy("resume"); setError("");
    try {
      await api.resumeEpisodePipeline(episodeId, {
        executionMode: chosenExecutionMode,
        textProfileId: textProfileId || "text-codex-local",
        imageProfileId: imageProfileId || "image-codex-local",
        videoProfileId: videoProfileId || "video-jimeng-cli",
        jimengModel: chosenJimengModel,
      });
      pipelineResult.reload();
    }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const resumeShot = async (node: NonNullable<EpisodePipeline["shotCheckpoints"]>[number]) => {
    if (!pipeline) return;
    setBusy(`resume-shot:${node.id}`); setError("");
    try {
      await api.resumeEpisodeShotPipeline(episodeId, node.shotId, {
        runId: pipeline.runId, checkpointId: node.id, checkpointUpdatedAt: node.updatedAt,
      });
      pipelineResult.reload();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); pipelineResult.reload(); }
    finally { setBusy(""); }
  };

  const resetAutomation = async (mode: "current-shots" | "from-script") => {
    const fromCurrent = mode === "current-shots";
    const warning = fromCurrent
      ? "将保留当前分镜正文，从“AI 分析并挂载资产”重新开始。当前分镜上的旧资产引用、提示词和媒体选择会解除绑定；文件、任务记录、旧总装及发行记录仍会归档保留。是否继续？"
      : "将从原始剧本重新拆分本集。当前分镜及其媒体会退出本集当前制作链，但文件、任务记录、旧总装及发行记录仍会归档保留。是否彻底重跑？";
    if (!window.confirm(warning)) return;
    setBusy(fromCurrent ? "reset-current" : "reset-script"); setError("");
    try {
      await api.resetEpisodePipeline(episodeId, {
        mode,
        reason: fromCurrent ? "用户选择以当前分镜重新开始自动化" : "用户选择从剧本彻底重跑自动化",
        config: {
          textProfileId: textProfileId || AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.pipeline.text"],
          imageProfileId: imageProfileId || AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.pipeline.image"],
          videoProfileId: videoProfileId || "video-jimeng-cli",
          jimengModel: chosenJimengModel,
          ...pacingOverrides,
          executionMode: chosenExecutionMode,
          finishTarget: "subtitled-final",
          assemblyMode: "safe-auto",
          autoSubtitles: true,
        },
      });
      pipelineResult.reload();
      onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const regenerateEpisodeVideos = async () => {
    if (!window.confirm(
      `将保留全部关键帧、参考图和当前视频提示词，解除当前视频优选（旧视频仍保留为候选），`
      + `然后用 ${chosenJimengModel} 重新生成整集所有分镜的视频并重新总装。`
      + "历史的旧成片、任务记录和原视频都会保留。没有流水线的旧集数会先用现有成果建立流水线。是否继续？")) return;
    setBusy("regenerate-videos"); setError("");
    try {
      await api.regenerateEpisodeVideos(episodeId, chosenJimengModel);
      pipelineResult.reload();
      onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const steps=PIPELINE_STEPS.filter(step=>step.stage !== "await-upscale" || pipeline?.outputs.deliveryMode === "upscale" || pipeline?.stage === "await-upscale");
  const currentStep = pipeline
    ? steps.findIndex((step) => step.stage === pipeline.stage)
    : preview ? steps.findIndex((step) => step.stage === preview.stage) : -1;
  const videoStep = steps.findIndex((step) => step.stage === "generate-videos");
  const legacyCompletion = pipeline?.status === "completed" && !pipeline.finalComplete;
  const legacyVideosReady = Boolean(pipeline && pipeline.counts.shots > 0 && pipeline.counts.videos >= pipeline.counts.shots);
  // Legacy/manual episodes may have no pipeline. The episode's current shot
  // selections are already loaded; a diagnostic preview is not an entry gate.
  const assemblyCounts = episodeShots !== undefined
    ? { shots: episodeShots.length, videos: episodeShots.filter(shot => shot.hasPreferredVideo).length }
    : pipeline?.counts ?? preview?.audit.counts;
  const assemblyReady = Boolean(assemblyCounts && assemblyCounts.shots > 0 && assemblyCounts.videos >= assemblyCounts.shots);
  const reassembly = hasExistingAssembly || Boolean(pipeline?.outputs.assemblyId) || Boolean(pipeline?.finalComplete);
  const visualStep = legacyCompletion ? (legacyVideosReady ? videoStep + 1 : videoStep) : currentStep;
  const statusLabel = pipeline?.status === "running" ? "自动运行中"
    : pipeline?.status === "waiting-upload" ? "待上传超分正片"
    : pipeline?.status === "attention" ? "需要处理"
    : pipeline?.stage === "keyframe-review" ? "关键帧待确认"
    : pipeline?.status === "completed" ? (pipeline.partialCompletion ? "完成 · 有跳过" : pipeline.finalComplete ? "字幕成片完成" : legacyVideosReady ? "待安全总装" : "待补齐视频")
    : pipeline?.status === "cancelled" ? "已取消"
    : pipeline ? "已暂停" : "尚未启动";

  return (
    <section className={`episode-pipeline-card${pipeline ? ` is-${pipeline.status}` : ""}`}>
      <div className="episode-pipeline-head">
        <div>
          <span className="prompt-engine-kicker">EPISODE AUTOPILOT · QUALITY GATES</span>
          <h2>剧集级持久化流水线</h2>
          <button className="sm" onClick={() => setShowDiagnostics(value => !value)}>{showDiagnostics ? "收起详细诊断" : "展开实时质检诊断"}</button>
          <button className="sm" onClick={() => {setShowResumePreview(true);previewResult.reload();}}>检查续跑起点</button>
          {!showDiagnostics && <p className="hint">进度计数显示已登记的优选；不代替生成与交付前的实时质量校验。</p>}
          <p>可选择一站到底，也可在关键帧总图出齐后停下人工核对跨集人物、场景和道具，再继续视频生产；总装可随时按最新分镜反复重跑。</p>
        </div>
        <span className={`pipeline-status ${pipeline?.status ?? "idle"}`}><i />{statusLabel}</span>
      </div>

      <div className="pipeline-track" aria-label="流水线阶段">
        {steps.map((step, index) => {
          const done = Boolean(pipeline?.finalComplete) || index < visualStep;
          const active = !pipeline?.finalComplete && index === visualStep;
          return <div key={step.stage} className={`pipeline-step${done ? " done" : ""}${active ? " active" : ""}`}>
            <span>{done ? "✓" : index + 1}</span><b>{step.label}</b>
          </div>;
        })}
      </div>

      {!pipeline && preview && (
        <div className="pipeline-live pipeline-preview">
          <div className="between"><strong>启动前续跑扫描</strong><span>{preview.stageLabel}</span></div>
          <p>{preview.message}</p>
          <div className="pipeline-resume-audit">
            <strong>点击启动后将锁定并继承这些成果</strong>
            <span><b>保留：</b>{preview.audit.preserved.length ? preview.audit.preserved.join("、") : "本集尚无可继承产物"}</span>
            <span><b>补缺：</b>{preview.audit.missing.length ? preview.audit.missing.join("、") : "无"}</span>
          </div>
        </div>
      )}

      {pipeline && (
        <div className="pipeline-live">
          <div className="hint">当前流水线方式：{PIPELINE_EXECUTION_MODE_LABELS[pipeline.config.executionMode ?? "end-to-end"]}</div>
          <div className="hint">本次实际时长：单镜 {pipeline.config.minSeconds}–{pipeline.config.maxSeconds} 秒 / 目标总时长 {pipeline.config.targetSeconds} 秒</div>
          <div className="hint">续跑沿用以上已确认的历史配置，不覆盖；修改项目设置不会改写这段历史配置。</div>
          <div className="pipeline-progress"><span style={{ width: `${Math.round(pipeline.progress * 100)}%` }} /></div>
          <div className="between">
            <strong>{pipeline.stageLabel}</strong>
            <span className="mono">{Math.round(pipeline.progress * 100)}%</span>
          </div>
          <PipelineMessage text={pipeline.message} info={pipeline.messageInfo}/>
          {keyframeGatePaused && onOpenWorkspace && (
            <div className="pipeline-resume-audit" style={{ borderColor: "rgba(239, 179, 79, .45)" }}>
              <strong>关键帧分段暂停点 · 生成视频前先看动态分镜</strong>
              <span>关键帧阶段已完成并暂停，只有你手动确认后才会继续视频生成。下方快捷入口只切换查看工作台，不发送生成请求，也不会自动继续。</span>
              <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                <button className="primary" onClick={() => onOpenWorkspace("previs", "animatic")}>先看动态分镜</button>
                <button className="ghost" onClick={() => onOpenWorkspace("previs", "canvas")}>查看导演画布</button>
                <button className="ghost" onClick={() => onOpenWorkspace("causality")}>查看剧情因果</button>
                <button className="ghost" onClick={() => onOpenWorkspace("blind")}>查看观众盲审</button>
                <button className="ghost" onClick={() => onOpenWorkspace("content", "shots")}>跳到本集分镜</button>
              </div>
              <small>保留手动选择继续：确认无误后再点击下方“关键帧已确认，继续后半程”。未授权不会触发生成。</small>
            </div>
          )}
          {pipeline.shotCheckpoints?.filter(node => node.identityDecisionPending || (node.status === "attention" && node.error?.code === "ASSET_DISCOVERY_DECISION"))
            .map(node => <IdentityDecisionCard key={node.id} episodeId={episodeId} shotId={node.shotId}
              refreshKey={node.updatedAt} onChanged={() => { pipelineResult.reload(); onChanged(); }} />)}
          {Boolean(pipeline.shotCheckpoints?.length) && <details className="pipeline-resume-audit">
            <summary>逐镜推进 · {pipeline.shotCheckpoints!.length} 镜（无依赖镜头独立继续）</summary>
            {pipeline.shotCheckpoints!.map(node => <div key={node.id} className="pipeline-lane-card">
              <a href={`#/shot/${node.shotId}`}>{node.shotCode}</a>
              <strong>{node.stageLabel} · {node.status === "attention" ? "需要处理" : node.status === "completed" ? "已完成" : node.status === "paused" ? "已暂停" : node.status === "cancelled" ? "已取消" : "推进中"}</strong>
              <PipelineMessage text={node.message} info={node.messageInfo}/>
              {node.dependencyWait && <small>等待前置镜头：{node.dependencyWait.reason}</small>}
              {node.recoveryIssues.map(issue => <small key={issue.key}>{issue.message}
                {issue.nextCheckAt && ` · 下次检查 ${new Date(issue.nextCheckAt).toLocaleTimeString("zh-CN")}`}</small>)}
              {!node.messageInfo&&node.error&&<PipelineMessage text={node.error.message}/>}
              {node.status === "attention" && ["running", "attention"].includes(pipeline.status)
                && ["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "write-video-prompts", "generate-videos"].includes(pipeline.stage)
                && <><button className="sm" disabled={busy !== ""} onClick={() => void resumeShot(node)}>
                  {busy === `resume-shot:${node.id}` ? "正在接回…" : "仅继续此镜"}</button>
                <small>保留原任务和当前流水线通道；不解除其他镜头的暂停，不代替人工特批。</small></>}
            </div>)}
          </details>}
          {pipeline.sceneContinuity && <div className="pipeline-resume-audit">
            <strong>整集场景承接预检 · 随分镜首尾描述实时更新</strong>
            <span>无缝承接 {pipeline.sceneContinuity.continuous} · 同地点非无缝 {pipeline.sceneContinuity.sameLocation} · 新场景 {pipeline.sceneContinuity.newScene} · 证据不足 {pipeline.sceneContinuity.autoReview}</span>
            {pipeline.sceneContinuity.autoReview > 0 && <span>证据不足的镜头按独立镜头生成，不误用上一镜 Last；公共实体交由可用质检或人工质量闸门对照，不会逐镜暂停。</span>}
            {pipeline.sceneContinuity.manualReview > 0 && <span>人工明确标记待复核：{pipeline.sceneContinuity.entries.filter((entry) => entry.mode === "review" && entry.source === "manual").map((entry) => entry.shotCode).join("、")}。生图前将一次性列出，等待确认。</span>}
          </div>}
          {pipeline.keyframeReadiness && (pipeline.keyframeReadiness.review > 0 || pipeline.keyframeReadiness.watch > 0) && <div className="pipeline-resume-audit">
            <strong>整集关键帧可实现性预检 · 高品质分段模式付费前拦截</strong>
            <span>需调整构图 {pipeline.keyframeReadiness.review} 镜 · 状态/空间关系重点核查 {pipeline.keyframeReadiness.watch} 镜</span>
            {pipeline.keyframeReadiness.entries.map((entry) => <span key={entry.shotId}>
              <b>{entry.shotCode} {entry.level === "review" ? "需先调整" : "重点核查"}：</b>{entry.issues.join("；")}
            </span>)}
          </div>}
          {pipeline.resumeAudit && (
            <div className="pipeline-resume-audit">
              <strong>续跑扫描 · 已保护现有成果</strong>
              <span><b>保留：</b>{pipeline.resumeAudit.preserved.length ? pipeline.resumeAudit.preserved.join("、") : "本集尚无可继承产物"}</span>
              <span><b>补缺：</b>{pipeline.resumeAudit.missing.length ? pipeline.resumeAudit.missing.join("、") : "无"}</span>
            </div>
          )}
          <div className="pipeline-counts">
            <span>分镜 <b>{pipeline.counts.shots}</b></span>
            <span>资产 <b>{pipeline.counts.assetsReady}/{pipeline.counts.assetsTotal}</b></span>
            <span>关键帧提示词 <b>{pipeline.counts.keyframePrompts}/{pipeline.counts.shots}</b></span>
            <span>关键帧 <b>{pipeline.counts.keyframes}/{pipeline.counts.shots}</b></span>
            {pipeline.counts.keyframeCandidates > 0 && <span>待确认候选 <b>{pipeline.counts.keyframeCandidates}</b></span>}
            <span>视频提示词 <b>{pipeline.counts.videoPrompts}/{pipeline.counts.shots}</b></span>
            <span>视频 <b>{pipeline.counts.videos}/{pipeline.counts.shots}</b></span>
            <span>无字幕母版 <b>{pipeline.outputs.masterRenderId ? "已建档" : "待生成"}</b></span>
            <span>字幕成片 <b>{pipeline.finalComplete ? "已完成" : pipeline.outputs.subtitleTrackId ? "处理中" : "待生成"}</b></span>
          </div>
          {pipeline.outputs.assemblyId && <a className="assembly-download" href={`#/assembly/${pipeline.outputs.assemblyId}`}>打开本集总装 ›</a>}
          {pipeline.error && <div className="pipeline-error"><b>{displayErrorCode(pipeline.error.code)}</b>{pipeline.error.message}</div>}
          {pipeline.directorWarnings?.length > 0 && <div className="pipeline-resume-audit">
            <strong>AI 总装导演 · 自动执行与人工验收提醒 {pipeline.directorWarnings.length} 项</strong>
            <span>自动化不会因此暂停。请在成片验收时对照原视频，特别核对对白、节奏、剧情因果和重生成镜头；未成功的项目明确保留原片，不会伪称已执行。</span>
            {pipeline.directorWarnings.map((item, index) => <div key={`${item.shotCode}-${item.action}-${index}`} className="pipeline-resume-audit">
              <b>{item.shotCode} · {item.instruction}</b>
              <span>{item.status === "applied-risk" ? "已自动修改 · 待人工验收" : item.status === "regenerating" ? "正在自动重生成" : item.status === "regenerated" ? "已重生成并替换 · 待人工验收" : item.status === "manual" ? "需人工核对 · 确认后继续" : item.status === "failed" ? "自动执行失败 · 保留原片" : "无法定位执行目标"}：{item.reason}</span>
  {(item.status === "manual" || item.status === "failed" || item.status === "unresolved") && <button className="ghost" disabled={busy !== ""}
    onClick={() => {
      setBusy(`director-warning-${item.shotCode}`); setError("");
      void api.resolveDirectorWarnings(episodeId, [item.shotCode])
        .then(() => pipelineResult.reload())
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
        .finally(() => setBusy(""));
    }}>确认已处理</button>}
              {item.originalAssetId && <details><summary>对比原片{item.newAssetId ? "与新片" : ""}</summary>
                <div className="row">
                  <div><span>原优选视频</span><video controls preload="none" style={{ maxWidth: 280, display: "block" }} src={mediaUrl(`/api/assets/${item.originalAssetId}/file`)} /></div>
                  {item.newAssetId && <div><span>导演返工新视频</span><video controls preload="none" style={{ maxWidth: 280, display: "block" }} src={mediaUrl(`/api/assets/${item.newAssetId}/file`)} /></div>}
                </div>
              </details>}
            </div>)}
          </div>}
          {pipeline.directorReview && pipeline.directorReview.pending.length > 0 && <div className="pipeline-resume-audit">
            <strong>AI 总装导演 · 待处理 {pipeline.directorReview.pending.filter((item) => !pipeline.directorReview?.decisions[item.id]).length} 项</strong>
            <span>可执行的剪辑已写入总装；以下建议未被默默跳过。请打开<a href={`#/assembly/${pipeline.directorReview.assemblyId}`}>总装工作台</a>处理，修改剪辑后续跑会重新审片；若决定保留现状，请逐项记录理由。</span>
            {pipeline.directorReview.pending.map((item) => {
              const decision = pipeline.directorReview?.decisions[item.id];
              const noteKey = `${pipeline.directorReview?.runKey}:${item.id}`;
              return <div key={item.id} className="pipeline-resume-audit">
                <b>{item.shotCode} · {item.action}：{item.instruction}</b>
                <span>{item.reason}</span>
                {decision ? <span>已确认保留 · {decision.note}</span>
                  : <div className="row">
                    <input value={directorNotes[noteKey] ?? ""} placeholder="说明为何保留现状（至少 4 字）"
                      onChange={(event) => setDirectorNotes((current) => ({ ...current, [noteKey]: event.target.value }))} />
                    <button className="ghost"
                      disabled={busy !== "" || (directorNotes[noteKey] ?? "").trim().length < 4}
                      onClick={() => {
                        setBusy(`director-${item.id}`); setError("");
                        void api.resolveDirectorAdvice(episodeId, item.id, "keep", directorNotes[noteKey] ?? "")
                          .then(() => pipelineResult.reload())
                          .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                          .finally(() => setBusy(""));
                      }}>决定保留</button>
                  </div>}
              </div>;
            })}
          </div>}
          {pipeline.keyframeBlocks?.length > 0 && <div className="pipeline-error" style={{ borderColor: "#8a6929", color: "#e8c77b" }}>
            <b>待修复关键帧 {pipeline.keyframeBlocks.length} 镜 · 未算完成、不会进入生视频</b>
            {pipeline.keyframeBlocks.map((block) => <span key={block.shotId}>
              <a href={`#/shot/${block.shotId}`}>{block.shotCode}</a> · {block.category}：{block.reason}
              <button className="ghost" style={{ marginLeft: 8 }} disabled={busy !== ""}
                onClick={() => {
                  if (!confirm(`确认接受 ${block.shotCode} 的当前提示词？\n将跳过自动重规划并重新生成关键帧。`)) return;
                  setBusy(`accept-${block.shotId}`); setError("");
                  void api.acceptKeyframeBlock(episodeId, block.shotId).then(() => pipelineResult.reload())
                    .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setBusy(""));
                }}>接受当前提示词并继续</button>
              <small>请修改分镜机位、逐格状态或资产参考；仅追加同一质检意见不会重复付费生图。修改后从检查点继续。</small>
            </span>)}
          </div>}
          {pipeline.propContinuityBlocks?.length > 0 && <div className="pipeline-error" style={{ borderColor: "#8a6929", color: "#e8c77b" }}>
            <b>道具剧情连续性待确认 {pipeline.propContinuityBlocks.length} 镜 · 这些镜头不会付费提交</b>
            {pipeline.propContinuityBlocks.map((block) => <span key={block.shotId}>
              <a href={`#/shot/${block.shotId}`}>{block.shotCode}</a> · {block.propNames.join("、")}：{block.reason}
              <button className="primary" style={{ marginLeft: 8 }} disabled={busy !== ""}
                onClick={() => {
                  setBusy(`prop-approval-${block.shotId}`); setError("");
                  void api.setPropContinuityApproval(block.shotId, true).then(() => pipelineResult.reload())
                    .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setBusy(""));
                }}>人工特批：按当前方案继续</button>
              <small>可在这里一键特批，无需补证据或改稿；也可进入分镜工作台自行修改。无依赖镜头继续处理。</small>
            </span>)}
          </div>}
          {pipeline.skippedTasks.length > 0 && (
            <div className="pipeline-error" style={{ borderColor: "#8a6929", color: "#e8c77b" }}>
              <b>已自动跳过 {pipeline.skippedTasks.length} 项</b>
              {pipeline.skippedTasks.map((task) => (
                <span key={task.targetId + ":" + task.stage}>
                  {task.label} · {task.stage} · 重试 {task.attempts} 次后跳过：{task.message}
                  {task.stage === "generate-keyframes" && <button className="ghost" style={{ marginLeft: 8 }}
                    disabled={busy !== "" || running}
                    onClick={() => {
                      setBusy(`retry-${task.targetId}`); setError("");
                      void api.retrySkippedKeyframe(episodeId, task.targetId).then(() => pipelineResult.reload())
                        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                        .finally(() => setBusy(""));
                    }}>解除跳过，待续跑</button>}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {!running && (!pipeline || pipeline.status !== "completed") && (
        <div className="pipeline-config">
          <label><span>自动化方式</span><select value={chosenExecutionMode} onChange={(event) => setExecutionMode(event.target.value)}>
            <option value="keyframe-gated">{PIPELINE_EXECUTION_MODE_LABELS["keyframe-gated"]}（推荐高品质）</option>
            <option value="end-to-end">{PIPELINE_EXECUTION_MODE_LABELS["end-to-end"]}（快速生产）</option>
          </select><small>{chosenExecutionMode === "keyframe-gated" ? "从零自动做到全镜关键帧后暂停；人工优选确认后再继续视频与交付。" : "视频回收后直接自动优选，不执行视频质量核验；继续总装与字幕成片。"}</small></label>
          <label><span>分析与提示词</span><select value={textProfileId} onChange={(event) => setTextProfileId(event.target.value)}>
            {allowedTextProfiles.map((profile) => <option key={profile.id} value={profile.id}>{engineProfileLabel(profile, "episode-resplit")}</option>)}
          </select></label>
          <label><span>资产与关键帧生图</span><select value={imageProfileId} onChange={(event) => setImageProfileId(event.target.value)}>
            {allowedImageProfiles.map((profile) => <option key={profile.id} value={profile.id}>{engineProfileLabel(profile, "keyframe-image")}</option>)}
          </select></label>
          <label><span>视频生成</span><select value={videoProfileId} onChange={(event) => setVideoProfileId(event.target.value)}>
            {(videoProfiles.data?.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{engineProfileLabel(profile, "video-generation")}</option>)}
          </select></label>
          {usesJimeng && <label><span>即梦模型</span><select value={chosenJimengModel} onChange={(event) => setJimengModel(event.target.value)}>
            {JIMENG_VIDEO_MODELS.map((model) => <option key={model} value={model}>{model}</option>)}
          </select>{chosenJimengModel === "Seedance 2.5 (样片模式)" && <small>总装自动输出带字幕与 BGM 的 480P 纯正片；外部超分至 720P 后上传，再加入片头片尾正式交付。</small>}
          {chosenJimengModel === "Seedance 2.6 Flash" && <small>默认生成 720P；无需超分，直接进入正式总装。</small>}</label>}
          <div className="pipeline-pacing-config" style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
            <label><span>单镜最短（秒）</span><input type="number" min={1} value={pacingDrafts.minSeconds ?? String(effectivePacing.minSeconds)}
              placeholder={String(projectPacingResolved.minSeconds)}
              onChange={(event) => updatePacing("minSeconds", event.target.value)} style={{ width: 84 }} /></label>
            <label><span>单镜最长（秒）</span><input type="number" min={1} value={pacingDrafts.maxSeconds ?? String(effectivePacing.maxSeconds)}
              placeholder={String(projectPacingResolved.maxSeconds)}
              onChange={(event) => updatePacing("maxSeconds", event.target.value)} style={{ width: 84 }} /></label>
            <label><span>目标总时长（秒）</span><input type="number" min={1} value={pacingDrafts.targetSeconds ?? String(effectivePacing.targetSeconds)}
              placeholder={String(projectPacingResolved.targetSeconds)}
              onChange={(event) => updatePacing("targetSeconds", event.target.value)} style={{ width: 96 }} /></label>
            <small style={{ flexBasis: "100%" }}>
              {pipeline && <>续跑历史配置（不覆盖）：<strong>单镜 {pipeline.config.minSeconds}–{pipeline.config.maxSeconds} 秒 / 目标 {pipeline.config.targetSeconds} 秒</strong>；下方输入仅在你重跑（从当前分镜或从剧本）时生效。</>}
              {pipeline ? "重跑/重置实际生效：" : "本次启动实际生效："}
              <strong>单镜 {effectivePacing.minSeconds}–{effectivePacing.maxSeconds} 秒 / 目标 {effectivePacing.targetSeconds} 秒</strong>（
              {pacingSource === "manual" ? "手动覆盖" : pacingSource === "project" ? "当前项目设置" : "系统默认"}）。
              未改字段跟随当前项目 {projectPacingResolved.minSeconds}–{projectPacingResolved.maxSeconds} 秒 / 目标 {projectPacingResolved.targetSeconds} 秒；留空或非法值回退到当前项目/默认，不会当作手动请求；窄范围（含最短=最长）合法。
            </small>
            {Object.keys(pacingDrafts).length > 0 && <button className="ghost" onClick={() => setPacingDrafts({})}>恢复项目设置</button>}
          </div>
          <label className="pipeline-force-resplit">
            <input type="checkbox" checked={forceResplit} onChange={(event) => setForceResplit(event.target.checked)} />
            <span>忽略现有分镜并重新拆分</span>
            <small>适合导入或旧版拆镜错误的情况；已有媒体会归档保留，但不再作为本集成果。</small>
          </label>
        </div>
      )}

      <div className="pipeline-actions">
        {!pipeline && <button className="primary" disabled={busy !== ""} onClick={() => void start()}>{busy ? "扫描中…" : "扫描现有成果并续跑"}</button>}
        {running && <button className="ghost" disabled={busy !== ""} onClick={() => void pause()}>{busy ? "暂停中…" : "暂停流水线"}</button>}
        {pipeline?.status === "waiting-upload" && pipeline.outputs.assemblyId && <a className="btn" href={`#/assembly/${pipeline.outputs.assemblyId}`}>下载正片 / 上传超分结果</a>}
        {pipeline && (pipeline.status === "running" || pipeline.status === "paused" || pipeline.status === "attention" || pipeline.status === "waiting-upload") && (
          <button className="ghost" disabled={busy !== ""} onClick={() => void cancel()}>{busy === "cancel" ? "取消中…" : "取消自动化"}</button>
        )}
        {pipeline && (pipeline.status === "paused" || pipeline.status === "attention" || pipeline.status === "cancelled") && (
          <button className="primary" disabled={busy !== ""} onClick={() => void resume()}>{busy === "resume" ? "扫描中…" : pipeline.stage === "keyframe-review" ? "关键帧已确认，继续后半程" : "安全扫描并从检查点继续"}</button>
        )}
        {pipeline?.status === "completed" && !pipeline.finalComplete && (
          <button className="primary" disabled={busy !== ""} onClick={() => void resume()}>{busy ? "扫描中…" : legacyVideosReady ? "扫描并继续安全总装" : "扫描缺口并继续"}</button>
        )}
        {!running && usesJimeng && (
          <button className="ghost" disabled={busy !== ""} onClick={() => void regenerateEpisodeVideos()}
            title="整集重生成只要求每镜已有优选关键帧总图（不要求关键帧人工特批或提示词审核）；没有关键帧时会指出具体分镜">
            {busy === "regenerate-videos" ? "正在重置视频检查点…" : `用 ${chosenJimengModel} 重生成整集视频`}
          </button>
        )}
        {pipeline && !running && (
          <>
            <button className="ghost" disabled={busy !== ""} onClick={() => void resetAutomation("current-shots")}>
              {busy === "reset-current" ? "正在归档并重置…" : "以当前分镜重新开始"}
            </button>
            <button className="ghost danger" disabled={busy !== ""} onClick={() => void resetAutomation("from-script")}>
              {busy === "reset-script" ? "正在归档并重置…" : "从剧本彻底重跑"}
            </button>
          </>
        )}
        {assemblyReady && (
          <>
            <button className="primary" disabled={busy !== "" || running} onClick={() => void startAssembly()}>{busy === "assembly" ? "正在启动总装…" : reassembly ? "按最新内容重新自动总装" : "启动独立总装自动化"}</button>
            {running && <span className="hint">当前自动化仍在运行，完成或暂停后可按最新内容重新总装。</span>}
          </>
        )}
        <span className="hint">{automationMode === "deepseek" ? "DeepSeek 模式：文本/API 通道，不具备图片视觉审核的环节会留到质量闸门人工确认，不会回退到 Codex。" : ""}总装默认包含：最新优选视频同步 · 下集预告（前情回顾默认关闭） · BGM 自动压低 · 首次人物标记 · 母版与字幕成片</span>
      </div>
      {pipeline && !running && (
        <div className="pipeline-resume-audit">
          <strong>三种恢复方式</strong>
          <span><b>安全续跑：</b>使用上方当前选择的通道和模型，重新扫描真实成果，只回到最早缺口。</span>
          <span>已接管或已提交的任务继续回收原结果，不因切换配置重新付费；尚未接管的旧视频任务按新配置重新排队。</span>
          <span><b>当前分镜重启：</b>保留分镜正文，归档并重做资产挂载之后的全部流程。</span>
          <span><b>剧本彻底重跑：</b>当前分镜也归档，从正式拆镜开始建立全新制作链。</span>
          {pipeline.resetHistory.count > 0 && <span>已归档 <b>{pipeline.resetHistory.count}</b> 次历史运行，可追溯但不会参与当前流程。</span>}
        </div>
      )}
      <ErrorLine text={error || pipelineResult.error} />
    </section>
  );
}

export const cognitionTaskLabel: Record<string, string> = {
  introduce: "首次建立",
  reinforce: "强化识别",
  differentiate: "同场区分",
  relationship: "关系建立",
  payoff: "特征兑现",
};

export const familiarityLabel: Record<string, string> = {
  unseen: "未见",
  seen: "见过",
  recognized: "已识别",
  familiar: "熟悉",
  established: "已建立",
};

export function CharacterCognitionPanel({ episodeId, onChanged }: { episodeId: string; onChanged: () => void }) {
  const result = useAsync(() => api.episodeCognition(episodeId), [episodeId]);
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const plan = result.data?.plan;

  const rebuild = async (enabled: boolean) => {
    setBusy(enabled ? "build" : "disable");
    setLocalError("");
    try {
      await api.buildEpisodeCognition(episodeId, enabled);
      await result.reload();
      onChanged();
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="card cognition-card">
      <div className="between">
        <div>
          <div className="row" style={{ gap: 8 }}>
            <h2 style={{ margin: 0 }}>人物认知计划</h2>
            <span className={`tag ${plan?.enabled ? "ok" : ""}`}>{plan?.enabled ? "已启用" : "未启用"}</span>
            {plan && <span className={`tag ${plan.qc.status === "pass" ? "ok" : plan.qc.status === "warning" ? "warn" : "err"}`}>
              认知 QC {plan.qc.status === "pass" ? "通过" : plan.qc.status === "warning" ? "有提醒" : "有缺口"}
            </span>}
          </div>
          <p className="hint" style={{ margin: "6px 0 0" }}>
            拆镜前规划“观众这一镜要记住谁、记住什么、靠什么记住”。生成计划或重新分析时同步最新人物资产；浏览不修改档案。顾问模式不阻断现有生产。
          </p>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button className="ghost" disabled={busy !== ""} onClick={() => void rebuild(true)}>
            {busy === "build" ? "分析中…" : plan ? "重新分析" : "生成计划"}
          </button>
          {plan?.enabled && <button className="ghost" disabled={busy !== ""} onClick={() => void rebuild(false)}>停用</button>}
          {plan && <button className="ghost" onClick={() => setExpanded((value) => !value)}>{expanded ? "收起" : "展开"}</button>}
        </div>
      </div>

      {result.loading && <p className="hint">正在读取人物档案与熟悉度台账…</p>}
      <ErrorLine text={localError || result.error} />

      {plan && (
        <>
          <div className="cognition-summary">
            <span><b>{plan.qc.summary.characters}</b> 位本集人物</span>
            <span><b>{plan.qc.summary.plannedShots}</b> 镜有认知任务</span>
            <span><b>{plan.qc.summary.introductionTasks}</b> 次首次建立</span>
            <span><b>{plan.qc.summary.reinforcementTasks}</b> 次强化</span>
          </div>
          <div className="cognition-ledger">
            {(result.data?.familiarity ?? []).filter((item) => item.characterName !== "众人").map((item) => (
              <span className="cognition-person" key={item.characterName}>
                <b>{item.characterName}</b>
                <small>{familiarityLabel[item.levelBefore] ?? item.levelBefore} → {familiarityLabel[item.levelAfter] ?? item.levelAfter}</small>
                <i style={{ width: `${Math.max(4, item.familiarityAfter / 4 * 100)}%` }} />
              </span>
            ))}
          </div>
          {expanded && (
            <div className="cognition-details">
              <div className="cognition-profiles">
                <h3>人物认知档案</h3>
                {(result.data?.profiles ?? [])
                  .filter((profile) => plan.characters.some((character) => character.characterName === profile.characterName))
                  .map((profile) => (
                    <div key={profile.characterName}>
                      <span className="tag">{profile.roleTier === "main" ? "主要人物" : profile.roleTier === "supporting" ? "剧情配角" : profile.roleTier === "one-off" ? "一次性人物" : "群像"}</span>
                      <b>{profile.characterName}</b>
                      <p>{profile.identityHook}</p>
                      <small>{profile.behaviorHook}</small>
                    </div>
                  ))}
              </div>
              {plan.qc.issues.length > 0 && (
                <div className="cognition-qc-list">
                  {plan.qc.issues.map((issue, index) => (
                    <p key={`${issue.code}-${index}`} className={`hint ${issue.level === "error" ? "error-text" : ""}`}>
                      {issue.level === "error" ? "●" : "▲"} {issue.message}
                    </p>
                  ))}
                </div>
              )}
              {plan.shots.filter((shot) => shot.tasks.length > 0).map((shot) => (
                <div className="cognition-shot" key={shot.shotId}>
                  <div className="between">
                    <strong><span className="code">{shot.shotCode}</span>{shot.shotTitle}</strong>
                    <span className="hint">焦点：{shot.focusCharacters.join("、")}</span>
                  </div>
                  {shot.tasks.map((task) => (
                    <p key={`${task.characterName}-${task.type}`}>
                      <span className="tag accent">{cognitionTaskLabel[task.type] ?? task.type}</span>
                      <b>{task.characterName}</b>　{task.audienceTakeaway}
                      <small>识别手段：{task.recognitionCue}</small>
                    </p>
                  ))}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function EpisodeView({ episodeId, reviewJobId }: { episodeId: string; reviewJobId?: string }) {
  const contentFence = useMemo(() => createDraftReadFence<"synopsis" | "script" | "title">(), [episodeId]);
  useEffect(() => { contentFence.open(); return () => contentFence.close(); }, [contentFence]);
  const { data, error, reload, reloadFresh } = useAsync(() => api.episode(episodeId), [episodeId]);
  const reviewTask = useAsync(
    () => reviewJobId ? api.job(reviewJobId) : Promise.resolve({ job: null as Job | null }),
    [reviewJobId],
  );
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [showResplit, setShowResplit] = useState(false);
  const [showScript, setShowScript] = useState(true);
  const [compare, setCompare] = useState(false);
  const [openShots, setOpenShots] = useState<Record<string, boolean>>({});
  const [editingContent, setEditingContent] = useState(false);
  const [synopsisDraft, setSynopsisDraft] = useState("");
  const [scriptDraft, setScriptDraft] = useState("");
  const [savingContent, setSavingContent] = useState(false);
  const [contentNote, setContentNote] = useState("");
  const [createNote, setCreateNote] = useState("");
  const contentVersion = useRef("");
  const [workspaceTab, setWorkspaceTab] = useState<EpisodeWorkspaceTab>("content");
  const [panelNonce, setPanelNonce] = useState(0);
  const [focusRequest, setFocusRequest] = useState<{ seq: number; focus: EpisodeWorkspaceFocus } | null>(null);
  const focusSeq = useRef(0);
  const panelHostRef = useRef<HTMLDivElement | null>(null);
  const shotsAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setWorkspaceTab("content");
    setPanelNonce(0);
    setFocusRequest(null);
    setShowResplit(false);
    setShowScript(true);
    setCompare(false);
    setOpenShots({});
    setEditingContent(false);
    setSynopsisDraft("");
    setScriptDraft("");
    setTitle("");
    setSavingContent(false);
    setContentNote("");
    setCreateNote("");
    setLocalError("");
  }, [episodeId]);

  const create = async () => {
    if (!title.trim() || busy) return;
    const submitted = contentFence.captureWrite(["title"]);
    setBusy(true);
    setLocalError(""); setCreateNote("");
    try {
      await api.createShot(episodeId, title.trim());
      if (!contentFence.isActiveWrite(submitted)) return;
      if (contentFence.isCurrentWrite(submitted)) setTitle("");
      else setCreateNote("已创建提交时的分镜；等待期间的新标题已保留，尚未创建。");
      reload();
    } catch (e) {
      if (contentFence.isActiveWrite(submitted)) setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      if (contentFence.isActiveWrite(submitted)) setBusy(false);
    }
  };

  const toggle = (id: string) => {
    if (!openShots[id]) void reload(); // Explicit reopen reads the latest saved snapshot.
    setOpenShots((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const episode = data?.episode;
  const episodeReviewKind = reviewTask.data?.job?.reviewKind ?? null;
  const resplitReviewJobId = episodeReviewKind === "episode-resplit" ? reviewJobId : undefined;
  const mountReviewJobId = episodeReviewKind === "asset-mount" ? reviewJobId : undefined;

  useEffect(() => {
    if (resplitReviewJobId) setShowResplit(true);
  }, [resplitReviewJobId]);

  useEffect(() => {
    if (resplitReviewJobId || mountReviewJobId) setWorkspaceTab("content");
  }, [resplitReviewJobId, mountReviewJobId]);

  useEffect(() => {
    if (!episode) return;
    const version = `${episode.id}:${episode.updatedAt}`;
    if (contentVersion.current === version) return;
    contentVersion.current = version;
    if (contentFence.pristine("synopsis")) setSynopsisDraft(episode.synopsis);
    if (contentFence.pristine("script")) setScriptDraft(episode.sourceScript);
  }, [episode, contentFence]);

  const saveContent = async () => {
    const submitted = contentFence.captureWrite(["synopsis", "script"]);
    setSavingContent(true);
    setLocalError(""); setContentNote("");
    try {
      await api.updateEpisode(episodeId, { synopsis: synopsisDraft, sourceScript: scriptDraft });
      if (!contentFence.isActiveWrite(submitted)) return;
      await reload();
      if (!contentFence.isActiveWrite(submitted)) return;
      const current = contentFence.isCurrentWrite(submitted);
      if (current) setEditingContent(false);
      setContentNote(current ? "已保存。后续 AI 重新拆分镜、资产挂载等解析都会使用本次保存的最新内容。"
        : "已保存提交时的本集内容；保存期间的新修改已保留，尚未保存。");
    } catch (e) {
      if (contentFence.isActiveWrite(submitted)) setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      if (contentFence.isActiveWrite(submitted)) setSavingContent(false);
    }
  };

  const shots = data?.shots ?? [];
  const totalShotSec = Math.round(shots.reduce((sum, s) => sum + s.durationMs, 0) / 1000);
  const declaredSec = Math.round((episode?.durationMs ?? 0) / 1000);
  const workspaceTabs: Array<{ id: EpisodeWorkspaceTab; label: string; hint: string }> = [
    { id: "content", label: "本集内容与分镜", hint: "原剧本、本集分镜、拆镜与资产挂载入口；默认保持可见。" },
    { id: "pipeline", label: "制作流水线与验收", hint: "剧集自动化流水线、时长配置与关键帧分段暂停点。" },
    { id: "cognition", label: "人物认知", hint: "人物认知计划与观众熟悉度台账。" },
    { id: "causality", label: "剧情因果", hint: "场次、剧情因果节点、原剧本证据与局部修订。" },
    { id: "previs", label: "导演画布与动态分镜", hint: "整集 Animatic 动态分镜与导演画布；切走页签时会卸载并暂停播放。" },
    { id: "blind", label: "观众盲审", hint: "独立观众盲审：先复述，再对照原剧本。" },
  ];

  const openWorkspace = (tab: EpisodeWorkspaceTab, focus?: EpisodeWorkspaceFocus) => {
    if (tab === "content" && workspaceTab !== "content") {
      invalidateEpisodeContentReads(episodeId);
      void reloadFresh();
    }
    setWorkspaceTab(tab);
    if (focus) {
      focusSeq.current += 1;
      setFocusRequest({ seq: focusSeq.current, focus });
    }
  };

  const refreshActivePanel = () => {
    invalidateEpisodeContentReads(episodeId);
    if (workspaceTab === "content") void reloadFresh();
    else setPanelNonce((value) => value + 1);
  };

  useEffect(() => {
    if (!focusRequest) return;
    let cancelled = false;
    let attempts = 0;
    let timer: number | undefined;
    const locate = () => {
      if (cancelled) return;
      if (!data) {
        if (attempts++ < 30) timer = window.setTimeout(locate, 100);
        return;
      }
      if (focusRequest.focus === "shots") {
        const target = shotsAnchorRef.current;
        if (!target) {
          if (attempts++ < 40) timer = window.setTimeout(locate, 100);
          return;
        }
        target.scrollIntoView({ block: "start", behavior: "smooth" });
        setFocusRequest(null);
        return;
      }
      const host = panelHostRef.current;
      if (!host) {
        if (attempts++ < 40) timer = window.setTimeout(locate, 100);
        return;
      }
      const headings = Array.from(host.querySelectorAll("h3"));
      const match = headings.find((node) => focusRequest.focus === "animatic"
        ? /Animatic|动态分镜/i.test(node.textContent ?? "")
        : /导演画布/.test(node.textContent ?? ""));
      if (!match) {
        if (attempts++ < 40) {
          timer = window.setTimeout(locate, 100);
          return;
        }
        host.scrollIntoView({ block: "start", behavior: "smooth" });
        setFocusRequest(null);
        return;
      }
      match.scrollIntoView({ block: "start", behavior: "smooth" });
      setFocusRequest(null);
    };
    const frame = requestAnimationFrame(locate);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [focusRequest, data, workspaceTab, panelNonce]);

  const scriptCard = (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>本集内容</h2>
        <span className="row" style={{ gap: 6 }}>
          {editingContent ? (
            <>
              <button className="primary" disabled={savingContent} onClick={() => void saveContent()}>
                {savingContent ? "保存中…" : "保存"}
              </button>
              <button className="ghost" disabled={savingContent} onClick={() => {
                contentFence.reset("synopsis"); contentFence.reset("script");
                setSynopsisDraft(episode?.synopsis ?? "");
                setScriptDraft(episode?.sourceScript ?? "");
                setEditingContent(false);
                setLocalError(""); setContentNote("");
              }}>取消</button>
            </>
          ) : (
            <>
              <button className="ghost" onClick={() => {
                setEditingContent(true);
                setShowScript(true);
                setContentNote("");
              }}>编辑</button>
              <button className="ghost" onClick={() => setShowScript((v) => !v)}>
                {showScript ? "收起" : "展开"}
              </button>
            </>
          )}
        </span>
      </div>

      {editingContent ? (
        <div style={{ marginTop: 12 }}>
          <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 5 }}>剧情梗概</div>
          <textarea aria-label="剧情梗概" value={synopsisDraft} onChange={(e) => { contentFence.changed("synopsis"); setContentNote(""); setSynopsisDraft(e.target.value); }}
            rows={4} placeholder="可修改本集梗概" />
          <div className="mono" style={{ fontSize: 12, color: "var(--muted)", margin: "14px 0 5px" }}>
            本集最新内容（后续 AI 解析使用）
          </div>
          <textarea aria-label="本集最新内容" value={scriptDraft} onChange={(e) => { contentFence.changed("script"); setContentNote(""); setScriptDraft(e.target.value); }}
            rows={22} style={{ minHeight: 420, fontFamily: "inherit" }}
            placeholder="修改本集剧本内容；导入时的分段标题也会保留在这里" />
        </div>
      ) : (
        <>
          {episode?.synopsis && (
            <div style={{ marginTop: 10 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 3 }}>剧情梗概</div>
              <p style={{ margin: 0, lineHeight: 1.8 }}>{episode.synopsis}</p>
            </div>
          )}
          {showScript && (
            <div style={{ marginTop: 14 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 6 }}>
                本集内容（后续 AI 解析使用）
              </div>
              <ScriptBody text={episode?.sourceScript ?? ""} />
            </div>
          )}
        </>
      )}
      {contentNote && <p className="hint" style={{ color: "#3ecf8e", marginTop: 10 }}>{contentNote}</p>}
      <ErrorLine text={localError} />
    </div>
  );

  const shotsCard = (
    <>
      <div className="card">
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>新建分镜</h2>
          <span style={{ display: "flex", gap: 6 }}>
            <button className="ghost" onClick={() => setCompare((v) => !v)}>
              {compare ? "取消并排对照" : "并排对照剧本"}
            </button>
            <button className="ghost" onClick={() => setShowResplit((v) => !v)}>
              {showResplit ? "收起重拆" : "AI 重新拆分镜"}
            </button>
          </span>
        </div>
        <div className="row">
          <input aria-label="新建分镜标题" value={title} placeholder="一句话描述这一镜"
            onChange={(e) => { contentFence.changed("title"); setCreateNote(""); setTitle(e.target.value); }}
            onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
          <button className="primary" onClick={() => void create()} disabled={busy || !title.trim()}>创建</button>
        </div>
        <ErrorLine text={localError} />
        {createNote && <p className="hint">{createNote}</p>}
      </div>

      {data && <MountAssetsPanel key={`${episodeId}:mount`} episodeId={episodeId} onApplied={reload} initialReviewJobId={mountReviewJobId} />}

      {showResplit && data && (
        <ResplitPanel
          key={`${episodeId}:resplit`}
          episodeId={episodeId}
          episodeLabel={`${data.episode.code}《${data.episode.title}》`}
          targetSec={declaredSec}
          onApplied={reload}
          initialReviewJobId={resplitReviewJobId}
        />
      )}

      <div ref={shotsAnchorRef} className="between" style={{ marginBottom: 10 }}>
        <h2 style={{ margin: 0 }}>分镜（{shots.length}）</h2>
        <span className="hint">
          合计 {totalShotSec} 秒
          {declaredSec > 0 && ` · 原标注 ${declaredSec} 秒`}
          {declaredSec > 0 && Math.abs(totalShotSec - declaredSec) / declaredSec > 0.25 && (
            <span className="tag warn" style={{ marginLeft: 8 }}>与标注差 {Math.round(Math.abs(totalShotSec - declaredSec) / declaredSec * 100)}%</span>
          )}
        </span>
      </div>

      {shots.length === 0 && <div className="empty">还没有分镜，可以手动新建、导入或让 AI 重新拆。</div>}

      <div className="list">
        {shots.map((s, i) => (
          <div className="item" key={s.id} style={{ flexDirection: "column", alignItems: "stretch", cursor: "default" }}>
            <div className="between">
              <a href={`#/shot/${s.id}`} style={{ flex: 1 }}>
                <span className="code">{s.code}</span>
                {s.title}
                <span className="hint" style={{ marginLeft: 8 }}>第 {i + 1} 镜</span>
              </a>
              <span className="row" style={{ gap: 8 }}>
                {s.focusCharacters.length > 0 && (
                  <span className="tag" title={s.cognitionTasks.map((task) => `${task.characterName}：${cognitionTaskLabel[task.type] ?? task.type}`).join("；")}>
                    认知 · {s.focusCharacters.join("/")}
                  </span>
                )}
                <span className="tag accent">{Math.round(s.durationMs / 1000)} 秒</span>
                <button className="ghost" style={{ padding: "2px 9px", fontSize: 12 }}
                  onClick={() => toggle(s.id)}>
                  {openShots[s.id] ? "收起详情" : "展开详情"}
                </button>
              </span>
            </div>
            {openShots[s.id] && <ShotDetail shot={s} onSaved={reload} />}
          </div>
        ))}
      </div>
    </>
  );

  return (
    <>
      <Crumbs items={[
        { label: "漫剧", href: "#/dramas" },
        { label: "剧集", href: episode ? `#/drama/${episode.dramaId}` : undefined },
        { label: episode?.title ?? "…" },
      ]} />
      <h1>{episode ? `${episode.code}　${episode.title}` : "载入中"}</h1>
      <p className="sub">
        第 {episode?.ord ?? "?"} 集
        {episode?.seasonLabel && ` · ${episode.seasonLabel}`}
        {declaredSec > 0 && ` · 原标注 ${declaredSec} 秒`}
      </p>
      <ErrorLine text={error} />
      <nav aria-label="单集工作台页签" style={{
        display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center",
        margin: "12px 0 8px", padding: 10, border: "1px solid var(--line)",
        borderRadius: 12, background: "var(--panel)",
      }}>
        {workspaceTabs.map((tab) => (
          <button key={tab.id} type="button"
            aria-pressed={workspaceTab === tab.id}
            className={workspaceTab === tab.id ? "primary" : "ghost"}
            title={tab.hint}
            onClick={() => openWorkspace(tab.id)}>
            {tab.label}
          </button>
        ))}
        <button type="button" className="ghost" style={{ marginLeft: "auto" }} onClick={refreshActivePanel}>
          刷新当前面板
        </button>
      </nav>
      <p className="hint" style={{ margin: "0 0 14px" }}>
        {workspaceTabs.find((tab) => tab.id === workspaceTab)?.hint}
      </p>

      <div ref={panelHostRef}>
        <div style={{ display: workspaceTab === "content" ? undefined : "none" }}>
          {compare ? (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, alignItems: "start" }}>
              <div style={{ position: "sticky", top: 0, maxHeight: "calc(100vh - 40px)", overflowY: "auto" }}>
                {scriptCard}
              </div>
              <div>{shotsCard}</div>
            </div>
          ) : (
            <>
              {scriptCard}
              {shotsCard}
            </>
          )}
        </div>
        {workspaceTab === "pipeline" && data && (
          <EpisodePipelinePanel key={`${episodeId}:pipeline:${panelNonce}`}
            episodeId={episodeId} shots={data.shots} hasExistingAssembly={Boolean(data.episode.assemblyComplete)}
            onChanged={reload} onContentChanged={reloadFresh} onOpenWorkspace={openWorkspace} />
        )}
        {workspaceTab === "cognition" && data && (
          <CharacterCognitionPanel key={`${episodeId}:cognition:${panelNonce}`} episodeId={episodeId} onChanged={reload} />
        )}
        {workspaceTab === "causality" && data && (
          <StoryCausalityPanel key={`${episodeId}:causality:${panelNonce}`} episodeId={episodeId} onChanged={reload} />
        )}
        {workspaceTab === "previs" && data && (
          <DirectorPrevisPanel key={`${episodeId}:previs:${panelNonce}`} episodeId={episodeId} />
        )}
        {workspaceTab === "blind" && data && (
          <BlindAudiencePanel key={`${episodeId}:blind:${panelNonce}`} episodeId={episodeId} />
        )}
      </div>
    </>
  );
}

export const MOUNT_KIND_LABEL: Record<string, string> = { character: "人物", location: "场景", prop: "道具" };

export const entityKey = (shotId: string, e: MountedEntity) => `${shotId}|${e.kind}|${e.name}|${e.itemType ?? ""}`;

export function MountAssetsPanel({ episodeId, onApplied, initialReviewJobId }: {
  episodeId: string;
  onApplied: () => void;
  initialReviewJobId?: string;
}) {
  const draftFence = useMemo(() => createDraftReadFence<"plan" | "selection">(), [episodeId]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const analysisTokens = useRef<ReturnType<typeof draftFence.captureWrite> | null>(null);
  const [plan, setPlan] = useState<EpisodeMountPlan | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [profileId, setProfileId] = useEnginePreference("kernel.engine.asset-mount.text", "text-codex-local");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [codexJobId, setCodexJobId] = useState<string | null>(null);
  const resultReadOnly = useRef(false);
  const [pendingTaskResult, setPendingTaskResult] = useState<string | null>(null);
  const restoredJob = useRef<string | null>(null);
  const project = useContext(ProjectScopeContext);
  const automationMode = resolveAutomationMode(project.enginePreferences);
  const profiles = useAsync(() => api.profilesByCapability("text"), []);
  const allowedProfiles = profilesForMode(profiles.data?.profiles ?? [], automationMode, "text");
  const effectiveProfileId = allowedProfiles.some(profile => profile.id === profileId) ? profileId
    : AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.asset-mount.text"];
  const usesCodex = automationMode !== "deepseek";

  // 审核链接必须从项目任务记录重建方案，不能依赖用户发起任务时所在页面的组件内存。
  useEffect(() => {
    if (!initialReviewJobId || restoredJob.current === initialReviewJobId) return;
    restoredJob.current = initialReviewJobId;
    resultReadOnly.current = true;
    draftFence.changed("plan"); draftFence.changed("selection");
    analysisTokens.current = draftFence.captureWrite(["plan"]);
    setPlan(null);
    setExcluded(new Set());
    setError("");
    setBusy("codex");
    setCodexJobId(initialReviewJobId);
    setNote("正在从后台任务记录恢复资产分析结果…");
  }, [initialReviewJobId, draftFence]);

  const analyze = async () => {
    if (busy) return;
    resultReadOnly.current = false; setPendingTaskResult(null);
    draftFence.changed("plan");
    const submitted = draftFence.captureWrite(["plan"]);
    analysisTokens.current = submitted;
    // Re-analysis refreshes the source signature but keeps deliberate exclusions.
    setBusy("analyze"); setError(""); setNote(""); setPlan(null);
    setCodexJobId(null);
    try {
      if (usesCodex) {
        const queued = await api.queueCodexMount(episodeId, { profileId: effectiveProfileId });
        if (!draftFence.isActiveWrite(submitted)) return;
        setCodexJobId(queued.job.id);
        setBusy("codex");
        setNote("已交给本机智能体分析本集实体与资产库匹配关系。任务在后台执行，不会自动改动资产库。");
        return;
      }
      const res = await api.mountPreview(episodeId, { profileId: effectiveProfileId });
      if (draftFence.isCurrentWrite(submitted)) setPlan(res.plan);
    } catch (e) { if (draftFence.isActiveWrite(submitted)) { setError(e instanceof Error ? e.message : String(e)); setBusy(""); } }
    finally { if (!usesCodex && draftFence.isActiveWrite(submitted)) setBusy(""); }
  };

  useEffect(() => {
    if (!codexJobId) return;
    const submitted = analysisTokens.current;
    if (!submitted) return;
    let active = true;
    const readOnly = resultReadOnly.current;
    const poll = async () => {
      try {
        const task = await api.codexMountTask(episodeId, codexJobId, readOnly);
        if (!active || !draftFence.isCurrentWrite(submitted)) return;
        if (task.status === "pending") {
          setBusy(""); setPendingTaskResult(task.job.id);
          setNote("已找到原资产分析任务，尚无当前版本的已处理结果。查看不会自动修复或挂载资产；可继续处理原结果。");
          return;
        }
        setPendingTaskResult(null);
        if (task.status === "queued" || task.status === "running") {
          setNote(task.status === "queued"
            ? "本机智能体资产分析任务已入队，等待本机执行。"
            : "本机智能体正在读取本集分镜、核对资产库，并生成待确认的挂载方案。");
          return;
        }
        if (task.status === "retrying") {
          setCodexJobId(task.job.id);
          setNote(task.note ?? "本机智能体正在修正资产分析结果。");
          return;
        }
        setBusy("");
        setCodexJobId(null);
        if (task.status === "cancelled") {
          setError(""); setNote("原任务已取消，不会自动恢复或重新提交。");
          return;
        }
        if (task.status === "succeeded" && task.plan) {
          setPlan(task.plan);
          setNote("本机智能体资产分析已完成并通过校验。请逐项复核后，再确认挂载。");
          return;
        }
        setError(task.error?.message ?? "本机智能体资产分析任务没有返回可用方案");
      } catch (e) {
        if (!active || !draftFence.isCurrentWrite(submitted)) return;
        setBusy("");
        setCodexJobId(null);
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    const stop = startPolling(poll, 2000);
    return () => {
      active = false;
      stop();
    };
  }, [codexJobId, episodeId, draftFence, pendingTaskResult]);

  const toggle = (key: string) => {
    draftFence.changed("selection"); setNote("");
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const apply = async () => {
    if (!plan || busy) return;
    const submitted = draftFence.captureWrite(["plan", "selection"]);
    setBusy("apply"); setError(""); setNote("");
    try {
      // 把被取消勾选的实体剔除后再执行
      const filtered: EpisodeMountPlan = {
        ...plan,
        shots: plan.shots.map((s) => ({
          ...s,
          entities: s.entities.filter((e) => !excluded.has(entityKey(s.shotId, e))),
        })),
      };
      // 只保留仍被引用的新实体
      const keptNames = new Set(
        filtered.shots.flatMap((s) => s.entities.filter((e) => e.needsCreate).map((e) => `${e.kind}:${e.name}:${e.itemType ?? ""}`)),
      );
      filtered.newEntities = plan.newEntities.filter((e) => keptNames.has(`${e.kind}:${e.name}:${e.itemType}`));
      const res = await api.mountApply(episodeId, filtered);
      if (!draftFence.isActiveWrite(submitted)) return;
      const skipped = res.result.skipped ?? [];
      setNote(
        `挂载完成：新建资产 ${res.result.createdItems} 条，新增引用 ${res.result.addedRefs} 条` +
          (skipped.length ? `；跳过 ${skipped.length} 条（${skipped.slice(0, 3).map((s) => s.name).join("、")}）` : ""),
      );
      if (draftFence.isCurrentWrite(submitted)) { setPlan(null); setExcluded(new Set()); }
      else setNote("已按提交时的勾选完成挂载；等待期间的新勾选已保留，尚未应用。重新分析会保留你的排除项。");
      onApplied();
    } catch (e) { if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isActiveWrite(submitted)) setBusy(""); }
  };

  const selectedCount = plan
    ? plan.shots.reduce((n, s) => n + s.entities.filter((e) => !excluded.has(entityKey(s.shotId, e))).length, 0)
    : 0;

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>AI 分析并挂载资产</h2>
        <button className="primary" disabled={busy !== ""} onClick={() => void analyze()}>
          {busy === "codex" ? "本机智能体分析中…" : busy === "analyze" ? "分析中…" : "分析本集"}
        </button>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        从分镜内容判断每一镜需要哪些<strong>人物 / 场景 / 道具</strong>，对照资产库挂载：
        已有的直接引用（<strong>可占位，图还没生成也行</strong>）；
        库里没有的在库中<strong>增设条目并补提示词，但不触发生图</strong>。
      </p>
      <div style={{ marginTop: 10, maxWidth: 360 }}>
        <div className="hint" style={{ marginBottom: 3 }}>分析引擎</div>
        <select aria-label="资产挂载分析引擎" value={effectiveProfileId} disabled={busy !== ""} onChange={(e) => setProfileId(e.target.value)}>
          <option value="">自动选择资产挂载引擎</option>
          {allowedProfiles.map((p) => (
            <option key={p.id} value={p.id} disabled={p.health ? !p.health.ok : false}>
              {engineProfileLabel(p, "asset-mount")}{p.health && !p.health.ok ? "（未配置）" : ""}
            </option>
          ))}
        </select>
      </div>
      {usesCodex && (
        <p className="hint" style={{ margin: "8px 0 0", color: "var(--accent-bright)" }}>
          本机智能体只会输出结构化的资产分析方案；新建资产和建立引用仍须由你确认。
        </p>
      )}

      {pendingTaskResult && <button disabled={busy !== ""} onClick={() => {
        resultReadOnly.current = false;
        analysisTokens.current = draftFence.captureWrite(["plan"]);
        setCodexJobId(pendingTaskResult); setPendingTaskResult(null); setBusy("codex");
      }}>继续处理原任务结果</button>}

      <ErrorLine text={error} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}

      {plan && (
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
            <span><strong>{plan.summary.shots}</strong> 镜</span>
            <span>识别实体 <strong>{plan.summary.totalEntities}</strong> 个</span>
            <span>命中已有 <strong>{plan.summary.matched}</strong></span>
            <span>需新建 <strong>{plan.summary.toCreate}</strong></span>
            <span>将新增引用 <strong>{selectedCount}</strong> 条</span>
            <span className="hint">模型：{plan.profileLabel ?? "自动"}</span>
          </div>
          {plan.warnings.map((w2, i) => (
            <p className="hint" key={i} style={{ color: "#e5b567", marginTop: 6 }}>⚠ {w2}</p>
          ))}

          <div style={{ maxHeight: 420, overflowY: "auto", marginTop: 10, borderTop: "1px solid var(--line)" }}>
            {plan.shots.map((s) => (
              <div key={s.shotId} style={{ padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
                <div className="hint"><strong>{s.code}</strong> {s.title}</div>
                {s.entities.length === 0 && <div className="hint" style={{ marginTop: 4 }}>未识别到实体</div>}
                {s.entities.map((e) => {
                  const key = entityKey(s.shotId, e);
                  const on = !excluded.has(key);
                  return (
                    <label key={key} className="row" style={{ gap: 8, marginTop: 5, cursor: "pointer", opacity: on ? 1 : 0.45 }}>
                      <input type="checkbox" checked={on} style={{ width: "auto" }} onChange={() => toggle(key)} />
                      <span className="tag">{MOUNT_KIND_LABEL[e.kind] ?? e.kind}</span>
                      {e.category && <span className="tag category">{categoryLabel(e.category)}</span>}
                      <span>{e.name}</span>
                      {e.itemType && <span className="hint">{ITEM_TYPE_LABEL[e.itemType] ?? e.itemType}</span>}
                      {e.needsCreate
                        ? <span className="tag accent">新建条目</span>
                        : <span className="hint mono">{e.matchedUid} · {STATUS_LABEL[e.matchedStatus ?? ""] ?? e.matchedStatus}</span>}
                    </label>
                  );
                })}
              </div>
            ))}
          </div>

          {plan.newEntities.length > 0 && (
            <details style={{ marginTop: 10 }}>
              <summary className="hint" style={{ cursor: "pointer", color: "#e5b567" }}>
                将新建 {plan.newEntities.length} 个资产条目（只补提示词，不生图），点击查看
              </summary>
              {plan.newEntities.map((e) => (
                <div key={`${e.kind}:${e.name}:${e.itemType}`} style={{ marginTop: 8, paddingLeft: 10, borderLeft: "2px solid var(--line)" }}>
                  <div><span className="tag">{MOUNT_KIND_LABEL[e.kind] ?? e.kind}</span> <strong>{e.name}</strong>
                    <span className="tag category" style={{ marginLeft: 6 }}>{categoryLabel(e.category)}</span>
                    {e.consistency === "cross-shot" && <span className="tag warn" style={{ marginLeft: 6 }}>跨镜头一致性</span>}
                    <span className="hint" style={{ marginLeft: 8 }}>{e.itemType} · {e.aspectRatio}</span></div>
                  {e.reason && <p className="hint" style={{ margin: "4px 0 0", color: "#e5b567" }}>{e.reason}</p>}
                  <p className="hint" style={{ margin: "4px 0 0" }}>{e.prompt}</p>
                </div>
              ))}
            </details>
          )}

          <div className="row" style={{ marginTop: 12 }}>
            <button className="primary" disabled={busy !== "" || selectedCount === 0} onClick={() => void apply()}>
              {busy === "apply" ? "挂载中…" : `确认挂载（${selectedCount} 条）`}
            </button>
            <button className="ghost" disabled={busy !== ""} onClick={() => { draftFence.changed("plan"); draftFence.changed("selection"); setPlan(null); setExcluded(new Set()); }}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}

export const REF_ROLES = [
  { value: "character", label: "人物" },
  { value: "location", label: "场景" },
  { value: "prop", label: "道具" },
  { value: "first_frame", label: "首帧" },
  { value: "last_frame", label: "尾帧" },
  { value: "style", label: "风格" },
  { value: "reference", label: "其他" },
];

export const ASSET_REF_ROLE_BY_KIND: Record<string, string> = {
  character: "character",
  location: "location",
  prop: "prop",
  "visual-system": "style",
};

export const assetRefRole = (kind: string) => ASSET_REF_ROLE_BY_KIND[kind] ?? "reference";

export function AssetRefPanel({ shotId, onChanged }: { shotId: string; onChanged: () => void }) {
  const draftFence = useMemo(() => createDraftReadFence<"picker">(), [shotId]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const project = useContext(ProjectScopeContext);
  const { data, error, reload } = useAsync(() => api.shot(shotId), [shotId]);
  const [picking, setPicking] = useState(false);
  const [kind, setKind] = useState("character");
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [note, setNote] = useState("");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(timer); }, [query]);
  // Follow the live project scope; do not pin the first mounted page's project.
  const dramaId = project.dramaId;
  const scope = JSON.stringify([shotId, picking, dramaId, kind, category, search]);
  const [page, setPage] = useState<{ scope: string; cursor?: string; history: Array<string | undefined> }>({ scope, history: [] });
  const resetPicker = () => {
    draftFence.changed("picker"); setNote("");
    // Returning to a previous filter must not resurrect its old last-page cursor.
    setPage({ scope: "", history: [] });
  };
  const cursor = page.scope === scope ? page.cursor : undefined;
  const requestScope = JSON.stringify([scope, cursor]);
  const library = useAsync(
    async () => ({ requestScope, ...(picking && dramaId ? await api.assetPage(dramaId, { kind, category: category || undefined, q: search, cursor })
      : { items: [] as AssetListItem[], nextCursor: null, filteredTotal: 0 }) }),
    [picking, dramaId, kind, category, search, cursor, requestScope],
  );
  const currentLibrary = library.data?.requestScope === requestScope && query.trim() === search ? library.data : null;

  const refs = data?.assetRefs ?? [];

  const add = async (item: AssetListItem) => {
    if (busy || library.loading || !currentLibrary) return;
    const submitted = draftFence.captureWrite(["picker"]);
    setBusy(item.id); setLocalError(""); setNote("");
    try {
      // 角色必须跟资产种类一致：道具=prop，场景=location，视觉母系统=style。
      await api.addShotAssetRef(shotId, { itemId: item.id, role: assetRefRole(item.kind) });
      if (!draftFence.isActiveWrite(submitted)) return;
      if (draftFence.isCurrentWrite(submitted)) setPicking(false);
      else setNote("已引用提交时的资产；等待期间的新筛选或展开状态已保留。");
      reload();
      onChanged();
    } catch (e) { if (draftFence.isActiveWrite(submitted)) setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isActiveWrite(submitted)) setBusy(""); }
  };

  const remove = async (refId: string) => {
    if (busy) return;
    const submitted = draftFence.captureWrite(["picker"]);
    setBusy(refId); setLocalError("");
    try { await api.removeShotAssetRef(shotId, refId); if (!draftFence.isActiveWrite(submitted)) return; reload(); onChanged(); }
    catch (e) { if (draftFence.isActiveWrite(submitted)) setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isActiveWrite(submitted)) setBusy(""); }
  };

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>资产引用</h2>
        <button className="primary" onClick={() => { resetPicker(); setPicking(!picking); setLocalError(""); }}>
          {picking ? "收起" : "+ 引用资产"}
        </button>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        引用资产库里的<strong>条目</strong>（不是某一张图）。生成时自动取其<strong>已批准正式版</strong>当参考图；
        以后换了正式版，本分镜下次生成自动跟随。手动移除后不会自动补回，需要时可重新引用。<strong>双击资产卡片可打开详情。</strong>
      </p>

      <ErrorLine text={error} />
      <ErrorLine text={localError} />
      {note && <p className="hint">{note}</p>}

      {refs.length === 0 && !picking && (
        <div className="empty" style={{ marginTop: 10 }}>还没有引用资产</div>
      )}

      {refs.length > 0 && (
        <div className="assets" style={{ marginTop: 12 }}>
          {refs.map((r: ShotAssetRef) => (
            <div
              className={`asset asset-ref-card${r.item ? " is-navigable" : ""}`}
              key={r.id}
              title={r.item ? `双击打开资产：${r.item.title}` : undefined}
              style={r.ready ? undefined : { borderColor: "#5c4a24" }}
              onDoubleClick={(event) => {
                if (!r.item || (event.target as HTMLElement).closest("button")) return;
                window.location.hash = `/asset/${r.itemId}`;
              }}
            >
              {r.resolvedAssetId
                ? <img src={mediaUrl(`/api/assets/${r.resolvedAssetId}/thumbnail?size=256`)} alt="" loading="lazy" decoding="async" />
                : <div style={{ height: 120, background: "#1a1614", display: "flex", alignItems: "center",
                    justifyContent: "center", color: "#e5b567", fontSize: 12, padding: 8, textAlign: "center" }}>
                    ⚠ 未就绪
                  </div>}
              <div className="bar" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
                <span className="row" style={{ justifyContent: "space-between" }}>
                  <span className="tag accent">{REF_ROLES.find((x) => x.value === r.role)?.label ?? r.role}</span>
                  <button className="ghost" disabled={busy !== ""} style={{ padding: "2px 8px", fontSize: 12 }}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onClick={() => void remove(r.id)}>移除</button>
                </span>
                 <span style={{ fontSize: 11.5, lineHeight: 1.4 }}>{r.item?.title ?? "（已删除）"}</span>
                 {r.item?.category && <span className="tag category" style={{ alignSelf: "flex-start" }}>{categoryLabel(r.item.category)}</span>}
                 <span className="mono" style={{ fontSize: 11 }}>{r.item?.uid}</span>
                {!r.ready && <span style={{ color: "#e5b567", fontSize: 11 }}>{r.blockedReason}</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      {picking && (
        <div style={{ marginTop: 12, borderTop: "1px solid var(--line)", paddingTop: 12 }}>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <select aria-label="引用资产种类" value={kind} onChange={(e) => { resetPicker(); setKind(e.target.value); setCategory(""); }} style={{ maxWidth: 150 }}>
              {Object.entries(KIND_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
            <select aria-label="引用资产分类" value={category} onChange={(e) => { resetPicker(); setCategory(e.target.value); }} style={{ maxWidth: 170 }}>
              <option value="">全部三级分类</option>
              {categoryOptionsFor(kind).map((value) => <option key={value} value={value}>{ASSET_CATEGORY_META[value].label}</option>)}
            </select>
            <input aria-label="搜索引用资产" value={query} placeholder="搜索名称或编码" onChange={(e) => { resetPicker(); setQuery(e.target.value); }} />
            <span className="hint">
              引用角色按资产种类自动归类：{KIND_LABEL[kind] ?? kind}
            </span>
          </div>
          <p className="hint" style={{ marginTop: 6 }}>只有已批准的资产可以引用；未批准的会显示为灰色不可点。</p>

          <ErrorLine text={library.error} />
          {library.error && <button disabled={library.loading} onClick={() => void library.reload()}>重试资产列表</button>}
          <div className="row">
            <span className="hint">共 {currentLibrary?.filteredTotal ?? "…"} 条，每页最多 60 条</span>
            <button disabled={library.loading || page.scope !== scope || page.history.length === 0} onClick={() => {
              draftFence.changed("picker"); const history = [...page.history]; const previous = history.pop(); setPage({ scope, cursor: previous, history });
            }}>上一页</button>
            <button disabled={library.loading || !currentLibrary?.nextCursor} onClick={() => {
              draftFence.changed("picker"); setPage({ scope, cursor: currentLibrary!.nextCursor!, history: [...(page.scope === scope ? page.history : []), cursor] });
            }}>下一页</button>
          </div>

          <div style={{ maxHeight: 300, overflowY: "auto", marginTop: 8 }}>
            {(currentLibrary?.items ?? []).map((i) => {
              const approved = i.status === "approved";
              return (
                <div className="job" key={i.id}>
                  <span>
                    <span className="mono" style={{ fontSize: 12 }}>{i.uid}</span>
                     <span style={{ marginLeft: 8 }}>{i.title}</span>
                     <span className="hint" style={{ marginLeft: 8 }}>{categoryLabel(i.category)} · {i.entityName}</span>
                  </span>
                  <span className="row" style={{ gap: 8 }}>
                    <span className={`tag ${approved ? "ok" : ""}`}>{STATUS_LABEL[i.status] ?? i.status}</span>
                    <button className="ghost" style={{ padding: "2px 9px", fontSize: 12 }}
                      disabled={!approved || busy !== "" || library.loading} onClick={() => void add(i)}>
                      {busy === i.id ? "引用中…" : approved ? "引用" : "未批准"}
                    </button>
                  </span>
                </div>
              );
            })}
            {!library.loading && !library.error && currentLibrary?.items.length === 0 && <p className="hint">该种类下没有资产</p>}
          </div>
        </div>
      )}
    </div>
  );
}

export const REFERENCE_ROLES = [
  { value: "first_frame", label: "首帧" },
  { value: "last_frame", label: "尾帧" },
  { value: "character", label: "人物" },
  { value: "scene", label: "环境" },
  { value: "prop", label: "设备 / 道具" },
  { value: "style", label: "风格" },
  { value: "reference", label: "其他参考" },
];

export const roleLabel = (value: string) => REFERENCE_ROLES.find((r) => r.value === value)?.label ?? value;

export function ReferencePanel({ shotId, onChanged }: { shotId: string; onChanged: () => void }) {
  const draftFence = useMemo(() => createDraftReadFence<"role">(), [shotId]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const { data, error, reload } = useAsync(() => api.references(shotId), [shotId]);
  const [role, setRole] = useState("first_frame");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [note, setNote] = useState("");

  const upload = async (files: FileList | null) => {
    if (!files || files.length === 0 || busy) return;
    const submitted = draftFence.captureWrite(["role"]);
    const submittedRole = role;
    setBusy(true);
    setLocalError(""); setNote("");
    try {
      for (const file of Array.from(files)) {
        if (!draftFence.isCurrentWrite(submitted)) return;
        const asset = await api.uploadImage(file, shotId);
        if (!draftFence.isActiveWrite(submitted)) return;
        if (!draftFence.isCurrentWrite(submitted)) {
          setNote("图片已上传并保留；参考用途已变化，未按旧用途继续挂载。可从素材库使用该图片。");
          return;
        }
        await api.addReference(shotId, { assetId: asset.id, role: submittedRole });
        if (!draftFence.isActiveWrite(submitted)) return;
        if (!draftFence.isCurrentWrite(submitted)) {
          setNote("已按提交时的用途挂载当前图片；新用途已保留，剩余图片未继续上传。");
          reload(); onChanged(); return;
        }
      }
      if (!draftFence.isActiveWrite(submitted)) return;
      reload();
      onChanged();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      if (draftFence.isActiveWrite(submitted)) setBusy(false);
    }
  };

  const remove = async (refId: string) => {
    if (busy) return;
    const submitted = draftFence.captureWrite(["role"]);
    setBusy(true);
    setLocalError("");
    try {
      await api.removeReference(shotId, refId);
      if (!draftFence.isActiveWrite(submitted)) return;
      reload();
      onChanged();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setLocalError(e instanceof Error ? e.message : String(e));
    } finally { if (draftFence.isActiveWrite(submitted)) setBusy(false); }
  };

  const refs = data?.references ?? [];
  return (
    <div className="card">
      <div className="between">
        <h2 style={{ margin: 0 }}>临时参考图</h2>
        <span className="hint">手动上传，一次性使用</span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        这里上传的图只用于本分镜，不会进入资产库。要长期复用、跟随正式版更新，请用上面的「资产引用」。
      </p>
      <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
        <select aria-label="临时参考图用途" value={role} onChange={(e) => { draftFence.changed("role"); setNote(""); setRole(e.target.value); }} style={{ maxWidth: 160 }}>
          {REFERENCE_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
        <input aria-label="上传临时参考图" type="file" accept="image/*" multiple disabled={busy}
          onChange={(e) => void upload(e.target.files)} style={{ maxWidth: 320 }} />
      </div>
      <ErrorLine text={localError} />
      {note && <p className="hint">{note}</p>}
      <ErrorLine text={error} />
      {refs.length === 0 ? (
        <div className="empty" style={{ marginTop: 10 }}>还没有参考图</div>
      ) : (
        <div className="assets" style={{ marginTop: 12 }}>
          {refs.map((r: ShotReference) => (
            <div className="asset" key={r.id}>
              {r.assetId
                ? <img src={mediaUrl(`/api/assets/${r.assetId}/thumbnail?size=256`)} alt="" loading="lazy" decoding="async" />
                : <div style={{ height: 160, background: "#0a0c10" }} />}
              <div className="bar">
                <span className="tag accent">{roleLabel(r.role)}</span>
                <button className="ghost" disabled={busy} style={{ padding: "2px 8px" }} onClick={() => void remove(r.id)}>移除</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PropContinuityCard({ shotId, version, selectedImageAssetId, onChanged }: {
  shotId: string; version: string; selectedImageAssetId?: string; onChanged: () => void;
}) {
  const { data, error, reload } = useAsync(() => api.propContinuity(shotId), [shotId, version]);
  const [plan, setPlan] = useState<PropRemovalPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [evidenceNote, setEvidenceNote] = useState("");
  const [evidenceState, setEvidenceState] = useState<PropState>("worn");
  const [groundEvidenceState, setGroundEvidenceState] = useState<PropState>("on-ground");
  const [evidencePanel, setEvidencePanel] = useState<"first" | "transition-1" | "transition-2">("first");
  const [evidenceHolder, setEvidenceHolder] = useState("");
  const [ledgerProp, setLedgerProp] = useState("");
  const [ledgerState, setLedgerState] = useState<PropState>("visible");
  const [ledgerPanel, setLedgerPanel] = useState<"first" | "transition-1" | "transition-2" | "last">("first");
  const [ledgerHolder, setLedgerHolder] = useState("");
  const [ledgerNote, setLedgerNote] = useState("");
  const findings = data?.findings ?? [];
  const introductionIssues = data?.introductionIssues ?? [];
  const ledger = data?.ledger ?? [];
  const approved = data?.approval?.approved === true;
  const setApproval = async (next: boolean) => {
    setBusy(true); setLocalError("");
    try {
      await api.setPropContinuityApproval(shotId, next);
      setPlan(null); onChanged(); await reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const inspectRemoval = async (name: string) => {
    setLocalError(""); setPlan(null);
    try { setPlan((await api.propRemovalPreview(shotId, name)).plan); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };
  const applyRemoval = async () => {
    if (!plan) return;
    setBusy(true); setLocalError("");
    try {
      await api.applyPropRemoval(shotId, plan.propName, plan.fingerprint);
      setPlan(null); setEvidenceNote(""); onChanged(); reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const verify = async (finding: (typeof findings)[number]) => {
    const usePrevious = finding.kind === "ground-without-handoff" || !finding.currentPreferredAssetId;
    const targetId = usePrevious ? finding.previousShotId : finding.shotId;
    const assetId = usePrevious ? finding.previousPreferredAssetId : finding.currentPreferredAssetId;
    if (!targetId || !assetId) { setLocalError("请先为对应镜头优选并查看关键帧总图，再记录可见状态。"); return; }
    setBusy(true); setLocalError("");
    try {
      await api.verifyPropState(targetId, { propName: finding.propName,
        state: finding.kind === "ground-without-handoff" ? groundEvidenceState : evidenceState,
        holder: evidenceHolder,
        panel: usePrevious ? "last" : evidencePanel, assetId, note: evidenceNote });
      setEvidenceNote(""); onChanged(); reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const verifyCurrent = async () => {
    if (!selectedImageAssetId) return;
    setBusy(true); setLocalError("");
    try {
      await api.verifyPropState(shotId, { propName: ledgerProp || ledger[0]?.propName || "",
        state: ledgerState, holder: ledgerHolder, panel: ledgerPanel,
        assetId: selectedImageAssetId, note: ledgerNote });
      setLedgerNote(""); onChanged(); reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  if (!findings.length && !introductionIssues.length && !ledger.length && !error && !approved) return null;
  return <div className="card" style={{ borderColor: "#8a6929" }}>
    <h2>道具剧情连续性 · 人工裁定</h2>
    <p className="hint">{approved
      ? "已人工特批：本镜道具剧情连续性直接放行。修改提示词、替换参考图和重启后仍有效，直到你主动撤销。"
      : "可由你直接特批当前方案，无需填写格位、持有人或证明材料；同时解除本镜挂载道具的剧情出场检查，不代表资产已生成或已通过质量审核。"}</p>
    {introductionIssues.map(issue => <p className="hint" key={issue.itemId}>
      <a href={`#/asset/${issue.itemId}`}>{issue.propName}</a> · {issue.reason}
      若仅名称不同，可在资产页登记确认的别名；也可使用下方按钮特批本镜。
    </p>)}
    <div className="row">
      {approved ? <><span className="tag">人工特批已生效</span>
        <button disabled={busy} onClick={() => void setApproval(false)}>撤销本镜特批</button></>
        : <button className="primary" disabled={busy || !data} onClick={() => void setApproval(true)}>人工特批：按当前方案继续</button>}
    </div>
    <ErrorLine text={error} /><ErrorLine text={localError} />
    {approved && Boolean(data?.warnings.length) && <details>
      <summary>查看系统提示（已特批，不阻拦）</summary>
      {data!.warnings.map((warning) => <p className="hint" key={warning.id}>{warning.propName}：{warning.reason}</p>)}
    </details>}
    {ledger.length > 0 && <details>
      <summary>逐镜道具台账 · 剧本/确认分镜/优选画面分开记录</summary>
      {ledger.map((prop) => <div key={prop.propName} style={{ padding: "8px 0" }}>
        <strong>{prop.propName}</strong><span className="hint"> · 原剧本{prop.sourceScriptMentioned ? "提及" : "未提及"}</span>
        {prop.entries.map((entry) => <p className="hint" key={entry.shotId}>
          <a href={`#/shot/${entry.shotId}`}>{entry.shotCode}</a>：确认分镜{entry.confirmedShotMentioned ? "有" : "无"}；
          关键帧提示词{entry.keyframePromptMentioned ? "有" : "无"}；视频提示词{entry.videoPromptMentioned ? "有" : "无"}；
          {entry.states.length ? entry.states.map((state) => `${state.active ? "已核对" : "旧优选已失效"} ${state.panel} ${PROP_STATE_LABELS[state.state] ?? state.state}${state.holder ? `（${state.holder}）` : ""}：${state.note}`).join("；")
            : "无优选画面状态记录"}
        </p>)}
      </div>)}
      {selectedImageAssetId && <div className="row" style={{ flexWrap: "wrap" }}>
        <select value={ledgerProp || ledger[0]!.propName} onChange={(e) => setLedgerProp(e.target.value)}>
          {ledger.map((prop) => <option key={prop.propName} value={prop.propName}>{prop.propName}</option>)}
        </select>
        <select value={ledgerState} onChange={(e) => setLedgerState(e.target.value as typeof ledgerState)}>
          {PROP_STATES.map((state) => <option key={state} value={state}>{PROP_STATE_LABELS[state]}</option>)}
        </select>
        <select value={ledgerPanel} onChange={(e) => setLedgerPanel(e.target.value as typeof ledgerPanel)}>
          <option value="first">首格</option><option value="transition-1">右上过渡格</option>
          <option value="transition-2">左下过渡格</option><option value="last">尾格</option>
        </select>
        {(ledgerState === "worn" || ledgerState === "held") && <input value={ledgerHolder}
          onChange={(e) => setLedgerHolder(e.target.value)} placeholder="佩戴/持有人物" />}
        <input value={ledgerNote} onChange={(e) => setLedgerNote(e.target.value)} placeholder="填写所见画面证据" />
        <button disabled={busy || !ledgerNote.trim() || ((ledgerState === "worn" || ledgerState === "held") && !ledgerHolder.trim())}
          onClick={() => void verifyCurrent()}>登记本镜优选图状态</button>
      </div>}
    </details>}
    {findings.map((finding) => <div key={finding.id} style={{ borderTop: "1px solid var(--line)", padding: "12px 0" }}>
      <strong>{finding.shotCode} · {finding.propName}</strong>
      <p className="hint">{finding.reason}</p>
      <p className="hint">系统建议：{finding.recommendation === "remove"
        ? "本镜确认分镜未建立这段道具因果，默认删去突兀动作；须预览并由你确认后才改稿。"
        : "本镜确认分镜涉及该道具，请决定是保留关键剧情并回溯前镜建立，还是删去这段动作。"}</p>
      <p className="hint">原剧本：{finding.sourceScriptMentioned ? "提及" : "未提及"}；本镜确认分镜：{finding.confirmedShotMentioned ? "提及" : "未提及"}；上一镜优选图：{finding.previousPreferredAssetId ? "存在，仍须核对可见状态" : "缺失"}。</p>
      {finding.previousShotId && <a href={`#/shot/${finding.previousShotId}`}>打开 {finding.previousShotCode} 回溯建立出场过程</a>}
      <div className="row" style={{ marginTop: 8, flexWrap: "wrap" }}>
        <button disabled={busy} onClick={() => void inspectRemoval(finding.propName)}>预览删去无来由道具的逐镜差异</button>
        {(finding.currentPreferredAssetId || finding.previousPreferredAssetId) && <>
          <select value={finding.kind === "ground-without-handoff" ? groundEvidenceState : evidenceState}
            onChange={(e) => (finding.kind === "ground-without-handoff" ? setGroundEvidenceState : setEvidenceState)(e.target.value as PropState)}>
            {PROP_STATES.map((state) => <option key={state} value={state}>{PROP_STATE_LABELS[state]}</option>)}
          </select>
          {finding.kind === "ground-without-handoff" ? <span className="hint">核对上一镜优选图尾格的实际状态；空中/下落中可承接本镜落地</span>
            : <>
              {finding.currentPreferredAssetId ? <select value={evidencePanel} onChange={(e) => setEvidencePanel(e.target.value as typeof evidencePanel)}>
                <option value="first">首格</option><option value="transition-1">右上过渡格</option><option value="transition-2">左下过渡格</option>
              </select> : <span className="hint">上一镜尾格</span>}
            </>}
          {["worn", "held"].includes(finding.kind === "ground-without-handoff" ? groundEvidenceState : evidenceState)
            && <input value={evidenceHolder} onChange={(e) => setEvidenceHolder(e.target.value)} placeholder="佩戴或持有人物" />}
          <input value={evidenceNote} onChange={(e) => setEvidenceNote(e.target.value)} placeholder="填写优选图格位及可见证据" />
          <button disabled={busy || !evidenceNote.trim() || (["worn", "held"].includes(finding.kind === "ground-without-handoff" ? groundEvidenceState : evidenceState) && !evidenceHolder.trim())}
            onClick={() => void verify(finding)}>记录人工画面核对</button>
        </>}
      </div>
    </div>)}
    {plan && <div style={{ borderTop: "1px solid var(--line)", paddingTop: 12 }}>
      <strong>拟修改 {plan.changes.length} 处 · {plan.propName}</strong>
      <p className="hint">原候选不会删除；涉及的优选图/视频将撤销优选，需重新生成或核验。时空切换后的同名道具保持不变。</p>
      {plan.removedMounts.length > 0 && <p className="hint">将解除误挂资产：{plan.removedMounts.map((mount) => mount.shotCode).join("、")} 的「{plan.propName}」；后续时空仍使用该道具的镜头不会解除挂载。</p>}
      {plan.changes.map((change, index) => <details key={`${change.shotId}:${change.field}:${index}`}>
        <summary>{change.shotCode} · {change.field}</summary>
        <p className="hint">修改前</p><pre style={{ whiteSpace: "pre-wrap" }}>{change.before}</pre>
        <p className="hint">修改后</p><pre style={{ whiteSpace: "pre-wrap" }}>{change.after}</pre>
      </details>)}
      <button className="primary" disabled={busy || !plan.changes.length} onClick={() => void applyRemoval()}>确认应用逐镜删改</button>
    </div>}
  </div>;
}
