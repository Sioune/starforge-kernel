import { useEffect, useMemo, useRef, useState } from "react";
import { mediaUrl } from "./media-source.ts";
import { startPolling } from "./polling.ts";
import type { AssemblyUpscaleInfo } from "./api.ts";
import { useLatestRead } from "./use-latest-read.ts";
import { createCoalescedWriter } from "./coalesced-writer.ts";
import { canSplitSubtitleCue, insertSubtitleCue, splitSubtitleCue } from "./subtitle-edit.ts";
import { api, type AssemblyBgmInfo, type AssemblyAdvice, type AssemblyAiMessage, type AssemblyCandidate, type AssemblyClip, type AssemblyDetail, type AssemblySubtitleCue, type AssemblySubtitleStyle, type AssemblySubtitleTrack, type AssemblySummary, type CharacterLabel, type Profile, type RecapKind, type RecapSegment } from "./api.ts";
import { modeAllowsAdapter, type AutomationMode } from "../../src/shared/automation-mode.ts";
import { hasAssemblyQcReport } from "../../src/shared/assembly-qc.ts";
import { resolveAssemblyAdviceClip, resolveAssemblyAdviceTrim } from "../../src/shared/assembly-advice.ts";
import { RECAP_TEMPLATES, recapTemplate, type RecapTemplateId } from "../../src/shared/recap-template.ts";
import { DEFAULT_BGM_VOLUME_DB } from "../../src/shared/bgm-volume.ts";
import { ANCIENT_CHARACTER_STYLE_IDS, ANCIENT_CHARACTER_THEMES, ancientCharacterCard, isAncientCharacterStyle } from "../../src/shared/character-label-style.ts";
import { CharacterLabelCard, LiveCharacterLabelCard } from "./CharacterLabelCard.tsx";
import { mergeCharacterLabelCues } from "../../src/shared/character-label-cues.ts";
import { characterLabelChanges, reconcileCharacterLabelSave, reconcileCharacterLabelRead, missingCharacterLabelDraftIds, discardDeletedCharacterLabelDraft } from "./character-label-draft.ts";
const LOCAL_DOWNLOAD_HINT =
  "成品下载只允许从执行机本机直连。请在这台电脑打开 http://127.0.0.1:8788 后从本机页面下载；公网页面仍可正常预览和操作。";
function isLocalDownloadOrigin(): boolean {
  return typeof window !== "undefined" && /^(?:127\.0\.0\.1|localhost|\[::1\])$/u.test(window.location.hostname);
}


function statusLabel(status: string): string {
  return {
    draft: "草稿",
    ready: "可渲染",
    rendering: "渲染中",
    rendered: "已出片",
    failed: "渲染失败",
    queued: "排队中",
    running: "渲染中",
    succeeded: "成功",
    paused: "随流水线暂停",
    cancelled: "已取消",
  }[status] ?? status;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function clipSpeed(clip: AssemblyClip): number {
  const speed = Number(clip.speed ?? 1);
  return Number.isFinite(speed) ? Math.max(0.25, Math.min(4, speed)) : 1;
}

function clipDuration(clip: AssemblyClip): number {
  return Math.max(0, clip.sourceOutMs - clip.sourceInMs) / clipSpeed(clip);
}

function transitionOverlapMs(clips: AssemblyClip[], index: number): number {
  if (index <= 0) return 0;
  const clip = clips[index];
  if (!clip || clip.transitionIn?.type !== "fade") return 0;
  return Math.min(clip.transitionIn.durationMs, clipDuration(clips[index - 1]) / 2, clipDuration(clip) / 2);
}

function clipTimelineStartMs(clips: AssemblyClip[], targetIndex: number): number {
  let startMs = 0;
  for (let index = 0; index < targetIndex; index += 1) {
    startMs += clipDuration(clips[index]) - transitionOverlapMs(clips, index);
  }
  return Math.max(0, startMs - transitionOverlapMs(clips, targetIndex));
}

function timelineDuration(clips: AssemblyClip[]): number {
  return clips.reduce((sum, clip, index) => {
    return sum + clipDuration(clip) - transitionOverlapMs(clips, index);
  }, 0);
}

function formatTimecode(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const minutes = Math.floor(safe / 60000);
  const seconds = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

function fragmentLabel(clips: AssemblyClip[], clip: AssemblyClip): string {
  const siblings = clips.filter((item) => item.shotId === clip.shotId);
  if (siblings.length <= 1) return "";
  const index = siblings.findIndex((item) => item.id === clip.id);
  return `保留段 ${index + 1}/${siblings.length}`;
}

function formatSystemDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  // 不指定 timeZone：始终跟随用户当前操作系统 / 浏览器的本地时区。
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date).replaceAll("/", "-");
}

function subtitleStatusLabel(status: AssemblySubtitleTrack["status"], role?: "feature" | "final"): string {
  if(status === "succeeded") return role === "feature" ? "待超分正片已完成" : "正式字幕成片已完成";
  return {
    draft: "字幕底稿",
    queued: "等待烧录",
    running: "正在烧录",
    succeeded: "字幕版已完成",
    failed: "字幕版生成失败",
    paused: "随流水线暂停",
    cancelled: "已取消",
  }[status];
}

const EMPTY_SUBTITLE_STYLE: AssemblySubtitleStyle = {
  fontName: "Microsoft YaHei",
  fontSize: 46,
  primaryColor: "#FFFFFF",
  narrationColor: "#FFE0B2",
  outlineColor: "#11151A",
  outlineWidth: 3,
  marginBottom: 116,
  maxCharsPerLine: 16,
  showSpeaker: false,
};

function TimelineTrimEditor({
  clip, playheadMs, onSeek, onChange, cutStartMs, cutEndMs, onCutChange,
}: {
  clip: AssemblyClip;
  playheadMs: number;
  onSeek: (ms: number) => void;
  onChange: (patch: Partial<AssemblyClip>) => void;
  cutStartMs?: number | null;
  cutEndMs?: number | null;
  onCutChange?: (startMs: number | null, endMs: number | null) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<"in" | "out" | "cut-in" | "cut-out" | "playhead" | "">("");
  const duration = Math.max(400, clip.sourceDurationMs ?? clip.sourceOutMs);
  const inPct = Math.max(0, Math.min(100, clip.sourceInMs / duration * 100));
  const outPct = Math.max(0, Math.min(100, clip.sourceOutMs / duration * 100));
  const cutInPct = cutStartMs == null ? null : Math.max(inPct, Math.min(outPct, cutStartMs / duration * 100));
  const cutOutPct = cutEndMs == null ? null : Math.max(inPct, Math.min(outPct, cutEndMs / duration * 100));

  const positionFromPointer = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(duration, Math.round((clientX - rect.left) / rect.width * duration)));
  };

  const handleMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const value = positionFromPointer(event.clientX);
    if (dragging === "in") onChange({ sourceInMs: Math.min(value, clip.sourceOutMs - 400) });
    else if (dragging === "out") onChange({ sourceOutMs: Math.max(value, clip.sourceInMs + 400) });
    else if (dragging === "cut-in" && onCutChange) {
      onCutChange(Math.max(clip.sourceInMs, Math.min(value, (cutEndMs ?? clip.sourceOutMs) - 80)), cutEndMs ?? null);
    } else if (dragging === "cut-out" && onCutChange) {
      onCutChange(cutStartMs ?? null, Math.min(clip.sourceOutMs, Math.max(value, (cutStartMs ?? clip.sourceInMs) + 80)));
    }
    else {
      const bounded = Math.max(clip.sourceInMs, Math.min(clip.sourceOutMs, value));
      onSeek(bounded);
    }
  };

  const startDrag = (kind: "in" | "out" | "cut-in" | "cut-out" | "playhead") => (event: React.PointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(kind);
  };

  return (
    <div className="trim-editor">
      <div className="trim-readout">
        <span>入点 <strong>{formatTimecode(clip.sourceInMs)}</strong></span>
        <span>播放头 <strong>{formatTimecode(playheadMs)}</strong></span>
        <span>出点 <strong>{formatTimecode(clip.sourceOutMs)}</strong></span>
      </div>
      <div className="trim-legend"><span className="keep">保留范围</span><span className="remove">待切除</span><span className="head">播放头</span></div>
      <div
        ref={trackRef}
        className={`trim-track ${dragging ? "dragging" : ""}`}
        onPointerDown={(event) => {
          if (event.target !== event.currentTarget) return;
          const value = positionFromPointer(event.clientX);
          const bounded = Math.max(clip.sourceInMs, Math.min(clip.sourceOutMs, value));
          onSeek(bounded);
          (event.currentTarget as HTMLDivElement).setPointerCapture(event.pointerId);
          setDragging("playhead");
        }}
        onPointerMove={handleMove}
        onPointerUp={() => setDragging("")}
        onPointerCancel={() => setDragging("")}
      >
        <div className="trim-selected" style={{ left: `${inPct}%`, width: `${Math.max(0, outPct - inPct)}%` }} />
        {cutInPct !== null && cutOutPct !== null && cutOutPct > cutInPct && (
          <div className="trim-cut-selection" style={{ left: `${cutInPct}%`, width: `${cutOutPct - cutInPct}%` }} />
        )}
        <button className="trim-handle in" aria-label="拖动入点" style={{ left: `${inPct}%` }} onPointerDown={startDrag("in")} />
        <button className="trim-handle out" aria-label="拖动出点" style={{ left: `${outPct}%` }} onPointerDown={startDrag("out")} />
        {cutInPct !== null && <button className="cut-handle in" aria-label="拖动切除起点" style={{ left: `${cutInPct}%` }} onPointerDown={startDrag("cut-in")} />}
        {cutOutPct !== null && <button className="cut-handle out" aria-label="拖动切除终点" style={{ left: `${cutOutPct}%` }} onPointerDown={startDrag("cut-out")} />}
        <button className="trim-playhead" aria-label="拖动播放头" style={{ left: `${Math.max(0, Math.min(100, playheadMs / duration * 100))}%` }} onPointerDown={startDrag("playhead")} />
      </div>
      <div className="trim-ticks"><span>{formatTimecode(0)}</span><span>{formatTimecode(duration / 2)}</span><span>{formatTimecode(duration)}</span></div>
    </div>
  );
}

export function AssemblyOverview({ dramaId }: { dramaId?: string }) {
  return <AssemblyOverviewPage key={dramaId ?? "all"} dramaId={dramaId} />;
}

function AssemblyOverviewPage({ dramaId }: { dramaId?: string }) {
  const [candidates, setCandidates] = useState<AssemblyCandidate[]>([]);
  const [assemblies, setAssemblies] = useState<AssemblySummary[]>([]);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const overviewRead = useLatestRead(dramaId ?? "all");

  const load = () => overviewRead.run(
    () => Promise.all([api.assemblyCandidates(dramaId), api.assemblies(dramaId)]),
    ([candidateResult, assemblyResult]) => {
      setCandidates(candidateResult.candidates);
      setAssemblies(assemblyResult.assemblies);
      setError("");
    }, e => {
      setError(e instanceof Error ? e.message : String(e));
    });

  useEffect(() => { void load(); }, [dramaId]);

  const grouped = useMemo(() => {
    const map = new Map<string, AssemblyCandidate[]>();
    for (const item of candidates) {
      if (item.selectedVideoCount === 0 && !item.assemblyId) continue;
      const list = map.get(item.dramaTitle) ?? [];
      list.push(item);
      map.set(item.dramaTitle, list);
    }
    return map;
  }, [candidates]);

  const openOrCreate = async (item: AssemblyCandidate) => {
    if (item.assemblyId) {
      location.hash = `#/assembly/${item.assemblyId}`;
      return;
    }
    setBusyId(item.episodeId);
    try {
      const result = await api.createAssembly(item.episodeId);
      location.hash = `#/assembly/${result.assembly.id}`;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId("");
    }
  };

  return (
    <>
      <h1>总装</h1>
      <p className="sub">既可手工精剪，也可由剧集自动流水线在全镜视频完成后接管；所有操作只更新 EDL，不修改任何原始分镜素材。</p>
      {error && <div className="err-box" role="alert">{error}</div>}
      <button className="ghost" onClick={() => void load()}>重新读取总装概览</button>

      {assemblies.length > 0 && (
        <div className="card">
          <h2>已有总装</h2>
          <div className="assembly-list">
            {assemblies.map((item) => (
              <a key={item.id} className="assembly-list-item" href={`#/assembly/${item.id}`}>
                <div>
                  <strong className="episode-complete-label">
                    {item.status === "rendered" && <span className="asset-complete-dot" aria-label="总装已完成" />}
                    <span>{item.episodeCode} {item.episodeTitle}</span>
                  </strong>
                  <div className="hint">{item.dramaTitle} · {item.clipCount} 个片段 · {formatDuration(item.totalDurationMs)}</div>
                </div>
                <span className={`tag ${item.status === "rendered" ? "ok" : item.status === "failed" ? "err" : "warn"}`}>
                  {statusLabel(item.status)}
                </span>
              </a>
            ))}
          </div>
        </div>
      )}

      <h2>按剧集建立总装</h2>
      {grouped.size === 0 && <div className="empty">还没有可用素材。至少为一个分镜优选视频后，这里会出现剧集。</div>}
      {[...grouped.entries()].map(([dramaTitle, episodes]) => (
        <div className="card" key={dramaTitle}>
          <h2>{dramaTitle}</h2>
          <div className="assembly-list">
            {episodes.map((item) => (
              <div key={item.episodeId} className="assembly-list-item">
                <div>
                  <strong className="episode-complete-label">
                    {item.assemblyStatus === "rendered" && <span className="asset-complete-dot" aria-label="总装已完成" />}
                    <span>{item.episodeCode} {item.episodeTitle}</span>
                  </strong>
                  <div className="hint">
                    已优选 {item.selectedVideoCount}/{item.shotCount} 个分镜
                    {item.missingCodes.length > 0 && ` · 缺少 ${item.missingCodes.join("、")}`}
                  </div>
                </div>
                <button className="primary" disabled={busyId === item.episodeId} onClick={() => void openOrCreate(item)}>
                  {busyId === item.episodeId ? "建立中…" : item.assemblyId ? "打开总装" : "建立总装"}
                </button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

export function AssemblyDetailView({ assemblyId, automationMode, defaultDirectorProfileId }: { assemblyId: string; automationMode: AutomationMode; defaultDirectorProfileId: string }) {
  // Editors, selection, feedback and pending writes have a single assembly
  // owner. A route switch must not keep the previous episode actionable.
  return <AssemblyDetailPage key={assemblyId} assemblyId={assemblyId} automationMode={automationMode} defaultDirectorProfileId={defaultDirectorProfileId} />;
}

function AssemblyDetailPage({ assemblyId, automationMode, defaultDirectorProfileId }: { assemblyId: string; automationMode: AutomationMode; defaultDirectorProfileId: string }) {
  const [assembly, setAssembly] = useState<AssemblyDetail | null>(null);
  const [upscale, setUpscale] = useState<AssemblyUpscaleInfo | null>(null);
  const [upscaleBusy, setUpscaleBusy] = useState(false);
  const [upscaleFeedback, setUpscaleFeedback] = useState("");
  const [autoUpscale, setAutoUpscale] = useState<{configured:boolean;running:boolean;run:{id:string;status:string;error:string|null}|null}|null>(null);
  const [autoUpscaleBusy, setAutoUpscaleBusy] = useState(false);
  const [clips, setClips] = useState<AssemblyClip[]>([]);
  const [excludedShotIds, setExcludedShotIds] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false), draftRevision = useRef(0);
  const setDirty = (value: boolean) => { dirtyRef.current = value; draftRevision.current++; setDirtyState(value); };
  const [aiMessages, setAiMessages] = useState<AssemblyAiMessage[]>([]);
  const [aiInput, setAiInput] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [directorProfiles, setDirectorProfiles] = useState<Profile[]>([]);
  const [directorProfileId, setDirectorProfileId] = useState(() =>
    window.localStorage.getItem("kernel.engine.assembly-director.text") || defaultDirectorProfileId
  );
  const [appliedAdvice, setAppliedAdvice] = useState<Set<string>>(new Set());
  const [applyingAdvice, setApplyingAdvice] = useState("");
  const [playheadMs, setPlayheadMs] = useState(0);
  const [cutSelection, setCutSelection] = useState<{ clipId: string; startMs: number | null; endMs: number | null } | null>(null);
  const [rangeCutBusy, setRangeCutBusy] = useState(false);
  const [clipActionBusy, setClipActionBusy] = useState<"split" | "delete" | "">("");
  const [rangeCutFeedback, setRangeCutFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [subtitle, setSubtitle] = useState<AssemblySubtitleTrack | null>(null);
  const [subtitleCues, setSubtitleCues] = useState<AssemblySubtitleCue[]>([]);
  const [selectedSubtitleCueId, setSelectedSubtitleCueId] = useState("");
  const [subtitleFocusId, setSubtitleFocusId] = useState("");
  const subtitleCueElements = useRef(new Map<string, HTMLDivElement>());
  const [subtitleStyle, setSubtitleStyle] = useState<AssemblySubtitleStyle>(EMPTY_SUBTITLE_STYLE);
  const [subtitleDirty, setSubtitleDirtyState] = useState(false);
  const subtitleDirtyRef = useRef(false), subtitleRevision = useRef(0);
  const setSubtitleDirty = (value: boolean) => { subtitleDirtyRef.current = value; subtitleRevision.current++; setSubtitleDirtyState(value); };
  const [subtitleBusy, setSubtitleBusy] = useState("");
  const [subtitleFeedback, setSubtitleFeedback] = useState<{ kind: "success" | "warning" | "error"; text: string } | null>(null);
  const [subtitlePreviewEnabled, setSubtitlePreviewEnabled] = useState(true);
  const [characterLabels, setCharacterLabels] = useState<CharacterLabel[]>([]);
  const labelDraftRevision = useRef(0), labelDirtyRef = useRef(false);
  const labelDraftRef = useRef<CharacterLabel[]>([]), labelSavedRef = useRef<CharacterLabel[]>([]);
  const labelWritePending = useRef(false);
  const [labelSaveCount, setLabelSaveCount] = useState<number | null>(null);
  const [labelNeedsReview, setLabelNeedsReview] = useState(false);
  const missingLabelDraftIds = missingCharacterLabelDraftIds(characterLabels, labelSavedRef.current);
  const [labelBusy, setLabelBusy] = useState("");
  const [labelAddOpen, setLabelAddOpen] = useState(false);
  const [labelNewName, setLabelNewName] = useState("");
  const [labelNewSubtitle, setLabelNewSubtitle] = useState("");
  const [labelFeedback, setLabelFeedback] = useState<{ kind: "success" | "warning" | "error"; text: string } | null>(null);
  const [recapSegments, setRecapSegments] = useState<RecapSegment[]>([]);
  const [recapTemplateOwner, setRecapTemplateOwner] = useState("");
  const [recapLoadedAssembly, setRecapLoadedAssembly] = useState("");
  const recapReadSequence = useRef(0);
  const recapAssemblyRef = useRef(assemblyId);
  recapAssemblyRef.current = assemblyId;
  const [recapTemplateId, setRecapTemplateId] = useState<RecapTemplateId>("original");
  const [recapTemplateBusy, setRecapTemplateBusy] = useState(false);
  const [recapOptions, setRecapOptions] = useState({ includeRecap: false, includePreview: false, includeBgm: false, bgmVolumeDb: DEFAULT_BGM_VOLUME_DB, bgmDucking: true, bgmMode: "default" as "default" | "custom" });
  const [bgmInfo, setBgmInfo] = useState<AssemblyBgmInfo | null>(null);
  const [bgmBusy, setBgmBusy] = useState(false);
  const [recapBusy, setRecapBusy] = useState("");
  const [recapSaving, setRecapSaving] = useState(false);
  const [recapFeedback, setRecapFeedback] = useState<{ kind: "success" | "warning" | "error"; text: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const seekingRef = useRef(false);
  const resumeAfterSeekRef = useRef(false);
  const assemblyRead = useLatestRead(assemblyId);
  const subtitleRead = useLatestRead(assemblyId);
  const recapRead = useLatestRead(assemblyId);
  const labelRead = useLatestRead(assemblyId);
  const messageRead = useLatestRead(assemblyId), profileRead = useLatestRead(assemblyId);
  const [readErrors, setReadErrors] = useState<Record<string, string>>({});
  const readError = (key: string, error?: unknown) => setReadErrors(current => ({ ...current, [key]: error === undefined ? "" : error instanceof Error ? error.message : String(error) }));
  const recapOptionRevision = useRef(0);
  const recapCallbacks = useRef({ load: () => Promise.resolve(), error: (_error: unknown) => {} });
  const recapWriter = useMemo(() => createCoalescedWriter<Partial<typeof recapOptions>>({
    write: patch => api.setRecapOptions(assemblyId, patch),
    onIdle: () => { setRecapSaving(false); void recapCallbacks.current.load(); },
    onError: error => recapCallbacks.current.error(error),
  }), [assemblyId]);
  useEffect(() => { recapWriter.open(); return () => recapWriter.close(); }, [recapWriter]);

  const applyAssemblyDraft = (snapshot: AssemblyDetail, revision: number) => {
    setAssembly(snapshot);
    if (revision !== draftRevision.current) return false;
    setClips(snapshot.clips);
    setExcludedShotIds(snapshot.excludedShotIds ?? []);
    setDirty(false);
    return true;
  };

  const load = (signal?: AbortSignal) => {
    const revision = draftRevision.current;
    return assemblyRead.run(() => api.assembly(assemblyId), result => {
      setAssembly(result.assembly);
      if (!dirtyRef.current && revision === draftRevision.current) {
        setClips(result.assembly.clips);
        setExcludedShotIds(result.assembly.excludedShotIds ?? []);
        setSelectedId(current => result.assembly.clips.some(clip => clip.id === current) ? current : result.assembly.clips[0]?.id ?? "");
      }
      readError("assembly");
    }, e => {
      readError("assembly", e);
    }, signal);
  };

  useEffect(() => { void load(); }, [assemblyId]);
  const loadSubtitles = (signal?: AbortSignal) => {
    const revision = subtitleRevision.current;
    return subtitleRead.run(() => api.assemblyStatus(assemblyId), result => {
      setSubtitle(result.subtitles);
      setUpscale(result.upscale);
      if (!subtitleDirtyRef.current && revision === subtitleRevision.current) {
        setSubtitleCues(result.subtitles?.cues ?? []);
        setSubtitleStyle(result.subtitles?.style ?? EMPTY_SUBTITLE_STYLE);
      }
      setUpscaleFeedback(current => current.startsWith("读取状态失败：") ? "" : current);
      readError("subtitles");
    }, e => {
      readError("subtitles", e);
    }, signal);
  };
  useEffect(() => { void loadSubtitles(); }, [assemblyId]);
  useEffect(() => {
    let cancelled = false;
    void api.assemblyAutoUpscale(assemblyId).then(result => { if (!cancelled) setAutoUpscale(result); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [assemblyId]);
  useEffect(() => {
    if (!autoUpscale?.running) return;
    const timer = window.setInterval(() => {
      void api.assemblyAutoUpscale(assemblyId).then(result => {
        setAutoUpscale(result);
        if (result.run?.status === "succeeded") { void load(); void loadSubtitles(); }
      }).catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoUpscale?.running, assemblyId]);
  const completedSubtitleSource=assembly?.renders.find(render=>render.status==="succeeded")?.id;
  useEffect(()=>{
    if(!completedSubtitleSource)return;
    void loadSubtitles();
    // The render receipt can be visible just before its subtitle handoff is
    // queued. Observe that bounded handoff, then the alignment poll takes over.
    const handoff=setTimeout(()=>void loadSubtitles(),1000);
    return ()=>clearTimeout(handoff);
  },[assemblyId,completedSubtitleSource]);
  useEffect(() => { setSelectedSubtitleCueId(""); setSubtitleFocusId(""); }, [assemblyId]);
  useEffect(() => {
    setSelectedSubtitleCueId(current => subtitleCues.some(cue => cue.id === current) ? current : "");
    if (!subtitleFocusId) return;
    const row = subtitleCueElements.current.get(subtitleFocusId);
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    row.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
    setSubtitleFocusId("");
  }, [subtitleCues, subtitleFocusId]);
  const loadCharacterLabels = () => {
    const revision = labelDraftRevision.current;
    return labelRead.run(() => api.characterLabels(assemblyId), result => {
      if (!labelDirtyRef.current && revision === labelDraftRevision.current) {
        labelSavedRef.current = result.labels; labelDraftRef.current = result.labels; setCharacterLabels(result.labels);
      }
      readError("labels");
    }, e => {
      readError("labels", e);
    });
  };
  useEffect(() => { void loadCharacterLabels(); }, [assemblyId]);

  const loadRecaps = async (signal?: AbortSignal) => {
    const sequence = ++recapReadSequence.current;
    const optionsRevision = recapOptionRevision.current, optionsPending = recapWriter.hasPending();
    await recapRead.run(() => api.recaps(assemblyId), result => {
      if (sequence !== recapReadSequence.current || recapAssemblyRef.current !== assemblyId) return;
      setRecapLoadedAssembly(assemblyId);
      setRecapTemplateOwner(result.dramaId);
      setRecapTemplateId(result.template.id);
      setRecapSegments(result.segments);
      setBgmInfo(result.bgm);
      if (!optionsPending && !recapWriter.hasPending() && optionsRevision === recapOptionRevision.current) setRecapOptions({
        includeRecap: result.includeRecap,
        includePreview: result.includePreview,
        includeBgm: result.includeBgm,
        bgmVolumeDb: result.bgmVolumeDb,
        bgmDucking: result.bgmDucking,
        bgmMode: result.bgm.mode,
      });
      readError("recaps");
    }, e => {
      if (sequence !== recapReadSequence.current || recapAssemblyRef.current !== assemblyId) return;
      readError("recaps", e);
    }, signal);
  };
  recapCallbacks.current = { load: loadRecaps, error: error => setRecapFeedback({ kind: "error", text: `设置保存失败，将重新读取实际配置：${error instanceof Error ? error.message : String(error)}` }) };
  useEffect(() => { void loadRecaps(); }, [assemblyId]);
  const recapRunning = recapSegments.some((item) => item.status === "queued" || item.status === "running");

  const toggleRecapOption = (patch: Partial<typeof recapOptions>) => {
    recapOptionRevision.current++;
    setRecapSaving(true);
    setRecapOptions(current => ({ ...current, ...patch }));
    recapWriter.enqueue(patch);
  };

  const changeRecapTemplate = async (templateId: RecapTemplateId) => {
    if (recapLoadedAssembly !== assemblyId || !recapTemplateOwner) return;
    const previous = recapTemplateId;
    setRecapTemplateId(templateId);
    setRecapTemplateBusy(true);
    try {
      const result = await api.setDramaRecapTemplate(recapTemplateOwner, templateId);
      if (recapAssemblyRef.current !== assemblyId) return;
      setRecapTemplateId(result.template.id);
      await loadRecaps();
      setRecapFeedback({ kind: "success", text: `已将整部剧设为「${result.template.label}」。所有集的前情回顾和下集预告共用；后续自动总装也使用此模板。${result.affectedSegments ? `现有 ${result.affectedSegments} 段片头片尾需重新生成；` : ""}已有成片不被覆盖。` });
    } catch (e) {
      if (recapAssemblyRef.current !== assemblyId) return;
      setRecapTemplateId(previous);
      setRecapFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
    finally { setRecapTemplateBusy(false); }
  };

  const uploadBgm = async (file: File) => {
    setBgmBusy(true);
    try {
      await api.uploadAssemblyBgm(assemblyId,file);
      await loadRecaps();
      setRecapFeedback({kind:"success",text:"BGM 已校验并保存，已选用自选模式。点击下载待超分正片时会先更新配乐；送去超分的正片将使用该文件。已回传720P也可单独更新正式成片。"});
    } catch(e) { setRecapFeedback({kind:"error",text:e instanceof Error ? e.message : String(e)}); }
    finally { setBgmBusy(false); }
  };

  const generateRecap = async (kind: RecapKind) => {
    setRecapBusy(kind);
    setRecapFeedback(null);
    try {
      const result = await api.generateRecap(assemblyId, kind);
      const coverNote = result.segment.cover
        ? `封面：${result.segment.cover.source === "poster" ? "正式发行封面" : "首镜优选关键帧"}（${result.segment.cover.fileName}）。`
        : "当前没有可用封面，仅生成关键帧快闪。";
      setRecapFeedback({
        kind: "success",
        text: `${kind === "recap" ? "前情回顾" : "下集预告"}已排队：取材 ${result.segment.sourceEpisodeCode} 的 ${result.segment.frameCount} 张关键帧，约 ${(result.segment.durationMs / 1000).toFixed(1)} 秒。${coverNote}`,
      });
      await loadRecaps();
    } catch (e) {
      setRecapFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRecapBusy("");
    }
  };

  const toggleRecap = (kind: RecapKind, checked: boolean) =>
    toggleRecapOption(kind === "recap" ? { includeRecap: checked } : { includePreview: checked });

  const patchCharacterLabel = (id: string, patch: Partial<CharacterLabel>) => {
    labelDraftRevision.current++; labelDirtyRef.current = true;
    const next = labelDraftRef.current.map(label => label.id === id ? { ...label, ...patch } : label);
    labelDraftRef.current = next; setCharacterLabels(next);
  };
  const applyAncientLabelStyle = (styleId: CharacterLabel["styleId"]) => {
    labelDraftRevision.current++; labelDirtyRef.current = true;
    const next = labelDraftRef.current.map(label => ({ ...label, styleId }));
    labelDraftRef.current = next; setCharacterLabels(next);
    setLabelFeedback({ kind: "success", text: "已为本剧人物统一选择样式，点“应用到字幕”保存并更新当前集。" });
  };

  const persistCharacterLabels = async () => {
    if (labelWritePending.current) throw new Error("人物标注正在保存，请等待这一批保存结束");
    if (labelNeedsReview) throw new Error("请先核对已保存版本，当前草稿已保留");
    const submitted = labelDraftRef.current.map(label => ({ ...label }));
    const names = submitted.map(label => label.characterName.trim());
    if (names.some(name => !name)) throw new Error("请填写人物姓名");
    if (new Set(names).size !== names.length) throw new Error("同一人物只能保留一条标注，请修改重复姓名");
    const changes = characterLabelChanges(submitted, labelSavedRef.current);
    if (!changes.length) { labelDirtyRef.current = false; return 0; }
    const baseline = new Map(labelSavedRef.current.map(label => [label.id, label]));
    if (changes.some(label => !baseline.has(label.id))) {
      setLabelNeedsReview(true);
      throw new Error("人物标注已变化，请先核对已保存版本；当前草稿已保留");
    }
    setLabelSaveCount(changes.length);
    labelWritePending.current = true;
    try {
      const result = await api.saveCharacterLabels(assemblyId, { labels: changes,
        expectedUpdatedAt: Object.fromEntries(changes.map(label => [label.id, baseline.get(label.id)!.updatedAt])) });
      const merged = reconcileCharacterLabelSave(labelDraftRef.current, submitted, result.labels);
      labelSavedRef.current = result.labels; labelDraftRef.current = merged;
      labelDirtyRef.current = characterLabelChanges(merged, result.labels).length > 0;
      setCharacterLabels(merged);
      return result.saved;
    } catch (error) {
      const detail = error as { code?: string; payload?: { error?: { code?: string } } };
      if (detail.code === "WRITE_RESULT_UNKNOWN" || detail.payload?.error?.code === "CHARACTER_LABEL_CONFLICT") setLabelNeedsReview(true);
      throw error;
    } finally { labelWritePending.current = false; setLabelSaveCount(null); }
  };

  const checkCharacterLabelSave = async () => {
    setLabelBusy("check"); setLabelFeedback(null);
    try {
      const result = await api.characterLabels(assemblyId);
      const merged = reconcileCharacterLabelRead(labelDraftRef.current, labelSavedRef.current, result.labels);
      labelSavedRef.current = result.labels; labelDraftRef.current = merged;
      labelDirtyRef.current = characterLabelChanges(merged, result.labels).length > 0;
      const deleted = missingCharacterLabelDraftIds(merged, result.labels);
      setCharacterLabels(merged); setLabelNeedsReview(deleted.size > 0);
      setLabelFeedback({ kind: "warning", text: labelDirtyRef.current
        ? deleted.size > 0 ? "检测到其他操作已删除的人物标注。对应草稿已保留，请逐条选择“舍弃此草稿”；其余修改仍可继续保存。"
          : "已核对服务器实际保存版本，当前修改已保留。请核对人物内容后再保存；没有自动重发保存请求。"
        : "已核对服务器实际保存版本，当前人物标注已保存。" });
    } catch (error) { setLabelFeedback({ kind: "error", text: error instanceof Error ? error.message : String(error) }); }
    finally { setLabelBusy(""); }
  };

  const discardDeletedLabelDraft = (id: string) => {
    const next = discardDeletedCharacterLabelDraft(labelDraftRef.current, labelSavedRef.current, id);
    if (next.length === labelDraftRef.current.length) return;
    labelDraftRevision.current++;
    labelDraftRef.current = next;
    labelDirtyRef.current = characterLabelChanges(next, labelSavedRef.current).length > 0;
    setCharacterLabels(next);
    setLabelNeedsReview(missingCharacterLabelDraftIds(next, labelSavedRef.current).size > 0);
    setLabelFeedback({ kind: "warning", text: "已舍弃这一条被删除的人物草稿，其他修改已保留。" });
  };

  const addCharacterLabel = async () => {
    const characterName = labelNewName.trim();
    if (!characterName) return;
    if (characterLabels.some(label => label.characterName.trim() === characterName)) {
      setLabelFeedback({ kind: "error", text: "该人物已有标注，请编辑已有记录。" }); return;
    }
    setLabelBusy("add"); setLabelFeedback(null);
    try {
      const result = await api.saveCharacterLabel(assemblyId, { characterName, subtitle: labelNewSubtitle, createOnly: true,
        sortOrder: characterLabels.reduce((max, label) => Math.max(max, label.sortOrder + 1), 0) });
      labelDraftRevision.current++;
      const next = [...labelDraftRef.current.filter(label => label.id !== result.label.id), result.label];
      labelDraftRef.current = next; setCharacterLabels(next);
      labelSavedRef.current = [...labelSavedRef.current.filter(label => label.id !== result.label.id), result.label];
      setLabelNewName(""); setLabelNewSubtitle(""); setLabelAddOpen(false);
      setLabelFeedback({ kind: "success", text: "人物已新增。可继续调整样式，再点“应用到字幕”。" });
    } catch (e) { setLabelFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
    finally { setLabelBusy(""); }
  };

  const removeCharacterLabel = async (id: string) => {
    setLabelBusy("delete"); setLabelFeedback(null);
    try {
      await api.deleteCharacterLabel(assemblyId, id);
      labelDraftRevision.current++;
      const next = labelDraftRef.current.filter(label => label.id !== id);
      labelDraftRef.current = next; setCharacterLabels(next);
      labelSavedRef.current = labelSavedRef.current.filter(label => label.id !== id);
      setLabelFeedback({ kind: "success", text: "人物标注已删除。点“应用到字幕”更新当前集的名片。" });
    } catch (e) { setLabelFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) }); }
    finally { setLabelBusy(""); }
  };

  const saveCharacterLabels = async () => {
    const revision = labelDraftRevision.current;
    setLabelBusy("save");
    setLabelFeedback(null);
    try {
      const saved = await persistCharacterLabels();
      const accepted = revision === labelDraftRevision.current;
      setLabelFeedback({ kind: accepted ? "success" : "warning", text: accepted
        ? saved ? `已保存 ${saved} 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。` : "人物标注没有未保存的修改。"
        : "已保存提交时的人物标注；保存期间的新修改已保留，尚未保存。" });
    } catch (e) {
      setLabelFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setLabelBusy("");
    }
  };

  const ensureCharacterLabels = async () => {
    const revision = labelDraftRevision.current;
    setLabelBusy("ensure");
    setLabelFeedback(null);
    try {
      const result = await api.ensureCharacterLabels(assemblyId);
      const next = !labelDirtyRef.current && revision === labelDraftRevision.current ? result.labels
        : reconcileCharacterLabelRead(labelDraftRef.current, labelSavedRef.current, result.labels);
      labelDraftRef.current = next; setCharacterLabels(next);
      labelSavedRef.current = result.labels;
      setLabelFeedback({
        kind: result.created > 0 ? "success" : "warning",
        text: result.created > 0 ? `已从当前剧角色资料补齐 ${result.created} 位人物。没有明确职务的仅显示姓名，可手动补充。`
          : result.labels.length ? "当前角色均已有标注，已保留你的设置。" : "当前剧尚无可读取的角色资料，请点“新增人物”手动添加。",
      });
    } catch (e) {
      setLabelFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setLabelBusy("");
    }
  };

  const applyCharacterLabels = async () => {
    const revision = subtitleRevision.current, hadDraft = subtitleDirtyRef.current;
    setLabelBusy("apply");
    setLabelFeedback(null);
    try {
      if (labelDirtyRef.current) {
        const labelRevision = labelDraftRevision.current;
        await persistCharacterLabels();
        if (labelRevision !== labelDraftRevision.current) {
          setLabelFeedback({ kind: "warning", text: "已保存提交时的人物标注；期间的新修改已保留，请再次应用。" }); return;
        }
      }
      const result = await api.syncCharacterLabelCues(assemblyId);
      setSubtitle(result.track);
      const accepted = !hadDraft && revision === subtitleRevision.current;
      if (accepted) applySubtitleTrack(result.track, revision);
      else setSubtitleCues(current => mergeCharacterLabelCues(current, result.track.cues));
      setLabelFeedback({ kind: accepted ? "success" : "warning", text: accepted
        ? upscale?.mode === "upscale"
          ? `已把 ${result.added} 条人物标注写入字幕轨。请重新下载待超分正片，再超分到720P并回传，名片会随正片保留。`
          : `已把 ${result.added} 条人物标注写入字幕轨，重新生成字幕版成片即可看到。`
        : `已把 ${result.added} 条人物标注写入已保存字幕轨；当前未保存的字幕修改已保留，请先处理这些修改再生成成片。` });
    } catch (e) {
      setLabelFeedback({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setLabelBusy("");
    }
  };
  const loadMessages = () => messageRead.run(() => api.assemblyAiMessages(assemblyId), result => {
    setAiMessages(result.messages); readError("messages");
  }, error => readError("messages", error));
  const loadProfiles = () => profileRead.run(() => api.profilesByCapability("text"), result => {
    setDirectorProfiles(result.profiles); readError("profiles");
  }, error => readError("profiles", error));
  useEffect(() => { void loadMessages(); }, [assemblyId]);
  useEffect(() => { void loadProfiles(); }, [assemblyId]);
  const allowedDirectorProfiles = directorProfiles.filter((profile) => modeAllowsAdapter(automationMode, "text", profile.adapter));
  useEffect(() => {
    if (directorProfiles.length === 0) return;
    const current = directorProfiles.find((profile) => profile.id === directorProfileId);
    if (!current || !modeAllowsAdapter(automationMode, "text", current.adapter)) {
      setDirectorProfileId(defaultDirectorProfileId);
    }
  }, [directorProfiles, automationMode, defaultDirectorProfileId, directorProfileId]);
  useEffect(() => {
    window.localStorage.setItem("kernel.engine.assembly-director.text", directorProfileId);
  }, [directorProfileId]);

  const activeRender = assembly?.renders.find((render) => render.status === "queued" || render.status === "running");

  const activeSubtitle = subtitle?.status === "queued" || subtitle?.status === "running";
  // The combined status includes subtitles and upscale validity in one snapshot.
  // Writes already return their own results; refresh once after BGM/options settle.
  const statusOptionWrites = useRef(false);
  useEffect(() => {
    if (recapSaving || bgmBusy) { statusOptionWrites.current = true; return; }
    if (statusOptionWrites.current) { statusOptionWrites.current = false; void loadSubtitles(); }
  }, [assemblyId, recapSaving, bgmBusy]);
  const downloadFeature = async (preview = false) => {
    if (!isLocalDownloadOrigin()) { setUpscaleFeedback(LOCAL_DOWNLOAD_HINT); return; }
    setUpscaleBusy(true); setUpscaleFeedback(preview?"正在准备兼容播放预览版（不用于超分）…":"正在按当前剪辑、字幕和BGM配置准备待超分母版，不额外压缩画面…");
    try {
      let editRevision=draftRevision.current, cueRevision=subtitleRevision.current;
      if(dirtyRef.current){
        const saved=await api.saveAssembly(assemblyId,{clips,excludedShotIds,historyReason:"下载待超分正片：保存当前剪辑"});
        if(!applyAssemblyDraft(saved.assembly,editRevision))throw new Error("保存期间剪辑又有修改，已保留新修改；请再次点击下载。");
        editRevision=draftRevision.current;
      }
      if(subtitleDirtyRef.current){
        const saved=await api.saveAssemblySubtitles(assemblyId,{cues:subtitleCues,style:subtitleStyle});
        if(!applySubtitleTrack(saved.track,cueRevision))throw new Error("保存期间字幕又有修改，已保留新修改；请再次点击下载。");
        cueRevision=subtitleRevision.current;
      }
      if(draftRevision.current!==editRevision || subtitleRevision.current!==cueRevision)
        throw new Error("配置又有修改，已保留新修改；请再次点击下载。");
      const {upscale:current}=await api.exportLatestAssemblyFeature(assemblyId,preview);
      setUpscale(current);
      if(draftRevision.current!==editRevision || subtitleRevision.current!==cueRevision)
        throw new Error("合成期间配置又有修改，未下载旧配置文件；请再次点击下载。");
      if(!current.feature || current.featureConfigStale)throw new Error("最新配置正片尚未完成，请按提示处理后重试。");
      const link=document.createElement("a");
      link.href=`/api/assemblies/${assemblyId}/upscale/feature?featureId=${encodeURIComponent(current.feature.id)}&download=1${preview?"&variant=preview":""}`;
      link.download="";document.body.appendChild(link);link.click();link.remove();
      setUpscaleFeedback(preview?"正在下载兼容预览版，仅用于观看；请使用原画质母版进行超分。":"正在下载原画质待超分母版，不额外压缩视频（含字幕、对白和BGM，无片头片尾）。超分后上传720P，再总装下集预告。");
    } catch(error) {setUpscaleFeedback(error instanceof Error?error.message:String(error));}
    finally {setUpscaleBusy(false);}
  };
  const changeDeliveryMode = async (mode: "direct" | "upscale") => {
    setUpscaleBusy(true); setUpscaleFeedback("");
    try { const result=await api.setAssemblyDeliveryMode(assemblyId,mode); setUpscale(result.upscale); await load(); await loadSubtitles(); }
    catch(error) { setUpscaleFeedback(error instanceof Error ? error.message : String(error)); }
    finally { setUpscaleBusy(false); }
  };
  const startAutoUpscale = async () => {
    setAutoUpscaleBusy(true); setUpscaleFeedback("");
    try {
      const result = await api.startAssemblyAutoUpscale(assemblyId);
      setAutoUpscale(result);
      setUpscaleFeedback("已开始自动超分：导出 → 超分 → 回传 → 正式总装，可切换页面等待完成。");
    } catch (error) {
      setUpscaleFeedback(error instanceof Error ? error.message : String(error));
    } finally { setAutoUpscaleBusy(false); }
  };

  const uploadUpscaledFeature = async (file: File) => {
    if(!upscale?.feature) return;
    const featureId=upscale.feature.id;
    setUpscaleBusy(true); setUpscaleFeedback("正在上传超分正片…");
    try { const result=await api.uploadAssemblyUpscale(assemblyId,featureId,file); setUpscale(result.upscale);
      setUpscaleFeedback(result.message); await loadSubtitles(); }
    catch(error) { setUpscaleFeedback(error instanceof Error ? error.message : String(error)); }
    finally { setUpscaleBusy(false); }
  };
  const awaitingFinal = Boolean(upscale?.mode === "upscale" && upscale.upload && !upscale.finalReady
    && subtitle?.status !== "paused" && subtitle?.status !== "cancelled");
  const needsStatusPoll = activeSubtitle || awaitingFinal || upscaleBusy
    || ["queued", "running"].includes(subtitle?.alignment?.status ?? "") || Boolean(activeRender);
  const pollReads = useRef((_signal: AbortSignal) => Promise.resolve());
  pollReads.current = async signal => {
    const reads: Promise<unknown>[] = [];
    if (activeRender) reads.push(load(signal));
    if (needsStatusPoll) reads.push(loadSubtitles(signal));
    if (recapRunning) reads.push(loadRecaps(signal));
    await Promise.allSettled(reads);
  };
  useEffect(() => {
    if (!needsStatusPoll && !recapRunning) return;
    // One non-overlapping scheduler owns every assembly background read.
    return startPolling(signal => pollReads.current(signal), 2000, false);
  }, [assemblyId, needsStatusPoll, recapRunning]);

  const selectedIndex = clips.findIndex((clip) => clip.id === selectedId);
  const selected = clips[selectedIndex];
  const selectedCut = cutSelection?.clipId === selectedId ? cutSelection : null;
  const previewTimelineMs = selected
    ? clipTimelineStartMs(clips, selectedIndex) + Math.max(0, playheadMs - selected.sourceInMs) / clipSpeed(selected)
    : 0;
  const activeSubtitleCues = subtitle && subtitlePreviewEnabled
    ? subtitleCues.filter((cue) => cue.kind !== "character" && cue.text.trim() && previewTimelineMs >= cue.startMs && previewTimelineMs < cue.endMs)
    : [];
  // 人物标注按九宫格定位与专用样式单独预览；多留一个淡出时长，让离开时也能看到渐隐。
  const activeCharacterCues = subtitle && subtitlePreviewEnabled
    ? subtitleCues.filter((cue) => cue.kind === "character" && cue.speaker.trim()
        && previewTimelineMs >= cue.startMs - (isAncientCharacterStyle(cue.styleId) ? 0 : (cue.fadeMs ?? 400))
        && previewTimelineMs < cue.endMs + (isAncientCharacterStyle(cue.styleId) ? 0 : (cue.fadeMs ?? 400)))
    : [];
  useEffect(() => {
    setCutSelection(null);
    setRangeCutFeedback(null);
  }, [selectedId]);
  useEffect(() => {
    const clip = clips.find((item) => item.id === selectedId);
    if (!clip) return;
    const target = pendingSeekRef.current ?? clip.sourceInMs;
    setPlayheadMs(target);
    const video = videoRef.current;
    if (video && video.readyState >= 1) {
      if (Math.abs(video.currentTime * 1000 - target) <= 10) {
        pendingSeekRef.current = null;
        seekingRef.current = false;
        setPlayheadMs(Math.round(video.currentTime * 1000));
      } else {
        seekingRef.current = true;
        video.currentTime = target / 1000;
      }
    }
  }, [selectedId, assembly?.updatedAt]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = selected ? clipSpeed(selected) : 1;
  }, [selectedId, selected?.speed]);

  const seekPreview = (ms: number) => {
    const clipped = Math.max(0, ms);
    resumeAfterSeekRef.current = false;
    pendingSeekRef.current = clipped;
    seekingRef.current = true;
    setPlayheadMs(clipped);
    const video = videoRef.current;
    if (video && !video.paused) video.pause();
    if (video && video.readyState >= 1) {
      if (Math.abs(video.currentTime * 1000 - clipped) <= 10) {
        pendingSeekRef.current = null;
        seekingRef.current = false;
        setPlayheadMs(Math.round(video.currentTime * 1000));
      } else {
        try {
          seekingRef.current = true;
          video.currentTime = clipped / 1000;
        } catch {
          // 元数据还没准备好时保留 pending，由 loadedmetadata/canplay 再次执行。
        }
      }
    }
  };

  const updateClip = (patch: Partial<AssemblyClip>) => {
    if (!selected) return;
    setClips((current) => current.map((clip) => clip.id === selected.id ? { ...clip, ...patch } : clip));
    setDirty(true);
    setNote("");
  };

  const moveClip = (direction: -1 | 1) => {
    if (selectedIndex < 0) return;
    const target = selectedIndex + direction;
    if (target < 0 || target >= clips.length) return;
    const next = [...clips];
    [next[selectedIndex], next[target]] = [next[target], next[selectedIndex]];
    setClips(next);
    setDirty(true);
  };

  const seekAssemblyTimeline = (timelineMs: number) => {
    if (clips.length === 0) return;
    const targetTime = Math.max(0, Math.min(timelineDuration(clips), timelineMs));
    let targetIndex = clips.length - 1;
    for (let index = 0; index < clips.length; index += 1) {
      const start = clipTimelineStartMs(clips, index);
      const end = start + clipDuration(clips[index]);
      if (targetTime >= start && targetTime < end) {
        targetIndex = index;
        break;
      }
    }
    const targetClip = clips[targetIndex];
    const start = clipTimelineStartMs(clips, targetIndex);
    const sourceMs = Math.max(
      targetClip.sourceInMs,
      Math.min(targetClip.sourceOutMs, Math.round(targetClip.sourceInMs + (targetTime - start) * clipSpeed(targetClip))),
    );
    pendingSeekRef.current = sourceMs;
    setPlayheadMs(sourceMs);
    setSelectedId(targetClip.id);
    if (targetClip.id === selectedId) seekPreview(sourceMs);
  };

  const restoreExcludedShot = async (shotId: string) => {
    if (busy) return;
    const revision = draftRevision.current;
    setBusy(`restore:${shotId}`); setError(""); setNote("");
    try {
      const nextExcluded = excludedShotIds.filter((id) => id !== shotId);
      await api.saveAssembly(assemblyId, {
        clips,
        excludedShotIds: nextExcluded,
        historyReason: "恢复人工移出的分镜",
      });
      if (revision !== draftRevision.current) throw new Error("保存期间剪辑又有修改，已保留新修改；请保存后再恢复分镜。");
      const result = await api.resyncAssembly(assemblyId);
      const accepted = applyAssemblyDraft(result.assembly, revision);
      if (accepted) setSelectedId(result.assembly.clips.find((clip) => clip.shotId === shotId)?.id ?? result.assembly.clips[0]?.id ?? "");
      setNote(accepted ? "已恢复分镜并重新加入总装时间线" : "已恢复分镜；操作期间的新剪辑修改已保留，尚未保存。");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const save = async () => {
    const revision = draftRevision.current;
    setBusy("save"); setError(""); setNote("");
    try {
      const result = await api.saveAssembly(assemblyId, { clips, excludedShotIds, historyReason: "手工保存剪辑" });
      const accepted = applyAssemblyDraft(result.assembly, revision);
      setNote(accepted ? "总装已保存" : "已保存提交时的剪辑；保存期间的新修改已保留，尚未保存。");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(""); }
  };

  const sendAi = async () => {
    const message = aiInput.trim();
    if (!message || aiBusy) return;
    setAiBusy(true); setError("");
    try {
      const result = await api.askAssemblyAdvisor(assemblyId, message, directorProfileId || undefined);
      setAiMessages(result.messages);
      setAiInput(current => current.trim() === message ? "" : current);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  };

  const applyAdvice = async (advice: AssemblyAdvice, adviceKey: string) => {
    const target = resolveAssemblyAdviceClip(clips, advice);
    if (!target.ok) {
      setError(target.reason);
      return;
    }
    const clipIndex = target.index;
    const clip = clips[clipIndex];
    const parameters = advice.parameters ?? {};
    const previous = clips;
    const previousDirty = dirtyRef.current;
    const next = clips.map((item) => ({ ...item, transitionIn: { ...item.transitionIn } }));

    if (advice.action === "trim") {
      const bounds = resolveAssemblyAdviceTrim(clip, parameters, clips, { allowExpansion: true, allowOverlap: true });
      if (!bounds.ok) { setError(bounds.reason); return; }
      const { sourceInMs, sourceOutMs } = bounds;
      next[clipIndex] = { ...next[clipIndex], sourceInMs, sourceOutMs };
    } else if (advice.action === "remove-range") {
      const startSourceMs = Math.round(Number(parameters.sourceStartMs));
      const endSourceMs = Math.round(Number(parameters.sourceEndMs));
      const confidence = Number(parameters.confidence ?? 0);
      const conflicts = Array.isArray(parameters.speechConflicts)
        ? parameters.speechConflicts as { speaker?: string; text?: string; startSourceMs?: number; endSourceMs?: number }[]
        : [];
      if (parameters.visualStatus !== "located" || !Number.isFinite(startSourceMs) || !Number.isFinite(endSourceMs)) {
        setError(String(parameters.visualError ?? "AI 尚未确认画面边界，请用播放头手工设置入点/出点。"));
        return;
      }
      if (startSourceMs - clip.sourceInMs < 400 || clip.sourceOutMs - endSourceMs < 400 || endSourceMs <= startSourceMs) {
        setError("中段切除必须让前后两段各至少保留 400ms，请先人工微调边界。");
        return;
      }
      const conflictText = conflicts.length > 0
        ? `\n\n⚠ 将覆盖 ${conflicts.length} 段语音：\n${conflicts.map((item) => `• ${item.speaker ?? "角色"}：${item.text ?? "未命名台词"}（${formatTimecode(Number(item.startSourceMs ?? 0))}–${formatTimecode(Number(item.endSourceMs ?? 0))}）`).join("\n")}`
        : "";
      const accepted = window.confirm(
        `确认切除 ${clip.shotCode} 源视频 ${formatTimecode(startSourceMs)}–${formatTimecode(endSourceMs)}（${((endSourceMs - startSourceMs) / 1000).toFixed(2)} 秒）？\n视觉定位置信度 ${Math.round(confidence * 100)}%。前后内容会拆成两段并以硬切连接。${conflictText}\n\n该操作保存后仍可点“撤销上次剪辑”。`,
      );
      if (!accepted) return;
      const rightId = `acl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const left = { ...next[clipIndex], sourceOutMs: startSourceMs };
      const right = {
        ...next[clipIndex],
        id: rightId,
        sourceInMs: endSourceMs,
        transitionIn: { type: "hard-cut" as const, durationMs: 0 },
      };
      next.splice(clipIndex, 1, left, right);
    } else if (advice.action === "transition") {
      const type = parameters.type === "fade" ? "fade" : "hard-cut";
      const durationMs = type === "fade" ? Math.max(80, Math.min(1500, Number(parameters.durationMs ?? 300))) : 0;
      next[clipIndex] = { ...next[clipIndex], transitionIn: { type, durationMs } };
    } else if (advice.action === "speed") {
      const speed = Number(parameters.rate ?? 1);
      if (!Number.isFinite(speed) || speed <= clipSpeed(clip) || speed > 1.5) {
        setError(`AI 提速必须高于当前 ${clipSpeed(clip).toFixed(2)}×，并且不超过 1.50×。`);
        return;
      }
      next[clipIndex] = { ...next[clipIndex], speed };
    } else if (advice.action === "reorder" && Number.isInteger(Number(parameters.targetIndex))) {
      const target = Math.max(0, Math.min(clips.length - 1, Number(parameters.targetIndex)));
      const [moved] = next.splice(clipIndex, 1);
      next.splice(target, 0, moved);
    } else {
      setError("这类建议需要人工判断，系统不会自动应用。");
      return;
    }

    setApplyingAdvice(adviceKey);
    setError("");
    setClips(next);
    setDirty(true);
    const revision = draftRevision.current;
    setSelectedId(clip.id);
    try {
      const result = await api.saveAssembly(assemblyId, { clips: next, excludedShotIds, historyReason: `AI 建议：${advice.instruction}` });
      const accepted = applyAssemblyDraft(result.assembly, revision);
      setAppliedAdvice((current) => new Set(current).add(adviceKey));
      setNote(`已应用并保存 AI 建议：${clip.shotCode}${accepted ? "" : "；期间的新修改已保留，尚未保存。"}`);
      window.setTimeout(() => setNote(""), 3500);
    } catch (error) {
      if (revision === draftRevision.current) { setClips(previous); setDirty(previousDirty); }
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setApplyingAdvice("");
    }
  };

  const autoTrim = async () => {
    if (dirty && !confirm("自动修剪会基于当前保存版本更新入点/出点，未保存修改会丢失。继续？")) return;
    setBusy("trim"); setError(""); setNote("");
    const revision = draftRevision.current;
    try {
      const result = await api.autoTrimAssembly(assemblyId);
      const accepted = applyAssemblyDraft(result.assembly, revision);
      const count = result.changes.length;
      setNote(accepted ? (count > 0 ? `自动修剪了 ${count} 个片段，只处理片头/片尾黑帧和冻结帧` : "未检测到需要自动删除的黑帧或冻结帧")
        : "已修剪已保存的剪辑；期间的新修改已保留，尚未保存。");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(""); }
  };

  const resync = async () => {
    if (dirty && !confirm("重新同步会以当前优选视频为准，已有修改未保存。继续？")) return;
    setBusy("resync"); setError(""); setNote("");
    const revision = draftRevision.current;
    try {
      const result = await api.resyncAssembly(assemblyId);
      const accepted = applyAssemblyDraft(result.assembly, revision);
      if (accepted) setSelectedId(result.assembly.clips[0]?.id ?? "");
      setNote(accepted ? "已同步最新优选视频" : "已同步已保存版本；期间的新剪辑修改已保留，尚未保存。");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(""); }
  };

  const runQc = async () => {
    setBusy("qc"); setError(""); setNote("");
    try {
      const result = await api.qcAssembly(assemblyId);
      setAssembly(result.assembly);
      setNote(result.report.ok ? "QC 通过，可以渲染" : `QC 未通过：${result.report.issues.filter((issue) => issue.level === "error").length} 个错误`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(""); }
  };

  const render = async () => {
    if (dirty) {
      setError("请先保存当前剪辑清单，再提交渲染。");
      return;
    }
    setBusy("render"); setError(""); setNote("");
    try {
      const result = await api.renderAssembly(assemblyId);
      window.dispatchEvent(new CustomEvent("starforge:assembly-render-created", {
        detail: {
          ...result.render,
          assemblyTitle: assembly?.title ?? "",
          dramaTitle: assembly?.dramaTitle ?? "",
          episodeCode: assembly?.episodeCode ?? "",
          episodeTitle: assembly?.episodeTitle ?? "",
        },
      }));
      await load();
      setNote("已加入后台渲染队列，可以离开本页面继续其他工作");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(""); }
  };

  const updateCutSelection = (startMs: number | null, endMs: number | null) => {
    if (!selected) return;
    setCutSelection({ clipId: selected.id, startMs, endMs });
    setRangeCutFeedback(null);
    setError("");
  };

  const setCutStartFromPlayhead = () => {
    if (!selected) return;
    const startMs = Math.max(selected.sourceInMs, Math.min(selected.sourceOutMs - 80, playheadMs));
    updateCutSelection(startMs, selectedCut?.endMs != null && selectedCut.endMs > startMs ? selectedCut.endMs : null);
  };

  const setCutEndFromPlayhead = () => {
    if (!selected) return;
    if (selectedCut?.startMs == null) {
      setError("请先把播放头移到要删除画面的开始位置，并点击“设为切除起点”。");
      return;
    }
    const endMs = Math.min(selected.sourceOutMs, Math.max(selected.sourceInMs + 80, playheadMs));
    if (endMs <= selectedCut.startMs) {
      setError("切除终点必须晚于切除起点，请向后移动播放头。");
      return;
    }
    updateCutSelection(selectedCut.startMs, endMs);
  };

  const applySelectedCut = async () => {
    if (!selected || selectedCut?.startMs == null || selectedCut.endMs == null || rangeCutBusy) return;
    const request = {
      startSourceMs: selectedCut.startMs,
      endSourceMs: selectedCut.endMs,
    };
    setRangeCutBusy(true); setRangeCutFeedback(null); setError(""); setNote("");
    try {
      // 区间切除必须基于用户眼前的时间线，而不是数据库中可能较旧的 EDL。
      // 先自动保存尚未提交的入点、出点、顺序等编辑，再执行删除。
      await persistDirtyTimeline("区间切除前自动保存当前时间线");
      const revision = draftRevision.current;
      let result = await api.removeAssemblyClipRange(assemblyId, selected.id, request);
      if (!result.applied && result.requiresConfirmation) {
        if (revision !== draftRevision.current) throw new Error("检查期间剪辑又有修改，已保留新修改；尚未切除，请保存后再继续。");
        const detail = result.conflicts.map((item) => `• ${item.speaker}：${item.text || "未命名语音"}（${formatTimecode(item.startSourceMs)}–${formatTimecode(item.endSourceMs)}）`).join("\n");
        const accepted = window.confirm(`所选区间覆盖 ${result.conflicts.length} 段对白/旁白：\n${detail}\n\n继续会同时删除这些声音。仍要切除吗？`);
        if (!accepted) return;
        result = await api.removeAssemblyClipRange(assemblyId, selected.id, { ...request, confirmSpeech: true });
      }
      if (!result.applied || !result.assembly) return;
      if (!applyAssemblyDraft(result.assembly, revision)) {
        setRangeCutFeedback({ kind: "success", text: "已切除已保存版本的指定区间；期间的新剪辑修改已保留，尚未保存。" }); return;
      }
      setCutSelection(null);
      const keptIndex = result.assembly.clips.findIndex((clip) => clip.id === selected.id);
      const kept = result.assembly.clips[keptIndex >= 0 ? keptIndex : 0];
      if (kept) {
        const joinPreviewMs = result.mode === "middle" || result.mode === "tail"
          ? Math.max(kept.sourceInMs, kept.sourceOutMs - 650)
          : kept.sourceInMs;
        pendingSeekRef.current = joinPreviewMs;
        setPlayheadMs(joinPreviewMs);
        setSelectedId(kept.id);
      }
      const successMessage = `删除成功：${selected.shotCode} 已缩短 ${((result.removedDurationMs ?? 0) / 1000).toFixed(2)} 秒。播放头已定位到接缝前，播放即可连续检查保留下来的前后画面。`;
      setRangeCutFeedback({ kind: "success", text: successMessage });
      setNote(successMessage);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setRangeCutFeedback({ kind: "error", text: `未能删除：${message}` });
      setError(message);
    } finally {
      setRangeCutBusy(false);
    }
  };

  const persistDirtyTimeline = async (reason: string) => {
    if (!dirty) return null;
    const revision = draftRevision.current;
    const saved = await api.saveAssembly(assemblyId, { clips, excludedShotIds, historyReason: reason });
    if (!applyAssemblyDraft(saved.assembly, revision)) throw new Error("保存期间剪辑又有修改，已保留新修改；请保存后再继续此操作。");
    return saved.assembly;
  };

  const splitSelectedClip = async (preferredAt?: number | null) => {
    if (!selected || clipActionBusy) return;
    const atSourceMs = Math.round(preferredAt ?? playheadMs);
    if (atSourceMs - selected.sourceInMs < 400 || selected.sourceOutMs - atSourceMs < 400) {
      setError("切割点前后各至少保留 400ms。请把播放头或删除起点向片段内部移动一点。");
      return;
    }
    setClipActionBusy("split"); setError(""); setNote(""); setRangeCutFeedback(null);
    try {
      await persistDirtyTimeline("切割片段前自动保存当前时间线");
      const revision = draftRevision.current;
      const result = await api.splitAssemblyClip(assemblyId, selected.id, atSourceMs);
      if (!applyAssemblyDraft(result.assembly, revision)) {
        setNote("已切割已保存片段；期间的新剪辑修改已保留，尚未保存。"); return;
      }
      setCutSelection(null);
      pendingSeekRef.current = result.splitSourceMs;
      setPlayheadMs(result.splitSourceMs);
      setSelectedId(result.rightClipId);
      const message = `切割完成：${selected.shotCode} 已在 ${formatTimecode(result.splitSourceMs)} 分成两段，右侧片段已选中。`;
      setRangeCutFeedback({ kind: "success", text: message });
      setNote(message);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      setRangeCutFeedback({ kind: "error", text: `未能切割：${message}` });
    } finally {
      setClipActionBusy("");
    }
  };

  const deleteSelectedClip = async () => {
    if (!selected || clipActionBusy) return;
    const label = fragmentLabel(clips, selected);
    const accepted = window.confirm(
      `确认整体删除 ${selected.shotCode}${label ? ` 的“${label}”` : " 当前片段"}（${formatTimecode(selected.sourceInMs)}–${formatTimecode(selected.sourceOutMs)}）？\n\n只删除总装时间线中的这一段，不删除源视频；操作后可用“撤销上次剪辑”恢复。`,
    );
    if (!accepted) return;
    setClipActionBusy("delete"); setError(""); setNote(""); setRangeCutFeedback(null);
    try {
      await persistDirtyTimeline("删除片段前自动保存当前时间线");
      const revision = draftRevision.current;
      const result = await api.deleteAssemblyClip(assemblyId, selected.id);
      if (!applyAssemblyDraft(result.assembly, revision)) {
        setNote("已删除已保存片段；期间的新剪辑修改已保留，尚未保存。"); return;
      }
      setCutSelection(null);
      const next = result.assembly.clips.find((clip) => clip.id === result.nextSelectedClipId) ?? result.assembly.clips[0];
      if (next) {
        pendingSeekRef.current = next.sourceInMs;
        setPlayheadMs(next.sourceInMs);
        setSelectedId(next.id);
      } else {
        setSelectedId("");
      }
      const scope = result.removedLastShotFragment ? "该镜头已整体移出总装" : "同镜头的其他保留段仍在时间线中";
      const message = `已删除所选片段，共 ${((result.removedDurationMs ?? 0) / 1000).toFixed(2)} 秒；${scope}。`;
      setRangeCutFeedback({ kind: "success", text: message });
      setNote(message);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      setRangeCutFeedback({ kind: "error", text: `未能删除片段：${message}` });
    } finally {
      setClipActionBusy("");
    }
  };

  const runDirector = async () => {
    if (aiBusy) return;
    if (dirty) {
      setError("请先保存当前手工剪辑，再运行全剧审片，避免覆盖未保存修改。");
      return;
    }
    setAiBusy(true); setError(""); setNote("");
    const revision = draftRevision.current;
    try {
      const result = await api.runAssemblyDirector(assemblyId, directorProfileId || undefined);
      const accepted = applyAssemblyDraft(result.assembly, revision);
      setAiMessages(result.messages);
      setNote(`全剧审片完成：已应用 ${result.summary.applied.length} 项，另有 ${result.summary.skipped.length} 项待人工处理或确认保留。${accepted ? "" : "审片期间的新剪辑修改已保留，尚未保存。"}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  };

  const undoLastEdit = async () => {
    if (!assembly?.canUndo || busy) return;
    setBusy("undo"); setError(""); setNote("");
    const revision = draftRevision.current;
    try {
      const result = await api.undoAssembly(assemblyId);
      const accepted = applyAssemblyDraft(result.assembly, revision);
      if (accepted) setSelectedId((current) => result.assembly.clips.some((clip) => clip.id === current) ? current : (result.assembly.clips[0]?.id ?? ""));
      setAppliedAdvice(new Set());
      setNote(`已撤销：${result.undoneReason}${accepted ? "" : "；期间的新剪辑修改已保留，尚未保存。"}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const applySubtitleTrack = (track: AssemblySubtitleTrack, revision = subtitleRevision.current) => {
    setSubtitle(track);
    if (revision !== subtitleRevision.current) return false;
    setSubtitleCues(track.cues);
    setSubtitleStyle(track.style);
    setSubtitleDirty(false);
    return true;
  };

  const generateSubtitles = async () => {
    if (subtitleDirty && !window.confirm("重新生成会覆盖尚未保存的字幕修改，继续？")) return;
    setSubtitleBusy("generate"); setError(""); setNote("");
    const revision = subtitleRevision.current;
    try {
      const result = await api.generateAssemblySubtitles(assemblyId);
      if (!applySubtitleTrack(result.track, revision)) {
        setSubtitleFeedback({ kind: "warning", text: "新底稿已生成；生成期间的字幕修改已保留，尚未保存。" }); return;
      }
      setSubtitlePreviewEnabled(true);
      if (result.track.cues[0]) seekAssemblyTimeline(result.track.cues[0].startMs + 30);
      setNote(result.track.cues.length > 0
        ? `已从分镜对白与旁白生成 ${result.track.cues.length} 条字幕底稿`
        : "字幕底稿已建立，但当前分镜没有结构化对白或旁白，可以手动添加。"
      );
      setSubtitleFeedback({ kind: "success", text: result.track.cues.length > 0 ? `字幕底稿生成成功：${result.track.cues.length} 条。` : "字幕底稿已生成，但当前没有可用对白，请手动补充。" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setSubtitleBusy(""); }
  };

  const saveSubtitles = async (): Promise<AssemblySubtitleTrack | null> => {
    if (!subtitle) return null;
    const revision = subtitleRevision.current;
    setSubtitleBusy("save"); setError(""); setNote("");
    try {
      const result = await api.saveAssemblySubtitles(assemblyId, { cues: subtitleCues, style: subtitleStyle });
      if (!applySubtitleTrack(result.track, revision)) {
        setSubtitleFeedback({ kind: "warning", text: "已保存提交时的字幕；保存期间的新修改已保留，尚未保存。" }); return result.track;
      }
      setNote("字幕文本、时间和样式已保存，同时更新了 SRT/ASS 文件");
      setSubtitleFeedback(result.track.stale
        ? { kind: "warning", text: "字幕已保存，但当前剪辑版本还没有可用的无字幕母版。请先渲染本版无字幕母版，再生成字幕版成片。" }
        : { kind: "success", text: "字幕保存成功：文本、时间、样式及 SRT/ASS 文件已更新，并已绑定当前母版。" });
      return result.track;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      setSubtitleFeedback({ kind: "error", text: `字幕保存失败：${message}` });
      return null;
    } finally { setSubtitleBusy(""); }
  };

  const renderSubtitles = async () => {
    setSubtitleBusy("render"); setError(""); setNote("");
    let revision = subtitleRevision.current;
    try {
      if (subtitleDirty) {
        const saved = await api.saveAssemblySubtitles(assemblyId, { cues: subtitleCues, style: subtitleStyle });
        if (!applySubtitleTrack(saved.track, revision)) {
          setSubtitleFeedback({ kind: "warning", text: "保存期间字幕又有修改，已保留新修改；未提交烧录，请先保存后再生成成片。" }); return;
        }
        revision = subtitleRevision.current;
      }
      const result = await api.renderAssemblySubtitles(assemblyId);
      const accepted = applySubtitleTrack(result.track, revision);
      window.dispatchEvent(new CustomEvent("starforge:assembly-subtitle-created", { detail: result.track }));
      const packaging = upscale?.mode === "upscale" && Boolean(upscale.upload);
      setNote(packaging ? "正式总装已进入后台队列，保留回传正片，只追加所选片头片尾，可离开本页继续其他工作。"
        : `字幕版已进入后台烧录队列，可以离开本页面继续其他工作${accepted ? "" : "；提交期间的新字幕修改已保留，尚未保存，将在下一版生效。"}`);
      setSubtitleFeedback({ kind: accepted ? "success" : "warning", text: accepted
        ? packaging ? "正式总装已提交成功，回传正片的画面、字幕和音轨保持原样。" : "字幕版成片已提交成功，正在后台烧录，可离开本页继续其他工作。"
        : "已按提交时保存的字幕开始烧录；提交期间的新修改已保留，尚未保存，将在下一版生效。" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setSubtitleBusy(""); }
  };

  const alignSubtitleTimes = async () => {
    setSubtitleBusy("align");setError("");
    let revision=subtitleRevision.current;
    try {
      if(subtitleDirty) {
        const saved=await api.saveAssemblySubtitles(assemblyId,{cues:subtitleCues,style:subtitleStyle});
        if(!applySubtitleTrack(saved.track,revision)) {
          setSubtitleFeedback({kind:"warning",text:"保存期间又有修改，已保留新修改；请保存后再校准。"});return;
        }
        revision=subtitleRevision.current;
      }
      const result=await api.alignAssemblySubtitles(assemblyId);
      applySubtitleTrack(result.track,revision);
      setSubtitleFeedback({kind:"success",text:"已安排按整片声音校准实际开口和结束时间，文字、拆分和样式保留，可以离开本页。"});
    } catch(e) {setError(e instanceof Error?e.message:String(e));}
    finally {setSubtitleBusy("");}
  };

  const updateSubtitleCue = (id: string, patch: Partial<AssemblySubtitleCue>) => {
    setSubtitleCues((current) => current.map((cue) => cue.id === id ? { ...cue, ...patch } : cue));
    setSubtitleDirty(true);
  };

  const addSubtitleCue = () => {
    const id = `manual_${crypto.randomUUID()}`;
    setSubtitleCues(current => insertSubtitleCue(current, selectedSubtitleCueId, id));
    setSelectedSubtitleCueId(id);
    setSubtitleFocusId(id);
    setSubtitleDirty(true);
  };

  const splitSelectedSubtitleCue = (cue: AssemblySubtitleCue) => {
    const id = `manual_${crypto.randomUUID()}`;
    const parts = splitSubtitleCue(cue, id);
    if (!parts) return;
    setSubtitleCues(current => current.flatMap(item => item.id === cue.id ? parts : [item]));
    setSelectedSubtitleCueId(id);
    setSubtitleFocusId(id);
    setSubtitleDirty(true);
    setSubtitleFeedback({ kind: "success", text: "已将文字和原时间段各分成两半，可以继续调整后保存字幕。" });
  };

  const deleteSubtitleCue = (id: string) => {
    const index = subtitleCues.findIndex(cue => cue.id === id);
    const nextId = subtitleCues[index + 1]?.id ?? subtitleCues[index - 1]?.id ?? "";
    setSubtitleCues(current => current.filter(cue => cue.id !== id));
    setSelectedSubtitleCueId(nextId);
    setSubtitleDirty(true);
  };

  const resourceRetry = (key: string, label: string, retry: () => unknown) => <div key={key}>
    {readErrors[key] && <div className="err-box" role="alert">{readErrors[key]}</div>}
    <button className="ghost" onClick={() => void retry()}>{label}</button>
  </div>;
  if (!assembly) return <><h1>总装</h1>{resourceRetry("assembly", "重新读取总装", load)}</>;

  const qc = hasAssemblyQcReport(assembly.qc) ? assembly.qc : null;
  const durationMs = timelineDuration(clips);

  return (
    <>
      <div className="crumbs"><a href="#/assembly">总装</a> / <span>{assembly.episodeCode}</span></div>
      <div className="between" style={{ alignItems: "flex-start", gap: 18 }}>
        <div>
          <h1>{assembly.episodeCode} {assembly.episodeTitle}</h1>
          <p className="sub">{assembly.dramaTitle} · {assembly.canvas.width}×{assembly.canvas.height} · {assembly.canvas.fps}fps · {clips.length} 个片段 · {formatDuration(durationMs)}</p>
        </div>
        <div className="row" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button disabled={busy !== ""} onClick={() => void resync()}>同步最新优选素材</button>
          <button disabled={busy !== ""} onClick={() => void autoTrim()}>{busy === "trim" ? "分析中…" : "自动修剪头尾"}</button>
          <button disabled={busy !== "" || !assembly.canUndo} onClick={() => void undoLastEdit()}>{busy === "undo" ? "撤销中…" : "撤销上次剪辑"}</button>
          <button disabled={busy !== ""} onClick={() => void runQc()}>{busy === "qc" ? "检查中…" : "运行 QC"}</button>
          <button disabled={busy !== "" || !dirty} onClick={() => void save()}>{busy === "save" ? "保存中…" : "保存剪辑"}</button>
          <button className="primary" disabled={busy !== "" || activeRender !== undefined || recapSaving} onClick={() => void render()}>
            {activeRender ? `渲染中 ${activeRender.progress == null ? "" : `${Math.round(activeRender.progress * 100)}%`}` : "渲染成片"}
          </button>
        </div>
      </div>

      {error && <div className="err-box">{error}</div>}
      <div className="row" style={{ flexWrap: "wrap" }}>
        {resourceRetry("assembly", "重新读取总装", load)}
        {resourceRetry("subtitles", "重新读取字幕", loadSubtitles)}
        {resourceRetry("recaps", "重新读取片头片尾", loadRecaps)}
        {resourceRetry("labels", "重新读取人物标注", loadCharacterLabels)}
        {readErrors.messages && resourceRetry("messages", "重新读取导演记录", loadMessages)}
        {readErrors.profiles && resourceRetry("profiles", "重新读取导演通道", loadProfiles)}
      </div>
      {note && <div className="hint" style={{ color: "#3ecf8e" }}>{note}</div>}
      <div className="assembly-steps">
        <span><b>1</b> 同步优选素材</span>
        <span><b>2</b> 调整片段或应用 AI 建议</span>
        <span><b>3</b> 保存剪辑</span>
        <span><b>4</b> 运行 QC</span>
        <span><b>5</b> 渲染成片</span>
        <span><b>6</b> 生成并校对字幕</span>
        <span><b>7</b> 导出成片</span>
      </div>
      {!qc && <div className="hint">当前剪辑尚无有效 QC 报告，请运行 QC 检查。</div>}
      {qc && !qc.ok && (
        <div className="err-box">
          <strong>QC 未通过</strong>
          {qc.issues.filter((issue) => issue.level === "error").map((issue) => <div key={`${issue.code}-${issue.clipId ?? issue.shotId ?? ""}`}>• {issue.message}</div>)}
        </div>
      )}
      {qc?.ok && (qc.excludedShots?.length ?? 0) > 0 && (
        <div className="qc-excluded-note">
          <strong>QC 已通过</strong>
          <span>{qc.excludedShots!.map((shot) => `${shot.code} ${shot.title}`).join("、")} 为人工移出，不计作素材缺失。</span>
        </div>
      )}

      <div className="assembly-workspace">
        <div className="card assembly-clip-list">
          <div className="between"><h2>镜头顺序</h2><span className="hint">{clips.length} 段</span></div>
          {clips.map((clip, index) => {
            const fragment = fragmentLabel(clips, clip);
            return (
              <button key={clip.id} className={`assembly-clip-row${clip.id === selectedId ? " active" : ""}`} onClick={() => setSelectedId(clip.id)}>
                <span className="assembly-clip-index">{String(index + 1).padStart(2, "0")}</span>
                <span className="assembly-clip-name"><strong>{clip.shotCode}</strong> {clip.shotTitle}{fragment && <small>{fragment}</small>}</span>
                <span className="hint">{formatDuration(clipDuration(clip))}</span>
              </button>
            );
          })}
          {clips.length === 0 && <div className="empty">没有可用片段，请先同步素材。</div>}
          {assembly.excludedShots.filter((shot) => excludedShotIds.includes(shot.id)).length > 0 && (
            <div className="excluded-shot-list">
              <strong>已人工移出</strong>
              {assembly.excludedShots.filter((shot) => excludedShotIds.includes(shot.id)).map((shot) => (
                <div key={shot.id}>
                  <span><b>{shot.code}</b>{shot.title}</span>
                  <button className="ghost" disabled={busy !== ""} onClick={() => void restoreExcludedShot(shot.id)}>
                    {busy === `restore:${shot.id}` ? "恢复中…" : "恢复到总装"}
                  </button>
                </div>
              ))}
            </div>
          )}
          {excludedShotIds.length > assembly.excludedShots.length && <div className="hint">有分镜已移出，保存后将登记为人工排除。</div>}
        </div>

        <div className="card assembly-preview">
          <div className="between assembly-preview-head">
            <h2>片段预览</h2>
            {subtitle && (
              <label className="subtitle-preview-toggle">
                <input type="checkbox" checked={subtitlePreviewEnabled} onChange={(event) => setSubtitlePreviewEnabled(event.target.checked)} />
                <span>字幕预览</span>
              </label>
            )}
          </div>
          {selected ? (
            <>
              <div className="assembly-video-stage">
                <video
                  ref={videoRef}
                  key={selected.assetId}
                  src={mediaUrl(`/api/assets/${selected.assetId}/file`)}
                  controls
                  preload="auto"
                onTimeUpdate={(event) => {
                  // seek 期间浏览器常先发旧时间（通常是 0）的 timeupdate，必须忽略，
                  // 否则界面会立刻跳回开头，造成“点了但没生效”的假象。
                  if (seekingRef.current || pendingSeekRef.current !== null) return;
                  const currentMs = Math.round(event.currentTarget.currentTime * 1000);
                  if (currentMs >= selected.sourceOutMs - 24) {
                    const nextClip = clips[selectedIndex + 1];
                    if (nextClip) {
                      const shouldResume = !event.currentTarget.paused;
                      pendingSeekRef.current = nextClip.sourceInMs;
                      seekingRef.current = true;
                      resumeAfterSeekRef.current = shouldResume;
                      setPlayheadMs(nextClip.sourceInMs);
                      setSelectedId(nextClip.id);
                    } else {
                      event.currentTarget.pause();
                      event.currentTarget.currentTime = selected.sourceInMs / 1000;
                      setPlayheadMs(selected.sourceInMs);
                    }
                    return;
                  }
                  setPlayheadMs(currentMs);
                }}
                onLoadedMetadata={(event) => {
                  const target = pendingSeekRef.current ?? selected.sourceInMs;
                  event.currentTarget.playbackRate = clipSpeed(selected);
                  if (Math.abs(event.currentTarget.currentTime * 1000 - target) <= 10) {
                    pendingSeekRef.current = null;
                    seekingRef.current = false;
                    setPlayheadMs(target);
                    if (resumeAfterSeekRef.current) {
                      resumeAfterSeekRef.current = false;
                      void event.currentTarget.play().catch(() => {});
                    }
                  } else {
                    seekingRef.current = true;
                    event.currentTarget.currentTime = target / 1000;
                  }
                }}
                onCanPlay={(event) => {
                  const target = pendingSeekRef.current;
                  if (target === null) return;
                  if (Math.abs(event.currentTarget.currentTime * 1000 - target) <= 10) {
                    pendingSeekRef.current = null;
                    seekingRef.current = false;
                    setPlayheadMs(Math.round(event.currentTarget.currentTime * 1000));
                    if (resumeAfterSeekRef.current) {
                      resumeAfterSeekRef.current = false;
                      void event.currentTarget.play().catch(() => {});
                    }
                    return;
                  }
                  seekingRef.current = true;
                  event.currentTarget.currentTime = target / 1000;
                }}
                onSeeked={(event) => {
                  const actualMs = Math.round(event.currentTarget.currentTime * 1000);
                  // 如果浏览器落到关键帧附近，继续把 pending 目标设回去，直到真正命中。
                  const target = pendingSeekRef.current;
                  if (target !== null && Math.abs(actualMs - target) > 80) {
                    event.currentTarget.currentTime = target / 1000;
                    return;
                  }
                  pendingSeekRef.current = null;
                  seekingRef.current = false;
                  setPlayheadMs(actualMs);
                  if (resumeAfterSeekRef.current) {
                    resumeAfterSeekRef.current = false;
                    void event.currentTarget.play().catch(() => {});
                  }
                  }}
                />
                {subtitlePreviewEnabled && subtitle && activeCharacterCues.map((cue) => {
                  if (isAncientCharacterStyle(cue.styleId)) {
                    const width = assembly.canvas.width, height = assembly.canvas.height;
                    const layout = ancientCharacterCard(cue.styleId, cue.speaker, cue.text, width, height);
                    return <div key={cue.id} className={`assembly-character-label is-ancient anchor-${cue.anchor ?? "bottom-left"}`}
                      style={{ width: `${layout.width / width * 100}%` }}>
                      <LiveCharacterLabelCard styleId={cue.styleId} name={cue.speaker} subtitle={cue.text} canvasWidth={width} canvasHeight={height}
                        video={videoRef.current} timelineStartMs={clipTimelineStartMs(clips, selectedIndex)} sourceInMs={selected?.sourceInMs ?? 0} speed={selected ? clipSpeed(selected) : 1}
                        timeMs={previewTimelineMs} startMs={cue.startMs} endMs={cue.endMs} fadeMs={cue.fadeMs ?? 400} />
                    </div>;
                  }
                  const leaving = previewTimelineMs >= cue.endMs;
                  return (
                    <div
                      key={cue.id}
                      className={`assembly-character-label style-${cue.styleId ?? "card-dark"} anchor-${cue.anchor ?? "bottom-left"}${leaving ? " is-leaving" : ""}`}
                    >
                      <strong>{cue.speaker}</strong>
                      <span>{cue.text}</span>
                    </div>
                  );
                })}
                {subtitlePreviewEnabled && subtitle && (
                  <div
                    className="assembly-live-subtitles"
                    style={{ bottom: `${Math.max(5, Math.min(38, subtitleStyle.marginBottom / Math.max(1, assembly.canvas.height) * 100))}%` }}
                    aria-label="字幕实时预览"
                  >
                    {activeSubtitleCues.map((cue) => (
                      <div
                        key={cue.id}
                        className={`assembly-live-subtitle ${cue.kind}`}
                        style={{
                          color: cue.kind === "narration" ? subtitleStyle.narrationColor : subtitleStyle.primaryColor,
                          fontFamily: subtitleStyle.fontName,
                          fontSize: `${Math.max(14, Math.min(38, subtitleStyle.fontSize * .58))}px`,
                          maxWidth: `${Math.max(8, Math.min(30, subtitleStyle.maxCharsPerLine))}em`,
                          textShadow: `0 1px ${Math.max(1, subtitleStyle.outlineWidth * .7)}px ${subtitleStyle.outlineColor}, 0 1px ${Math.max(2, subtitleStyle.outlineWidth * 1.4)}px ${subtitleStyle.outlineColor}, 1px 0 ${subtitleStyle.outlineColor}, -1px 0 ${subtitleStyle.outlineColor}`,
                        }}
                      >
                        {subtitleStyle.showSpeaker && cue.kind === "dialogue" && cue.speaker.trim() ? `${cue.speaker.trim()}：` : ""}{cue.text}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="preview-scrubber-wrap">
                <input
                  className="preview-scrubber"
                  type="range"
                  min={selected.sourceInMs}
                  max={Math.max(selected.sourceInMs + 1, selected.sourceOutMs)}
                  step={1}
                  value={Math.max(selected.sourceInMs, Math.min(selected.sourceOutMs, playheadMs))}
                  onChange={(event) => seekPreview(Number(event.target.value))}
                />
                <div className="preview-timecode">
                  <span>源 {formatTimecode(playheadMs)}</span>
                  <span>总装 {formatTimecode(previewTimelineMs)}</span>
                  <span>片段尾 {formatTimecode(selected.sourceOutMs)}</span>
                </div>
              </div>
              <div className="between" style={{ marginTop: 8 }}>
                <strong>{selected.shotCode} {selected.shotTitle}</strong>
                <span className="hint">原片 {formatTimecode(selected.sourceDurationMs ?? 0)}</span>
              </div>
              <div className="trim-section-label">片段头尾裁剪</div>
              <div className="row trim-actions">
                <button onClick={() => seekPreview(selected.sourceInMs)}>跳到入点</button>
                <button onClick={() => updateClip({ sourceInMs: Math.min(playheadMs, selected.sourceOutMs - 400) })}>当前设为入点</button>
                <button onClick={() => updateClip({ sourceOutMs: Math.max(playheadMs, selected.sourceInMs + 400) })}>当前设为出点</button>
                <button className="clip-split-button" disabled={Boolean(clipActionBusy)} onClick={() => void splitSelectedClip(playheadMs)}>
                  {clipActionBusy === "split" ? "切割中…" : "在播放头切割"}
                </button>
              </div>
            </>
          ) : <div className="empty">选择一个片段开始调整。</div>}
        </div>

        <div className="card assembly-inspector">
          <h2>片段设置</h2>
          {selected ? (
            <>
              <label className="assembly-field">入点（毫秒）
                <input aria-label="入点（毫秒）" type="number" value={selected.sourceInMs} onChange={(e) => updateClip({ sourceInMs: Number(e.target.value) })} />
                <span className="timecode-value">{formatTimecode(selected.sourceInMs)}</span>
              </label>
              <label className="assembly-field">出点（毫秒）
                <input aria-label="出点（毫秒）" type="number" value={selected.sourceOutMs} onChange={(e) => updateClip({ sourceOutMs: Number(e.target.value) })} />
                <span className="timecode-value">{formatTimecode(selected.sourceOutMs)}</span>
              </label>
              <label className="assembly-field">播放头（毫秒）
                <input type="number" value={playheadMs} onChange={(e) => seekPreview(Number(e.target.value))} />
                <span className="timecode-value">{formatTimecode(playheadMs)}</span>
              </label>
              <div className="hint">片段保留：{formatDuration(clipDuration(selected))}（原片 {formatDuration(selected.sourceOutMs - selected.sourceInMs)}，{clipSpeed(selected).toFixed(2)}×）</div>
              <label className="assembly-field">播放速度（倍速）
                <input type="number" min={0.25} max={4} step={0.05} value={clipSpeed(selected)}
                  onChange={(e) => updateClip({ speed: Math.max(0.25, Math.min(4, Number(e.target.value) || 1)) })} />
              </label>
              <div className="row speed-presets">
                {[0.8, 1, 1.2, 1.5, 2].map((speed) => (
                  <button key={speed} className={clipSpeed(selected) === speed ? "primary" : "ghost"}
                    onClick={() => updateClip({ speed })}>{speed}×</button>
                ))}
              </div>
              <label className="assembly-field">入片转场
                <select value={selected.transitionIn.type} onChange={(e) => updateClip({ transitionIn: { type: e.target.value as "hard-cut" | "fade", durationMs: e.target.value === "fade" ? Math.max(250, selected.transitionIn.durationMs) : 0 } })}>
                  <option value="hard-cut">硬切</option>
                  <option value="fade">交叉溶解</option>
                </select>
              </label>
              {selected.transitionIn.type === "fade" && (
                <label className="assembly-field">溶解时长（毫秒）<input type="number" min={80} max={1500} value={selected.transitionIn.durationMs} onChange={(e) => updateClip({ transitionIn: { type: "fade", durationMs: Number(e.target.value) } })} /></label>
              )}
              <div className="row" style={{ marginTop: 12 }}>
                <button onClick={() => moveClip(-1)} disabled={selectedIndex <= 0}>上移</button>
                <button onClick={() => moveClip(1)} disabled={selectedIndex < 0 || selectedIndex >= clips.length - 1}>下移</button>
                <button className="ghost danger-text" disabled={Boolean(clipActionBusy)} onClick={() => void deleteSelectedClip()}>
                  {clipActionBusy === "delete" ? "删除中…" : "删除所选片段"}
                </button>
              </div>
              <p className="hint">删除只影响当前选中片段；同镜头的其他切割段会保留，源视频和分镜优选不受影响。</p>
            </>
          ) : <div className="empty">尚未选择片段。</div>}
        </div>
      </div>

      <div className="card assembly-edit-timeline">
        <div className="between assembly-timeline-heading">
          <div><h2>剪辑时间线</h2><span>点击片段选择镜头；拖动下方播放头时，上方画面会同步移动</span></div>
          <strong>{formatDuration(durationMs)}</strong>
        </div>
        <div className="assembly-timeline">
          {clips.map((clip, index) => {
            // 25px/秒保持真实时长比例；删除区间后，时间线会按删掉的时长立即收缩。
            const width = Math.max(40, clipDuration(clip) / 40);
            const fragment = fragmentLabel(clips, clip);
            return (
              <button key={clip.id} className={`assembly-timeline-clip${clip.id === selectedId ? " active" : ""}`}
                style={{ flex: `0 0 ${width}px` }}
                onPointerDown={(event) => {
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
                  const targetMs = Math.round(clip.sourceInMs + (clip.sourceOutMs - clip.sourceInMs) * ratio);
                  pendingSeekRef.current = targetMs;
                  setPlayheadMs(targetMs);
                  setSelectedId(clip.id);
                  if (clip.id === selectedId) seekPreview(targetMs);
                }}>
                <span>{String(index + 1).padStart(2, "0")} · {clip.shotCode}</span>
                <small>{formatDuration(clipDuration(clip))} · {clipSpeed(clip).toFixed(2)}×</small>
                {fragment && <em className="fragment-label">{fragment}</em>}
                {clip.transitionIn.type === "fade" && <em>溶解 {clip.transitionIn.durationMs}ms</em>}
                {clip.id === selectedId && selected && (
                  <i className="assembly-timeline-playhead" style={{
                    left: `${Math.max(0, Math.min(100, (playheadMs - selected.sourceInMs) / Math.max(1, selected.sourceOutMs - selected.sourceInMs) * 100))}%`,
                  }} />
                )}
              </button>
            );
          })}
        </div>
        {selected && (
          <div className="assembly-cut-editor">
            <div className="assembly-cut-editor-title">
              <strong>{selected.shotCode} {selected.shotTitle}</strong>
              <span>当前片段 {formatDuration(clipDuration(selected))} · 源视频 {formatTimecode(selected.sourceDurationMs ?? selected.sourceOutMs)}</span>
            </div>
            <TimelineTrimEditor
              clip={selected}
              playheadMs={playheadMs}
              onSeek={seekPreview}
              onChange={updateClip}
              cutStartMs={selectedCut?.startMs}
              cutEndMs={selectedCut?.endMs}
              onCutChange={updateCutSelection}
            />
            <div className={`range-cut-workbench${selectedCut?.startMs != null && selectedCut.endMs != null ? " ready" : ""}`}>
              <div className="range-cut-head">
                <div><strong>删除时间线选区</strong><span>先移动白色播放头，再依次设置红色选区的起点和终点</span></div>
                {selectedCut && <button className="ghost" onClick={() => setCutSelection(null)}>清除选区</button>}
              </div>
              <div className="hint">快节奏基准为 1.20×；新进入总装的镜头会自动采用，AI 总装导演可根据拖沓和重复动作继续提速。</div>
              <div className="segment-edit-actions">
                <div>
                  <strong>片段操作</strong>
                  <span>{selectedCut?.startMs != null ? `删除起点 ${formatTimecode(selectedCut.startMs)} 可直接作为切割点` : "先设置删除起点，或使用当前播放头切割"}</span>
                </div>
                <button className="clip-split-button" disabled={clipActionBusy !== "" || selectedCut?.startMs == null}
                  onClick={() => void splitSelectedClip(selectedCut?.startMs)}>
                  {clipActionBusy === "split" ? "切割中…" : "在删除起点切割"}
                </button>
                <button className="clip-delete-button" disabled={clipActionBusy !== ""}
                  onClick={() => void deleteSelectedClip()}>
                  {clipActionBusy === "delete" ? "删除中…" : "删除所选片段"}
                </button>
              </div>
              <div className="range-cut-steps">
                <button className={selectedCut?.startMs != null ? "done" : ""} onClick={setCutStartFromPlayhead}>
                  <b>1</b><span>{selectedCut?.startMs != null ? formatTimecode(selectedCut.startMs) : "设为删除起点"}</span>
                </button>
                <i>→</i>
                <button className={selectedCut?.endMs != null ? "done" : ""} onClick={setCutEndFromPlayhead}>
                  <b>2</b><span>{selectedCut?.endMs != null ? formatTimecode(selectedCut.endMs) : "设为删除终点"}</span>
                </button>
                <button
                  className="range-cut-apply"
                  disabled={rangeCutBusy || selectedCut?.startMs == null || selectedCut.endMs == null}
                  onClick={() => void applySelectedCut()}
                >
                  {rangeCutBusy ? "删除中…" : selectedCut?.startMs != null && selectedCut.endMs != null ? `删除选中 ${((selectedCut.endMs - selectedCut.startMs) / 1000).toFixed(2)}s` : "删除选中区域"}
                </button>
              </div>
              <p>删除后红色区域会从时间线上消失，左右保留段自动紧贴并连续播放；未保存的时间线调整会先自动保存。若覆盖对白或旁白，删除前仍会单独提醒。</p>
              {rangeCutFeedback && <div className={`range-cut-feedback ${rangeCutFeedback.kind}`}>{rangeCutFeedback.text}</div>}
            </div>
          </div>
        )}
      </div>

      <div className="card assembly-ai-card">
        <div className="between">
          <div>
            <h2 style={{ marginBottom: 3 }}>AI 总装导演</h2>
            <div className="hint">描述你看到的问题；若要切掉中间一段，可写“SH003 中间人物转身后停顿太久，只切掉这段、前后保留”，系统会读取真实视频定位边界并保护台词。</div>
          </div>
          <div className="row">
            <label className="keyframe-generation-engine">
              <span>AI 引擎</span>
              <select
                value={directorProfileId}
                disabled={aiBusy}
                onChange={(event) => setDirectorProfileId(event.target.value)}
              >
                <option value="">自动选择（按优先级）</option>
                {allowedDirectorProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                    {profile.label}{!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                  </option>
                ))}
              </select>
            </label>
            {aiBusy && <span className="tag warn">正在逐镜审片并核验应用…</span>}
            {automationMode !== "deepseek" && <button className="primary" disabled={aiBusy || dirty} onClick={() => void runDirector()}>
              {aiBusy ? "全剧审片中…" : "全剧审片并安全应用"}
            </button>}
            {automationMode === "deepseek" && <span className="hint">DeepSeek 模式不使用本机智能体视觉审片；可继续对话分析，或手动精修。</span>}
          </div>
        </div>
        <div className="assembly-ai-quick">
          {[
            "检查所有分镜衔接是否连贯",
            "找出节奏拖沓和精神重复的地方",
            "哪些切点适合硬切，哪些适合短溶解",
            "给我一版优先调整顺序",
          ].map((prompt) => (
            <button key={prompt} className="ghost" disabled={aiBusy} onClick={() => setAiInput(prompt)}>{prompt}</button>
          ))}
        </div>
        <div className="assembly-ai-messages">
          {aiMessages.length === 0 && <div className="empty">还没有对话。先描述一个剪辑问题。</div>}
          {aiMessages.map((message) => (
            <div key={message.id} className={`assembly-ai-message ${message.role}`}>
              <div className="assembly-ai-role">{message.role === "user" ? "你" : "AI 总装导演"}</div>
              <div className="assembly-ai-content">{message.content}</div>
              {message.role === "assistant" && message.payload?.reviewCoverage && (
                <div className="assembly-review-coverage">
                  {([
                    ["continuity", "全镜头连贯性", message.payload.reviewCoverage.continuity],
                    ["pace", "节奏拖沓与精神重复", message.payload.reviewCoverage.paceAndRepetition],
                  ] as const).map(([key, label, check]) => (
                    <div key={key} className={`assembly-review-check ${check.status}`}>
                      <div><strong>{label}</strong><span>{check.status === "passed" ? "已检查 · 通过" : check.status === "issues" ? "已检查 · 发现问题" : "未完整检查"}</span></div>
                      <p>{check.summary || "AI 未提供独立结论"}</p>
                      <small>覆盖 {check.checkedClipCount} 个分镜 · {check.checkedBoundaryCount} 个相邻切点{check.affectedShotCodes.length > 0 ? ` · 涉及 ${check.affectedShotCodes.join("、")}` : ""}</small>
                    </div>
                  ))}
                </div>
              )}
              {message.role === "assistant" && message.payload?.application && (
                <div className="assembly-application-summary">
                  <strong>执行结果</strong>
                  <span>已安全应用 {message.payload.application.appliedCount} 项</span>
                  <span>{message.payload.suggestions.some((item) => item.parameters?.applicationStatus === "regeneration-requested") ? "自动返工建议" : "待处理决策"} {message.payload.application.skippedCount} 项</span>
                  <small>所有改动均已保存，可通过“撤销上次剪辑”恢复。</small>
                </div>
              )}
              {message.role === "assistant" && message.payload?.suggestions?.map((advice, index) => {
                const resolved = resolveAssemblyAdviceClip(clips, advice);
                const target = resolved.ok ? resolved.clip : undefined;
                const parameters = advice.parameters ?? {};
                const canApply = advice.action === "trim" || advice.action === "transition" || advice.action === "speed"
                  || (advice.action === "reorder" && parameters.targetIndex !== undefined)
                  || (advice.action === "remove-range" && parameters.visualStatus === "located" && parameters.sourceStartMs !== undefined && parameters.sourceEndMs !== undefined);
                const confidence = Number(parameters.confidence ?? 0);
                const conflicts = Array.isArray(parameters.speechConflicts)
                  ? parameters.speechConflicts as { speaker?: string; text?: string; startSourceMs?: number; endSourceMs?: number }[]
                  : [];
                const evidence = Array.isArray(parameters.evidence)
                  ? parameters.evidence as { label: string; sourceTimeMs: number; url: string }[]
                  : [];
                const actionLabel = advice.action === "remove-range" ? "中段切除" : advice.action;
                const applicationStatus = String(parameters.applicationStatus ?? "");
                const persistedApplied = applicationStatus === "applied";
                return (
                  <div className="assembly-advice" key={`${message.id}-${index}`}>
                    <div className="between">
                      <strong>{advice.shotCode ?? target?.shotCode ?? "时间线"} · {advice.instruction}</strong>
                      <span className="tag accent">{actionLabel}</span>
                    </div>
                    <div className="hint">{advice.reason}</div>
                    {(applicationStatus === "skipped" || applicationStatus === "pending" || applicationStatus === "regeneration-requested") && (
                      <div className="assembly-advice-skipped"><strong>{applicationStatus === "pending" ? "待处理 · 自动交付已暂停" : applicationStatus === "regeneration-requested" ? "已发起自动重生成 · 请核对最终结果" : "未自动应用"}</strong><span>{String(parameters.applicationReason ?? "未达到自动执行条件")}</span></div>
                    )}
                    {Boolean(parameters.reviewWarning) && <div className="assembly-speech-warning"><strong>自动应用 · 人工验收重点</strong>：{String(parameters.reviewWarning)}</div>}
                    {advice.action === "remove-range" && parameters.visualStatus === "located" && (
                      <div className="assembly-visual-result">
                        <div className="assembly-visual-metrics">
                          <span><b>源视频区间</b> {formatTimecode(Number(parameters.sourceStartMs))}–{formatTimecode(Number(parameters.sourceEndMs))}</span>
                          <span><b>切除</b> {(Number(parameters.removedDurationMs ?? 0) / 1000).toFixed(2)} 秒</span>
                          <span className={confidence >= .82 ? "confidence-high" : "confidence-low"}><b>置信度</b> {Math.round(confidence * 100)}%</span>
                          <span><b>连接</b> 前后硬切</span>
                        </div>
                        {Boolean(parameters.rationale) && <div className="hint">视觉依据：{String(parameters.rationale)}</div>}
                        {conflicts.length > 0 && (
                          <div className="assembly-speech-warning">
                            <strong>语音保护：该区间覆盖 {conflicts.length} 段对白/旁白，应用前必须再次确认</strong>
                            {conflicts.map((item, conflictIndex) => (
                              <div key={conflictIndex}>{item.speaker ?? "角色"}：{item.text || "未命名台词"} · {formatTimecode(Number(item.startSourceMs ?? 0))}–{formatTimecode(Number(item.endSourceMs ?? 0))}</div>
                            ))}
                          </div>
                        )}
                        {evidence.length > 0 && (
                          <div className="assembly-evidence-grid">
                            {evidence.map((frame) => (
                              <button key={`${frame.label}-${frame.sourceTimeMs}`} type="button" onClick={() => {
                                if (!target) return;
                                pendingSeekRef.current = frame.sourceTimeMs;
                                setPlayheadMs(frame.sourceTimeMs);
                                setSelectedId(target.id);
                                if (target.id === selectedId) seekPreview(frame.sourceTimeMs);
                              }}>
                                <img src={frame.url} alt={`${frame.label} ${formatTimecode(frame.sourceTimeMs)}`} loading="lazy" decoding="async" />
                                <span>{frame.label}<small>{formatTimecode(frame.sourceTimeMs)}</small></span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {advice.action === "remove-range" && parameters.visualStatus === "needs-manual" && (
                      <div className="assembly-speech-warning"><strong>未自动执行</strong>：{String(parameters.visualError ?? "视觉证据不足，请人工定位边界")}</div>
                    )}
                    <div className="row" style={{ marginTop: 7 }}>
                      {target && <button className="ghost" onClick={() => setSelectedId(target.id)}>定位片段</button>}
                      {canApply && (
                        appliedAdvice.has(`${message.id}-${index}`) || persistedApplied
                          ? <span className="tag ok">已应用并保存</span>
                          : <button className="primary" disabled={applyingAdvice !== ""}
                              onClick={() => void applyAdvice(advice, `${message.id}-${index}`)}>
                              {applyingAdvice === `${message.id}-${index}` ? "应用中…" : advice.action === "remove-range" ? (conflicts.length > 0 || confidence < .82 ? "复核并切除" : "确认切除中段") : "应用建议"}
                            </button>
                      )}
                      {advice.action === "regenerate" && target && (
                        <a className="assembly-download" href={`#/shot/${target.shotId}`}>回到分镜重生成</a>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="assembly-ai-input">
          <textarea value={aiInput} onChange={(e) => setAiInput(e.target.value)}
            placeholder="例如：SH003 中间人物转身后有一段停顿，请切掉停顿画面，前后内容保留。" rows={3} />
          <button className="primary" disabled={aiBusy || !aiInput.trim()} onClick={() => void sendAi()}>
            {aiBusy ? "分析中…" : "发送给 AI"}
          </button>
        </div>
      </div>

      <div className="card assembly-upscale-card">
        <h2>成片通道</h2>
        <label>总装模式 <select aria-label="总装模式" value={upscale?.mode ?? assembly.deliveryMode}
          disabled={!upscale || upscaleBusy || activeSubtitle || Boolean(activeRender) || dirty || subtitleDirty}
          onChange={event => void changeDeliveryMode(event.target.value as "direct" | "upscale")}>
          <option value="direct" disabled={assembly.sampleVideo}>一站到底 · 正片与片头片尾一起交付</option>
          <option value="upscale">先超分正片 · 上传后正式总装</option>
        </select></label>
        <p className="hint">Seedance 2.5 480P 样片自动使用正片超分通道，自动与人工流程一致。第一步只输出字幕、对白和 BGM 正片；第二步上传超分正片，再加入所选片头片尾。</p>
        {assembly.sampleVideo && upscale?.mode === "direct" && <p className="hint">这是历史一站到底总装；选择“先超分正片”可启用新通道，原文件保留。</p>}
        {upscaleFeedback && <p role="status">{upscaleFeedback}</p>}
        {upscale?.mode === "upscale" && <>
          <p>{upscale.finalReady ? "正式成片已完成，可在下方下载交付文件。" : upscale.upload
            ? subtitle?.status === "running" ? `正式总装进行中 · ${Math.round((subtitle.progress ?? 0) * 100)}%`
              : subtitle?.status === "queued" ? "正式总装已排队。" : "超分正片已保存，可单独生成正式成片。"
            : upscale.feature ? "480P 正片已就绪，等待外部超分后上传。" : "先渲染总装母版，再生成待超分正片。"}</p>
          {(upscale.featureStale || upscale.uploadStale) && <p className="err-box">保存的视频文件不存在或已被替换，请重新上传可用视频；无需重新超分。</p>}
          {upscale.featureConfigStale && <p role="status">点击下载会按当前剪辑、字幕和BGM配置生成完整正片，完成后自动下载。</p>}
          {upscaleBusy && upscale.featureExport?.status === "running" && <p role="status">{upscale.featureExport.phase} · {Math.round(upscale.featureExport.progress*100)}%</p>}
          <div className="row" style={{flexWrap:"wrap",gap:12,alignItems:"center"}}>
            <button className="primary" disabled={upscaleBusy || autoUpscaleBusy || Boolean(autoUpscale?.running) || !autoUpscale?.configured}
              onClick={() => void startAutoUpscale()}>
              {autoUpscale?.running ? "自动超分进行中…" : "一键超分（导出 → 超分 → 回传 → 总装）"}
            </button>
            {!autoUpscale?.configured && <span className="hint">未配置超分命令：在 production.env 设置 KERNEL_UPSCALE_COMMAND（用 {"{input}"}/{"{output}"} 占位）后重启内核</span>}
            {autoUpscale?.running && <span className="hint">后台运行中，完成后自动回传并续跑正式总装</span>}
            {autoUpscale?.run?.status === "failed" && <span className="err-box">超分失败：{autoUpscale.run.error}</span>}
          </div>
          <div className="row" style={{flexWrap:"wrap",gap:12}}>
            <button className="assembly-download" disabled={upscaleBusy || activeSubtitle || recapSaving || bgmBusy || Boolean(busy) || subtitleBusy!==""}
              onClick={()=>void downloadFeature()}>{upscaleBusy ? "正在准备文件…" : "下载待超分正片（原画质母版）"}{upscale.feature ? ` · ${formatDuration(upscale.feature.durationMs)}` : ""}</button>
            <button disabled={upscaleBusy || activeSubtitle || recapSaving || bgmBusy || Boolean(busy) || subtitleBusy!==""}
              onClick={()=>void downloadFeature(true)}>下载兼容预览版（不用于超分）</button>
            <label>上传 720P 超分正片并总装 <input aria-label="上传 720P 超分正片" type="file" accept=".mp4,.mov,.mkv,.webm"
              disabled={!upscale.feature || upscaleBusy || activeSubtitle || dirty || subtitleDirty || recapSaving}
              onChange={event => {const file=event.target.files?.[0]; event.target.value=""; if(file) void uploadUpscaledFeature(file);}} /></label>
            <span className="hint">超分请用原画质母版，不做额外视频压缩。系统播放器不支持时，可下载兼容预览版观看。回传720P后，再加装所选片头片尾。</span>
          </div>
          {upscale.upload && <>
            <p className="hint">已上传：{upscale.upload.fileName} · {upscale.upload.width}×{upscale.upload.height}</p>
            {!upscale.finalReady && subtitle && <button className="primary"
              disabled={subtitleBusy !== "" || activeSubtitle || recapSaving || dirty || subtitleDirty
                || subtitle.status === "paused" || subtitle.status === "cancelled"}
              onClick={() => void renderSubtitles()}>{subtitleBusy === "render" ? "提交中…" : "生成正式成片"}</button>}
            <p className="hint">上传后自动安排所选片头片尾总装；原自动化已暂停或取消时，单独完成总装，保留原运行状态。</p>
          </>}
        </>}
      </div>

      <div className="card assembly-recap-card">
        <div className="assembly-subtitle-head">
          <div>
            <span className="assembly-subtitle-kicker">POST PRODUCTION · RECAP & PREVIEW</span>
            <h2>片头片尾</h2>
            <div className="hint">用上一集／下一集的优选关键帧总图做卡点快闪，配封面过渡和约定 BGM；勾选后烧录字幕成片时会自动拼到最前与最后。</div>
          </div>
        </div>
        <div className="assembly-recap-template">
          <label>全剧包装模板
            <select aria-label="全剧片头片尾模板" value={recapTemplateId}
              disabled={recapLoadedAssembly !== assemblyId || !recapTemplateOwner || recapTemplateBusy || recapRunning || recapBusy !== ""}
              onChange={e => void changeRecapTemplate(e.target.value as RecapTemplateId)}>
              {RECAP_TEMPLATES.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          <div className="hint">{recapTemplateBusy ? "正在保存全剧设置…" : recapTemplate(recapTemplateId).description} 一次选择，整部剧生效；不影响其他剧。</div>
          {recapTemplateId !== "original" && <div className="assembly-recap-style-samples" aria-label="实际转场截帧">
            <div><img loading="lazy" src={`/recap-templates/${recapTemplateId}-recap-v2.webp`} alt="本集正片转场实际截帧" /><small>回顾全程角标 → 分隔转场 → 正片</small></div>
            <div><img loading="lazy" src={`/recap-templates/${recapTemplateId}-preview-v2.webp`} alt="下集预告转场实际截帧" /><small>正片 → 分隔转场 → 预告全程角标</small></div>
          </div>}
          <small className="hint">切换后旧片头片尾标记为需重新生成，不会自动改写已经交付的成片。</small>
        </div>
        {recapFeedback && (
          <div className={`assembly-subtitle-feedback is-${recapFeedback.kind}`} role="status">{recapFeedback.text}</div>
        )}
        {recapSaving && <div className="hint" role="status">正在保存包装设置…请等待保存完成后生成成片。</div>}
        <div className="assembly-recap-grid">
          {(["recap", "preview"] as const).map((kind) => {
            const segment = recapSegments.find((item) => item.kind === kind);
            const label = kind === "recap" ? "前情回顾" : "下集预告";
            const include = kind === "recap" ? recapOptions.includeRecap : recapOptions.includePreview;
            return (
              <div key={kind} className="assembly-recap-item">
                <div className="assembly-recap-item-head">
                  <strong>{label}</strong>
                  {segment && (
                    <span className={`tag ${segment.status === "succeeded" ? "ok" : segment.status === "failed" ? "err" : "warn"}`}>
                      {segment.stale ? "需重新生成" : { draft: "未生成", queued: "排队中", running: "生成中", succeeded: "已就绪", failed: "失败", paused: "随流水线暂停", cancelled: "已取消" }[segment.status]}
                    </span>
                  )}
                </div>
                <div className="hint">
                  {segment
                    ? `取材 ${segment.sourceEpisodeCode} ${segment.sourceEpisodeTitle} · ${segment.cover ? `${segment.cover.source === "poster" ? "正式发行封面" : "首镜优选关键帧封面"}：${segment.cover.fileName} · ` : "当前无可用封面 · "}${segment.frameCount} 张关键帧 · 约 ${(segment.durationMs / 1000).toFixed(1)} 秒`
                    : kind === "recap" ? "还没有生成（取材上一集）" : "还没有生成（取材下一集）"}
                </div>
                <div className="row">
                  <button disabled={recapTemplateBusy || recapBusy !== "" || segment?.status === "running" || segment?.status === "queued"} onClick={() => void generateRecap(kind)}>
                    {recapBusy === kind || segment?.status === "queued" || segment?.status === "running" ? "生成中…" : segment ? "重新生成" : "生成"}
                  </button>
                  {segment?.exists && (
                    <a className="assembly-download" href={`/api/assemblies/${assemblyId}/recaps/${kind}/file`} target="_blank" rel="noreferrer">预览</a>
                  )}
                  <label className="assembly-recap-toggle">
                    <input type="checkbox" checked={include} disabled={!segment?.exists && !include} onChange={(e) => void toggleRecap(kind, e.target.checked)} />
                    加入成片
                  </label>
                </div>
                {segment?.error && <div className="err-box">{segment.error.message}</div>}
                {segment?.sourceIssue && <div className="err-box">{segment.sourceIssue}</div>}
              </div>
            );
          })}
        </div>
        <div className="assembly-recap-bgm">
          <strong>正片 BGM</strong>
          <label className="assembly-recap-toggle">
            <input type="checkbox" checked={recapOptions.includeBgm} disabled={bgmBusy} onChange={(e) => void toggleRecapOption({ includeBgm: e.target.checked })} />
            加入成片
          </label>
          <label className="assembly-recap-toggle">BGM 模式
            <select aria-label="正片 BGM 模式" value={recapOptions.bgmMode} disabled={bgmBusy}
              onChange={e => void toggleRecapOption({bgmMode:e.target.value as "default" | "custom"})}>
              <option value="default">默认 BGM</option>
              <option value="custom">自选 BGM（上传文件）</option>
            </select>
          </label>
          {recapOptions.bgmMode === "custom" && <label className="assembly-recap-toggle">
            {bgmBusy ? "音频校验中…" : "上传 / 替换自选 BGM"}
            <input aria-label="上传自选 BGM" type="file" accept=".mp3,.wav,.m4a,.aac,.ogg,.flac" disabled={bgmBusy}
              onChange={e => { const file=e.target.files?.[0]; e.target.value=""; if(file) void uploadBgm(file); }} />
          </label>}
          <label className="assembly-recap-toggle">音量
            <input aria-label="BGM 音量" type="range" min={-40} max={0} step={1} value={recapOptions.bgmVolumeDb} disabled={!recapOptions.includeBgm} onChange={(e) => void toggleRecapOption({ bgmVolumeDb: Number(e.target.value) })} />
            <span>{recapOptions.bgmVolumeDb} dB</span>
          </label>
          <label className="assembly-recap-toggle">
            <input type="checkbox" checked={recapOptions.bgmDucking} disabled={!recapOptions.includeBgm} onChange={(e) => void toggleRecapOption({ bgmDucking: e.target.checked })} />
            对白自动让路（ducking）
          </label>
          <span className="hint">{recapOptions.bgmMode === "custom"
            ? `自选文件：${bgmInfo?.customFileName ?? "尚未上传"}；不会自动回退到默认 BGM`
            : `默认文件：${bgmInfo?.defaultFileName ?? (bgmInfo?.expectedDefaultName ?? "BGM1/BGM2") + "（缺失）"}；单数集用 BGM1、双数集用 BGM2`}</span>
          <span className="hint">音量调整后自动记住，新建总装会沿用最近设置。</span>
          <span className="hint">默认 BGM 文件夹：{bgmInfo?.defaultDirectory ?? "加载中…"}</span>
          <span className="hint">MP3 / WAV / M4A / AAC / OGG / FLAC，最大 100MB；自动循环到正片长度并淡出，前情回顾与下集预告保留各自配乐。</span>
          {(recapOptions.bgmMode === "custom" ? bgmInfo?.customAvailable : bgmInfo?.defaultFileName) &&
            <audio aria-label="试听正片 BGM" controls preload="none" key={recapOptions.bgmMode + bgmInfo?.activeFileName}
              src={mediaUrl(`/api/assemblies/${assemblyId}/bgm/file?mode=${recapOptions.bgmMode}`)} />}
          {recapOptions.includeBgm && bgmInfo && !bgmInfo.available && <span className="err-box">当前 BGM 文件未就绪，请上传自选文件或补齐默认文件后再合成。</span>}
        </div>
      </div>

      <div className="card assembly-subtitle-card">
        <div className="assembly-subtitle-head">
          <div>
            <span className="assembly-subtitle-kicker">POST PRODUCTION · SUBTITLES</span>
            <h2>字幕制作</h2>
            <div className="hint">整片渲染完成后，自动识别音轨中的实际开口和结束时间，校准对白及旁白字幕。保留文字、拆分和样式；无法可靠匹配的条目保留原时间并提示核对。</div>
          </div>
          <div className="assembly-subtitle-actions">
            {subtitle && <span className={`tag ${subtitle.status === "succeeded" ? "ok" : subtitle.status === "failed" ? "err" : "warn"}`}>{subtitleStatusLabel(subtitle.status,subtitle.outputRole)}</span>}
            <button disabled={subtitleBusy !== "" || activeSubtitle || !assembly.renders.some((item) => item.status === "succeeded")} onClick={() => void generateSubtitles()}>
              {subtitleBusy === "generate" ? "生成中…" : subtitle ? "重新生成底稿" : "生成字幕底稿"}
            </button>
            {subtitle && <button disabled={subtitleBusy !== "" || activeSubtitle || !subtitleDirty} onClick={() => void saveSubtitles()}>{subtitleBusy === "save" ? "保存中…" : "保存字幕"}</button>}
            {subtitle && <button disabled={subtitleBusy!=="" || activeSubtitle || ["queued","running"].includes(subtitle.alignment?.status??"")} onClick={()=>void alignSubtitleTimes()}>
              {subtitleBusy==="align"?"提交中…":"按声音校准时间"}
            </button>}
            {subtitle && <button className="primary" disabled={subtitleBusy !== "" || activeSubtitle || recapSaving || (!upscale?.upload && subtitleCues.every((cue) => !cue.text.trim() && !(cue.kind === "character" && cue.speaker.trim())))} onClick={() => void renderSubtitles()}>
              {subtitleBusy === "render" ? "提交中…" : subtitle.status === "running" ? `合成中 ${Math.round((subtitle.progress ?? 0) * 100)}%` : upscale?.mode === "upscale" ? upscale.upload ? "生成正式成片" : "生成待超分正片" : "生成字幕版成片"}
            </button>}
          </div>
        </div>

        {subtitleFeedback && (
          <div className={`assembly-subtitle-feedback is-${subtitleFeedback.kind}`} role="status">
            {subtitleFeedback.text}
          </div>
        )}

        {!assembly.renders.some((item) => item.status === "succeeded") && <div className="assembly-subtitle-empty">请先完成一次无字幕总装成片渲染。</div>}
        {subtitle?.sourceRenderRepairable && <div className="assembly-subtitle-source-note">点击“生成字幕版成片”会保留当前已调整的字幕，并自动烧录到最新的无字幕母版。</div>}
        {subtitle?.status === "succeeded" && subtitle.renderStale && <div className="assembly-subtitle-source-note">字幕、包装或源文件已变化，历史成片保留但不作为当前成果。请生成当前版本字幕成片；自动流程会从对应合成检查点接回。</div>}
        {subtitle?.error && <div className="err-box">{subtitle.error.message}</div>}
        {subtitle?.alignment && <div className="assembly-subtitle-source-note" role="status">
          {["queued","running"].includes(subtitle.alignment.status)
            ? `${subtitle.alignment.phase??"等待实际语音校准"} · ${Math.round(subtitle.alignment.progress*100)}%（本集字幕烧录将等待校准）`
            : subtitle.alignment.status==="failed" ? `语音校准未完成：${subtitle.alignment.error?.message??"请点击按声音校准时间重试"}`
            : subtitle.alignment.status==="superseded" ? "字幕或源视频已修改，可按最新内容重新校准时间。"
            : `已按实际声音校准 ${subtitle.alignment.matched}/${subtitle.alignment.total} 条对白和旁白。`}
          {subtitle.alignment.unresolved.length>0 && <details><summary>{subtitle.alignment.unresolved.length} 条需要核对，已保留原时间</summary>
            {subtitle.alignment.unresolved.map(item=>{const cue=subtitleCues.find(c=>c.id===item.cueId);return <p key={item.cueId}>
              <button className="ghost" onClick={()=>{setSelectedSubtitleCueId(item.cueId);if(cue)seekAssemblyTimeline(cue.startMs);}}>预览 {cue?.shotCode??"字幕"}</button> {cue?.text}：{item.reason}
            </p>;})}
          </details>}
          {subtitleDirty && <div>当前有未保存修改，后台校准结果不会覆盖正在编辑的内容。</div>}
        </div>}
        {activeSubtitle && (
          <div className="assembly-subtitle-rendering">
            <div><span style={{ width: `${Math.max(2, Math.round((subtitle?.progress ?? 0) * 100))}%` }} /></div>
            <small>{subtitle?.status === "queued" ? "等待字幕渲染器" : `正在烧录字幕 ${Math.round((subtitle?.progress ?? 0) * 100)}%`}</small>
          </div>
        )}

        {subtitle && (
          <>
            <div className="assembly-character-labels">
              <div className="assembly-character-labels-head">
                <div>
                  <strong>人物标注</strong>
                  <small>每集首次出场显示「姓名 + 职务」名片；职务可留空。人物设置在本剧各集共用，应用只更新当前集。</small>
                </div>
                <div className="row">
                  <button disabled={labelBusy !== ""} onClick={() => void ensureCharacterLabels()}>
                    {labelBusy === "ensure" ? "补齐中…" : "从角色圣经补齐"}
                  </button>
                  <button disabled={labelBusy !== ""} onClick={() => setLabelAddOpen(open => !open)}>新增人物</button>
                  <button disabled={labelBusy !== "" || labelNeedsReview || missingLabelDraftIds.size > 0} onClick={() => void saveCharacterLabels()}>
                    {labelBusy === "save" ? labelSaveCount === null ? "核对修改中…" : `正在保存 ${labelSaveCount} 条修改…` : "保存标注"}
                  </button>
                  <button className="primary" disabled={labelBusy !== "" || activeSubtitle || labelNeedsReview || missingLabelDraftIds.size > 0} onClick={() => void applyCharacterLabels()}>
                    {labelBusy === "apply" ? labelSaveCount === null ? "应用中…" : `正在保存 ${labelSaveCount} 条修改…` : "应用到字幕"}
                  </button>
                  {(labelNeedsReview || missingLabelDraftIds.size > 0) && <button disabled={labelBusy !== ""} onClick={() => void checkCharacterLabelSave()}>
                    {labelBusy === "check" ? "核对中…" : "核对已保存版本"}
                  </button>}
                </div>
              </div>
              <small className="assembly-character-label-help">新名片按分镜默认定位；再次应用只更新文字和样式，保留已调整的字幕时间。可在下方字幕列表调整起止时间；上方显示秒数用于首次新增。请在下载480P待超分正片前应用并重新生成；已回传720P正片的最终拼接沿用其画面。</small>
              <div className="assembly-ancient-style-samples">
                {ANCIENT_CHARACTER_STYLE_IDS.map(styleId => {
                  const sample = characterLabels.find(label => label.enabled) ?? characterLabels[0];
                  return <div key={styleId} className="assembly-ancient-style-sample">
                    <strong>{ANCIENT_CHARACTER_THEMES[styleId].label}</strong>
                    <div className="assembly-ancient-style-art"><CharacterLabelCard styleId={styleId} name={sample?.characterName || "人物姓名"}
                      subtitle={sample?.subtitle || (sample ? "" : "职务或身份")} canvasWidth={832} canvasHeight={1112} /></div>
                    <small>{ANCIENT_CHARACTER_THEMES[styleId].description}</small>
                    <button disabled={labelBusy !== "" || characterLabels.length === 0} onClick={() => applyAncientLabelStyle(styleId)}>整组使用{ANCIENT_CHARACTER_THEMES[styleId].label}</button>
                  </div>;
                })}
              </div>
              {labelAddOpen && <div className="assembly-character-label-add">
                <input aria-label="新增人物姓名" placeholder="姓名（与分镜中的人物名称一致）" maxLength={40} value={labelNewName} disabled={labelBusy !== ""} onChange={e => setLabelNewName(e.target.value)} />
                <input aria-label="新增人物职务" placeholder="职务或一句话简介（可留空）" maxLength={60} value={labelNewSubtitle} disabled={labelBusy !== ""} onChange={e => setLabelNewSubtitle(e.target.value)} />
                <button disabled={labelBusy !== "" || !labelNewName.trim()} onClick={() => void addCharacterLabel()}>{labelBusy === "add" ? "新增中…" : "添加人物"}</button>
                <button disabled={labelBusy !== ""} onClick={() => setLabelAddOpen(false)}>取消</button>
              </div>}
              {labelFeedback && (
                <div className={`assembly-subtitle-feedback is-${labelFeedback.kind}`} role="status">{labelFeedback.text}</div>
              )}
              {characterLabels.length === 0 && (
                <div className="assembly-subtitle-empty">还没有人物标注。点「从角色圣经补齐」读取当前剧的角色资料，或点「新增人物」手动添加。</div>
              )}
              {characterLabels.length > 0 && (
                <div className="assembly-character-label-list">
                  {characterLabels.map((label) => (
                    <div key={label.id} className="assembly-character-label-row">
                      <label className="assembly-character-label-toggle">
                        <input type="checkbox" checked={label.enabled} onChange={(e) => patchCharacterLabel(label.id, { enabled: e.target.checked })} />
                        <input aria-label="人物姓名" maxLength={40} value={label.characterName} onChange={e => patchCharacterLabel(label.id, { characterName: e.target.value })} />
                      </label>
                      <input aria-label={`${label.characterName}的职务`} maxLength={60} value={label.subtitle} placeholder="职务或一句话简介" onChange={(e) => patchCharacterLabel(label.id, { subtitle: e.target.value })} />
                      <select aria-label={`${label.characterName}的名片样式`} value={label.styleId} onChange={(e) => patchCharacterLabel(label.id, { styleId: e.target.value as CharacterLabel["styleId"] })}>
                        <option value="card-dark">深色胶囊</option>
                        <option value="clean-white">简约白字</option>
                        <option value="gold-title">金边标题</option>
                        <option value="tech-cyan">科技青</option>
                        <option value="ink-scroll">宣纸墨韵</option>
                        <option value="imperial-gold">墨金诏令</option>
                      </select>
                      <select aria-label={`${label.characterName}的名片位置`} value={label.anchor} onChange={(e) => patchCharacterLabel(label.id, { anchor: e.target.value as CharacterLabel["anchor"] })}>
                        <option value="bottom-left">左下</option>
                        <option value="bottom-center">中下</option>
                        <option value="bottom-right">右下</option>
                        <option value="middle-left">左中</option>
                        <option value="middle-center">居中</option>
                        <option value="middle-right">右中</option>
                        <option value="top-left">左上</option>
                        <option value="top-center">中上</option>
                        <option value="top-right">右上</option>
                      </select>
                      <label className="assembly-character-label-duration">显示秒数<input aria-label={`${label.characterName}的显示秒数`} type="number" min={0.8} max={12} step={0.2} value={label.holdMs / 1000} onChange={(e) => patchCharacterLabel(label.id, { holdMs: Number(e.target.value) * 1000 })} /></label>
                      {missingLabelDraftIds.has(label.id)
                        ? <div role="status"><small>此标注已被其他操作删除，当前仅保留本地草稿。</small>
                          <button disabled={labelBusy !== ""} onClick={() => discardDeletedLabelDraft(label.id)}>舍弃此草稿</button></div>
                        : <button disabled={labelBusy !== ""} onClick={() => void removeCharacterLabel(label.id)}>删除标注</button>}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="assembly-subtitle-toolbar">
              <div className="assembly-subtitle-metrics">
                <span><strong>{subtitleCues.length}</strong> 条字幕</span>
                <span><strong>{subtitleCues.filter((cue) => cue.kind === "dialogue").length}</strong> 条对白</span>
                <span><strong>{subtitleCues.filter((cue) => cue.kind === "narration").length}</strong> 条旁白</span>
                <span>{subtitle.alignmentMode === "speech-aligned" ? "语音校准" : "结构化时间轴"}</span>
              </div>
              <div className="row">
                {subtitle.files.srt && <a className="assembly-download" href={`/api/assembly-subtitles/${subtitle.id}/file?kind=srt`} download
                  title={isLocalDownloadOrigin() ? undefined : "仅限本机直连下载"}
                  onClick={(event) => { if (!isLocalDownloadOrigin()) { event.preventDefault(); window.alert(LOCAL_DOWNLOAD_HINT); } }}>下载 SRT</a>}
                {subtitle.files.ass && <a className="assembly-download" href={`/api/assembly-subtitles/${subtitle.id}/file?kind=ass`} download
                  title={isLocalDownloadOrigin() ? undefined : "仅限本机直连下载"}
                  onClick={(event) => { if (!isLocalDownloadOrigin()) { event.preventDefault(); window.alert(LOCAL_DOWNLOAD_HINT); } }}>下载 ASS</a>}
                <button type="button" onClick={addSubtitleCue} disabled={activeSubtitle}>新增字幕</button>
              </div>
            </div>

            <p className="hint">点击字幕可选中；新增字幕会插在选中行下方。“拆分”会将文字和原时间段各分成两半，拆分后可继续调整。</p>
            <div className="assembly-subtitle-layout">
              <div className="assembly-subtitle-cues">
                {subtitleCues.length === 0 && <div className="empty">当前没有字幕。可以新增字幕，或者先回到分镜补齐对白与旁白。</div>}
                {subtitleCues.map((cue, index) => (
                  <div className={`assembly-subtitle-cue ${cue.kind}${activeSubtitleCues.some((item) => item.id === cue.id) ? " active-preview" : ""}${selectedSubtitleCueId === cue.id ? " selected" : ""}`} key={cue.id}
                    ref={element => { if (element) subtitleCueElements.current.set(cue.id, element); else subtitleCueElements.current.delete(cue.id); }}
                    role="group" aria-label={`第 ${index + 1} 条字幕`} tabIndex={0}
                    onClickCapture={() => setSelectedSubtitleCueId(cue.id)} onFocusCapture={() => setSelectedSubtitleCueId(cue.id)}>
                    <span className="assembly-subtitle-index">{String(index + 1).padStart(2, "0")}</span>
                    <select value={cue.kind} disabled={activeSubtitle} onChange={(event) => updateSubtitleCue(cue.id, { kind: event.target.value as "dialogue" | "narration", speaker: event.target.value === "narration" ? "旁白" : cue.speaker })}>
                      <option value="dialogue">对白</option>
                      <option value="narration">旁白</option>
                    </select>
                    <input className="assembly-subtitle-speaker" value={cue.speaker} disabled={activeSubtitle || cue.kind === "narration"} placeholder="说话人" onChange={(event) => updateSubtitleCue(cue.id, { speaker: event.target.value })} />
                    <textarea value={cue.text} disabled={activeSubtitle} rows={2} placeholder="字幕文字" onChange={(event) => updateSubtitleCue(cue.id, { text: event.target.value })} />
                    <div className="assembly-subtitle-time">
                      <label>开始<input type="number" min={0} step={0.1} disabled={activeSubtitle} value={(cue.startMs / 1000).toFixed(1)} onChange={(event) => updateSubtitleCue(cue.id, { startMs: Math.max(0, Math.round(Number(event.target.value) * 1000)) })} /></label>
                      <label>结束<input type="number" min={0.3} step={0.1} disabled={activeSubtitle} value={(cue.endMs / 1000).toFixed(1)} onChange={(event) => updateSubtitleCue(cue.id, { endMs: Math.max(cue.startMs + 300, Math.round(Number(event.target.value) * 1000)) })} /></label>
                      <span>{cue.shotCode || "手动"}</span>
                    </div>
                    <div className="assembly-subtitle-cue-actions">
                      <button type="button" onClick={() => { setSubtitlePreviewEnabled(true); seekAssemblyTimeline(cue.startMs + 30); }}>预览</button>
                      <button type="button" disabled={activeSubtitle || !canSplitSubtitleCue(cue)} title="将文字和时间各分成两半；需至少两个字符，且时长不少于 0.6 秒" onClick={() => splitSelectedSubtitleCue(cue)}>拆分</button>
                      <button className="assembly-subtitle-delete" type="button" disabled={activeSubtitle} onClick={() => deleteSubtitleCue(cue.id)}>删除</button>
                    </div>
                  </div>
                ))}
              </div>

              <aside className="assembly-subtitle-style">
                <h3>字幕样式</h3>
                <div className="assembly-subtitle-preview" style={{
                  color: subtitleStyle.primaryColor,
                  fontFamily: subtitleStyle.fontName,
                  fontSize: `${Math.max(18, Math.min(32, subtitleStyle.fontSize * .58))}px`,
                  textShadow: `0 1px ${subtitleStyle.outlineWidth}px ${subtitleStyle.outlineColor}, 0 1px ${subtitleStyle.outlineWidth * 1.8}px ${subtitleStyle.outlineColor}`,
                }}>
                  {subtitleStyle.showSpeaker ? "林见星：石砾，带人去找材料。" : "石砾，带人去找材料。"}
                </div>
                <label>字体<input value={subtitleStyle.fontName} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, fontName: event.target.value })); setSubtitleDirty(true); }} /></label>
                <div className="assembly-subtitle-style-grid">
                  <label>字号<input type="number" min={18} max={96} value={subtitleStyle.fontSize} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, fontSize: Number(event.target.value) })); setSubtitleDirty(true); }} /></label>
                  <label>底部边距<input type="number" min={20} max={500} value={subtitleStyle.marginBottom} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, marginBottom: Number(event.target.value) })); setSubtitleDirty(true); }} /></label>
                  <label>每行字数<input type="number" min={8} max={30} value={subtitleStyle.maxCharsPerLine} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, maxCharsPerLine: Number(event.target.value) })); setSubtitleDirty(true); }} /></label>
                  <label>描边<input type="number" min={0} max={8} step={0.5} value={subtitleStyle.outlineWidth} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, outlineWidth: Number(event.target.value) })); setSubtitleDirty(true); }} /></label>
                  <label>对白颜色<input type="color" value={subtitleStyle.primaryColor} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, primaryColor: event.target.value.toUpperCase() })); setSubtitleDirty(true); }} /></label>
                  <label>旁白颜色<input type="color" value={subtitleStyle.narrationColor} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, narrationColor: event.target.value.toUpperCase() })); setSubtitleDirty(true); }} /></label>
                </div>
                <label className="assembly-subtitle-check"><input type="checkbox" checked={subtitleStyle.showSpeaker} disabled={activeSubtitle} onChange={(event) => { setSubtitleStyle((current) => ({ ...current, showSpeaker: event.target.checked })); setSubtitleDirty(true); }} />字幕中显示说话人</label>
                <p className="hint">默认按 3:4 漫剧安全区设置，两行字幕、每行约 16 个汉字；旁白使用暖色区分。</p>
              </aside>
            </div>

          </>
        )}
      </div>

      <div className="card">
        <h2>成片列表</h2>
        <p className="hint">新生成的成片保留原镜头画质，不为减小文件而压缩画面，也不缩小原镜头分辨率。剪辑、字幕与转场采用无损画面输出，文件可能较大。</p>
        {assembly.renders.length === 0 && !subtitle?.files.video && <div className="hint">还没有渲染记录。</div>}
        {subtitle && (subtitle.files.video || ["queued", "running", "failed", "paused", "cancelled"].includes(subtitle.status)) && (
          <div className="job assembly-output-row subtitle" key={`subtitle-${subtitle.id}`}>
            <div className="assembly-output-main">
              <div className="assembly-output-head">
                <span className={`tag ${subtitle.status === "succeeded" ? "ok" : subtitle.status === "failed" ? "err" : "warn"}`}>{statusLabel(subtitle.status)}</span>
                <span className="tag accent">{subtitle.outputRole === "feature" ? "待超分正片 · 非正式交付" : "正式字幕成片"}</span>
                <span>{formatSystemDateTime(subtitle.finishedAt ?? subtitle.createdAt)}</span>
                {subtitle.progress != null && subtitle.status === "running" && ` · ${Math.round(subtitle.progress * 100)}%`}
              </div>
              <strong className="assembly-output-filename" title={subtitle.fileName ?? undefined}>
                {subtitle.fileName ?? "字幕版 · 文件生成中"}
              </strong>
              {subtitle.error && <span className="err-text">{subtitle.error.message}</span>}
            </div>
            {subtitle.status === "succeeded" && subtitle.files.video && (
              <span className="row">
                <a className="assembly-download" href={`/api/assembly-subtitles/${subtitle.id}/file?kind=video`} target="_blank" rel="noreferrer">打开成片</a>
                <a className="assembly-download" href={`/api/assembly-subtitles/${subtitle.id}/file?kind=video&download=1`} download
                  title={isLocalDownloadOrigin() ? undefined : "仅限本机直连下载"}
                  onClick={(event) => { if (!isLocalDownloadOrigin()) { event.preventDefault(); window.alert(LOCAL_DOWNLOAD_HINT); } }}>下载</a>
              </span>
            )}
          </div>
        )}
        {assembly.renders.map((render) => (
          <div className="job assembly-output-row" key={render.id}>
            <div className="assembly-output-main">
              <div className="assembly-output-head">
                <span className={`tag ${render.status === "succeeded" ? "ok" : render.status === "failed" ? "err" : "warn"}`}>{statusLabel(render.status)}</span>
                <span className="tag">无字幕母版</span>
                <span>{formatSystemDateTime(render.finishedAt ?? render.createdAt)}</span>
                {render.progress != null && render.status === "running" && ` · ${Math.round(render.progress * 100)}%`}
              </div>
              <strong className="assembly-output-filename" title={render.fileName ?? undefined}>
                {render.fileName ?? "无字幕母版 · 文件生成中"}
              </strong>
              {render.error && <span className="err-text">{render.error.message}</span>}
            </div>
            {render.status === "succeeded" && (
              <span className="row">
                <a className="assembly-download" href={mediaUrl(`/api/assembly-renders/${render.id}/file`)} target="_blank" rel="noreferrer">打开成片</a>
                <a className="assembly-download" href={`/api/assembly-renders/${render.id}/file?download=1`} download
                  title={isLocalDownloadOrigin() ? undefined : "仅限本机直连下载"}
                  onClick={(event) => { if (!isLocalDownloadOrigin()) { event.preventDefault(); window.alert(LOCAL_DOWNLOAD_HINT); } }}>下载</a>
              </span>
            )}
          </div>
        ))}
        {assembly.renders.find((render) => render.status === "succeeded") && (
          <video style={{ marginTop: 12, width: "100%", maxHeight: 520 }} controls
            src={mediaUrl(`/api/assembly-renders/${assembly.renders.find((render) => render.status === "succeeded")!.id}/file`)} preload="metadata" />
        )}
      </div>
    </>
  );
}
