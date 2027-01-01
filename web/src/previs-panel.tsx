import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { api, type AssemblyPrevisReview, type BlindAudienceReview, type CausalityNode, type EpisodeCausalityState, type Profile } from "./api.ts";
import { DEFAULT_EPISODE_PACING } from "../../src/shared/episode-pacing.ts";
import { activePanelAt, protectionZoneAt, resolveAnimaticFrame } from "../../src/shared/previs-playback.ts";
import type { PrevisAnimatic, PrevisCanvasNode, PrevisManualState } from "../../src/shared/previs-model.ts";
import { ErrorLine } from "./app-shared.tsx";
import "./previs-panel.css";

export const PREVIS_UPDATE_EVENT = "starforge:previs-update";
type PrevisUpdateSource = "causality" | "previs" | "blind";
type PrevisUpdateDetail = { episodeId?: string; source?: string };

function emitPrevisUpdate(episodeId: string, source: PrevisUpdateSource) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("starforge:previs-update", { detail: { episodeId, source } }));
}

/** 只响应同一集的更新事件，避免不同剧集之间互相刷新或串状态。 */
function usePrevisUpdate(episodeId: string, source: PrevisUpdateSource, handler: () => void) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (typeof window === "undefined") return;
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<PrevisUpdateDetail | string | undefined>).detail;
      const eventEpisodeId = typeof detail === "string" ? detail : detail?.episodeId;
      if (!eventEpisodeId || eventEpisodeId !== episodeId) return;
      if (detail && typeof detail === "object" && detail.source === source) return;
      handlerRef.current();
    };
    window.addEventListener("starforge:previs-update", listener);
    return () => window.removeEventListener("starforge:previs-update", listener);
  }, [episodeId, source]);
}

function useRemote<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadedSignature, setLoadedSignature] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const run = useCallback(load, deps);
  const depsSignature = useMemo(
    () => deps.map((dep) => typeof dep === "object" && dep !== null ? JSON.stringify(dep) : String(dep)).join("¦"),
    deps,
  );
  const reload = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const signature = depsSignature;
    setLoading(true);
    try {
      const next = await run();
      if (requestId === requestIdRef.current) {
        setData(next);
        setLoadedSignature(signature);
        setError("");
      }
      return next;
    } catch (cause) {
      if (requestId === requestIdRef.current) setError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, depsSignature]);
  useEffect(() => {
    setData(null);
    setLoadedSignature(null);
    setError("");
    setLoading(true);
    void reload().catch(() => {});
    return () => { requestIdRef.current += 1; };
  }, [reload]);
  // 依赖（集数/模式等）切换的瞬间就隐藏旧数据，不等新请求返回。
  const visibleData = loadedSignature === depsSignature ? data : null;
  return { data: visibleData, setData, error, loading, reload };
}

const CAUSALITY_KIND_LABEL: Record<string, string> = {
  goal: "目标", obstacle: "阻碍", trigger: "触发", decision: "决定", reaction: "反应",
  outcome: "结果", fact: "事实", suspense: "有意悬念",
};
const CAUSALITY_KIND_OPTIONS: Array<[CausalityNode["kind"], string]> = [
  ["goal", "人物目标"], ["obstacle", "阻碍"], ["trigger", "触发"], ["decision", "决定"],
  ["reaction", "可见反应"], ["outcome", "结果"], ["fact", "事实"], ["suspense", "有意悬念"],
];
const NODE_TYPE_LABEL: Record<string, string> = {
  scene: "场次", shot: "分镜", causality: "因果节点", asset: "资产素材", timeline: "时间线",
};
const EDGE_KIND_LABEL: Record<string, string> = {
  "scene-shot": "场次包含", "shot-causality": "镜头因果证据", "causality-dependency": "前置因果",
  "shot-asset": "镜头关联素材", "timeline-shot": "时间线镜头", manual: "人工关系",
};
const RISK_KIND_LABEL: Record<string, string> = {
  causality: "因果缺口", character: "人物承接", prop: "道具承接", action: "动作承接",
  "ambient-audio": "环境音衔接", "state-anomaly": "状态异常", "missing-keyframe": "缺少优选关键帧",
  stale: "画布人工编辑过期", "manual-link": "人工关系失效", protection: "保护区",
};
const DIFF_KIND_LABEL: Record<string, string> = {
  added: "新增", removed: "移除", changed: "修改", reordered: "顺序变化",
};
const AUDIBLE_KIND_LABEL: Record<string, string> = {
  dialogue: "对白", narration: "旁白", subtitle: "字幕", sfx: "音效",
};
const NODE_SUBLABEL_TOKEN_LABEL: Record<string, string> = {
  image: "图片", video: "视频", character: "人物", location: "场景", prop: "道具",
  keyframe: "关键帧", ok: "正常", warning: "警告", error: "错误", missing: "缺失",
};
const DETAIL_KEY_LABEL: Record<string, string> = {
  shotId: "分镜标识", durationMs: "时长（毫秒）", hasKeyframe: "已有优选关键帧", hasVideo: "已有成片视频",
  kind: "节点类型", character: "人物", cues: "镜头证据", prerequisites: "前置节点",
  intentionalSuspense: "有意悬念", suspenseReason: "留白理由", derived: "自动派生",
  verification: "确认状态", evidence: "声画证据", autoEvidence: "自动证据", note: "备注",
  sourceQuote: "原剧本依据", shotCodes: "镜头列表", itemId: "素材条目标识", totalMs: "总时长（毫秒）",
};

function detailValueLabel(key: string, value: unknown): string {
  if (key === "kind" && typeof value === "string") return CAUSALITY_KIND_LABEL[value] ?? value;
  if (key === "verification" && typeof value === "string") return value === "confirmed" ? "已确认" : "待人工确认";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) return value.join("、") || "无";
    return `${value.length} 条`;
  }
  if (value === null || value === undefined || value === "") return "无";
  if (typeof value === "object") return "（复杂内容，已省略）";
  return String(value);
}

function localizeNodeSublabel(node: PrevisCanvasNode): string {
  const sublabel = node.sublabel ?? "";
  if (!sublabel) return "";
  return sublabel.split(" · ").map((part) => {
    const translated = NODE_SUBLABEL_TOKEN_LABEL[part.trim().toLowerCase()];
    return translated ?? part;
  }).join(" · ");
}

function monotonicNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now();
  return Date.now();
}

type LocalSpeechService = {
  available: boolean;
  reason: string;
  localVoices: () => SpeechSynthesisVoice[];
  speak: (text: string, voice: SpeechSynthesisVoice) => void;
  cancel: () => void;
};

function isLocalChineseVoice(voice: SpeechSynthesisVoice): boolean {
  if (!voice || voice.localService !== true) return false;
  const lang = String(voice.lang ?? "").trim().toLowerCase().replace(/_/g, "-");
  return lang === "zh" || lang.startsWith("zh-") || lang === "cmn" || lang.startsWith("cmn-");
}

function pickLocalChineseVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const localVoices = voices.filter(isLocalChineseVoice);
  if (localVoices.length === 0) return null;
  const normalized = (voice: SpeechSynthesisVoice) => String(voice.lang ?? "").trim().toLowerCase().replace(/_/g, "-");
  return localVoices.find((voice) => normalized(voice) === "zh-cn" || normalized(voice).startsWith("zh-hans") || normalized(voice) === "zh")
    ?? localVoices[0]!;
}

/** 浏览器本地临时语音只使用本机中文声音，不调用外部/付费服务，也不上传任何音频。 */
function localService(): LocalSpeechService {
  const syntheticWindow = typeof window !== "undefined" ? window : undefined;
  const synth = syntheticWindow?.speechSynthesis;
  if (!syntheticWindow || !synth || typeof SpeechSynthesisUtterance === "undefined") {
    return {
      available: false,
      reason: "当前环境不支持本机语音，请选择本地参考音轨播放。",
      localVoices: () => [],
      speak: () => {},
      cancel: () => {},
    };
  }
  const localVoices = () => synth.getVoices().filter(isLocalChineseVoice);
  const voices = localVoices();
  return {
    available: voices.length > 0,
    reason: voices.length > 0 ? "" : "未找到本机中文声音，请选择本地参考音轨播放。",
    localVoices,
    speak: (text: string, voice: SpeechSynthesisVoice) => {
      if (!voice || !isLocalChineseVoice(voice)) return;
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = String(voice.lang || "zh-CN");
      utterance.voice = voice;
      synth.speak(utterance);
    },
    cancel: () => synth.cancel(),
  };
}

type CueDraft = { shotCode: string; startSec: string; endSec: string; evidence: string };
type NodeDraft = {
  id: string;
  kind: CausalityNode["kind"];
  summary: string;
  sourceQuote: string;
  character: string;
  sceneId: string;
  sceneTitle: string;
  sceneSummary: string;
  prerequisites: string[];
  cues: CueDraft[];
  intentionalSuspense: boolean;
  suspenseReason: string;
};
type CausalitySceneLike = { id: string; title: string; summary: string };

function cueToDraft(cue: CausalityNode["cues"][number]): CueDraft {
  return {
    shotCode: cue.shotCode,
    startSec: cue.startSec !== undefined ? String(cue.startSec) : "",
    endSec: cue.endSec !== undefined ? String(cue.endSec) : "",
    evidence: cue.evidence,
  };
}

function draftCueToCue(cue: CueDraft): CausalityNode["cues"][number] | null {
  const shotCode = cue.shotCode.trim();
  if (!shotCode) return null;
  const startText = cue.startSec.trim();
  const endText = cue.endSec.trim();
  const start = startText === "" ? undefined : Number(startText);
  const end = endText === "" ? undefined : Number(endText);
  return {
    shotCode,
    ...(start !== undefined && Number.isFinite(start) ? { startSec: start } : {}),
    ...(end !== undefined && Number.isFinite(end) ? { endSec: end } : {}),
    evidence: cue.evidence.trim(),
  };
}

function nodeDraftFromNode(node: CausalityNode, scenes: CausalitySceneLike[]): NodeDraft {
  const scene = node.sceneId ? scenes.find((item) => item.id === node.sceneId) : undefined;
  return {
    id: node.id,
    kind: node.kind,
    summary: node.summary,
    sourceQuote: node.sourceQuote ?? "",
    character: node.character ?? "",
    sceneId: node.sceneId ?? "",
    sceneTitle: scene?.title ?? "",
    sceneSummary: scene?.summary ?? "",
    prerequisites: [...node.prerequisites],
    cues: node.cues.map(cueToDraft),
    intentionalSuspense: Boolean(node.intentionalSuspense),
    suspenseReason: node.suspenseReason ?? "",
  };
}

function draftToNodePatch(draft: NodeDraft): Partial<CausalityNode> & { id: string } {
  const cues = draft.cues.map(draftCueToCue).filter((cue): cue is CausalityNode["cues"][number] => cue !== null);
  return {
    id: draft.id,
    kind: draft.kind,
    summary: draft.summary.trim(),
    sourceQuote: draft.sourceQuote.trim(),
    character: draft.character.trim(),
    sceneId: draft.sceneId,
    cues,
    prerequisites: draft.prerequisites.filter((id) => id && id !== draft.id),
    intentionalSuspense: draft.intentionalSuspense || draft.kind === "suspense",
    suspenseReason: draft.suspenseReason.trim(),
  };
}

export function causalityStatusText(state: Pick<EpisodeCausalityState, "status" | "derived" | "stale">): string {
  if (state.stale || state.status === "stale") return "版本已失效";
  if (state.status === "confirmed") return "已确认";
  if (state.derived) return "自动派生 · 待核对";
  return "待核对";
}

export function describeCausalityPendingReasons(state: EpisodeCausalityState): string[] {
  const reasons: string[] = [];
  if (state.stale) reasons.push(...(state.staleReasons.length > 0 ? state.staleReasons : ["因果计划版本已失效，需要重新核对"]));
  if (state.derived || state.plan.derived) reasons.push("当前计划仍标记为自动派生；请先保存一次人工局部修订，再进行确认");
  if (state.plan.needsReview) reasons.push("计划仍标记为待复核，尚未完成人工核对");
  const pendingNodes = state.plan.nodes.filter((node) => node.derived || (node.verification !== undefined && node.verification !== "confirmed"));
  if (pendingNodes.length > 0) {
    reasons.push(`仍有 ${pendingNodes.length} 个节点未经人工确认：${pendingNodes.slice(0, 3).map((node) => node.summary || node.id).join("、")}${pendingNodes.length > 3 ? " 等" : ""}`);
  }
  for (const issue of state.issues) {
    if (issue.severity === "error" || issue.code === "PENDING_REVIEW" || issue.code === "PLAN_STALE") {
      reasons.push(issue.shotCode ? `${issue.shotCode}：${issue.message}` : issue.message);
    }
  }
  if (state.status !== "confirmed" && reasons.length === 0) reasons.push("服务器返回状态仍为待核对，尚未标记为已确认");
  return [...new Set(reasons)];
}

function firstCueShotCode(detail: Record<string, unknown> | undefined): string {
  if (!detail || !Array.isArray(detail.cues)) return "";
  const first = detail.cues[0];
  if (first && typeof first === "object" && typeof (first as Record<string, unknown>).shotCode === "string") {
    return (first as Record<string, unknown>).shotCode as string;
  }
  return "";
}

export function StoryCausalityPanel({ episodeId, onChanged }: { episodeId: string; onChanged?: () => void }) {
  const remote = useRemote(() => api.episodeCausality(episodeId), [episodeId]);
  const state = remote.data?.causality ?? null;
  const shotStats = remote.data?.shots ?? [];
  const episodeRef = useRef(episodeId);
  episodeRef.current = episodeId;
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [note, setNote] = useState("");
  const [openNodeId, setOpenNodeId] = useState<string | null>(null);
  const [isNewNode, setIsNewNode] = useState(false);
  const [draft, setDraft] = useState<NodeDraft | null>(null);
  const newSeqRef = useRef(0);

  usePrevisUpdate(episodeId, "causality", () => { void remote.reload().catch(() => {}); });

  useEffect(() => {
    setBusy("");
    setLocalError("");
    setNote("");
    setOpenNodeId(null);
    setIsNewNode(false);
    setDraft(null);
    newSeqRef.current = 0;
  }, [episodeId]);

  const shotOptions = useMemo(() => {
    const options = new Map<string, string>();
    for (const shot of shotStats) options.set(shot.code, `${shot.code} ${shot.title}`);
    for (const scene of state?.plan.scenes ?? []) {
      for (const code of scene.shotCodes) if (code && !options.has(code)) options.set(code, code);
    }
    for (const node of state?.plan.nodes ?? []) {
      for (const cue of node.cues) if (cue.shotCode && !options.has(cue.shotCode)) options.set(cue.shotCode, cue.shotCode);
    }
    for (const cue of draft?.cues ?? []) if (cue.shotCode && !options.has(cue.shotCode)) options.set(cue.shotCode, cue.shotCode);
    return [...options.entries()].map(([code, label]) => ({ code, label }));
  }, [shotStats, state, draft?.cues]);

  const openNode = (node: CausalityNode) => {
    if (!state) return;
    setOpenNodeId(node.id);
    setIsNewNode(false);
    setDraft(nodeDraftFromNode(node, state.plan.scenes));
    setLocalError("");
    setNote("");
  };

  const closeEditor = () => {
    setOpenNodeId(null);
    setIsNewNode(false);
    setDraft(null);
  };

  const startNewNode = (kind: "reaction" | "fact") => {
    if (!state) return;
    const sequence = newSeqRef.current++;
    const id = `${kind === "reaction" ? "reaction" : "fact"}-${Date.now().toString(36)}-${sequence}`;
    const firstShotCode = shotOptions[0]?.code ?? state.plan.scenes[0]?.shotCodes[0] ?? "";
    const firstScene = state.plan.scenes[0];
    setOpenNodeId(id);
    setIsNewNode(true);
    setDraft({
      id,
      kind,
      summary: "",
      sourceQuote: "",
      character: "",
      sceneId: firstScene?.id ?? "",
      sceneTitle: firstScene?.title ?? "",
      sceneSummary: firstScene?.summary ?? "",
      prerequisites: [],
      cues: [{ shotCode: firstShotCode, startSec: "0", endSec: "", evidence: "" }],
      intentionalSuspense: false,
      suspenseReason: "",
    });
    setLocalError("");
    setNote(kind === "reaction"
      ? "正在补建可见反应节点：请填写摘要、人物、镜头、起止秒与声画证据后保存新节点。"
      : "正在补建事实节点：请填写观众必懂事实、镜头、起止秒与声画证据后保存新节点。");
  };

  const updateCue = (index: number, patch: Partial<CueDraft>) => {
    setDraft((current) => current
      ? { ...current, cues: current.cues.map((cue, cueIndex) => cueIndex === index ? { ...cue, ...patch } : cue) }
      : current);
  };
  const addCue = () => {
    setDraft((current) => current
      ? {
        ...current,
        cues: [...current.cues, {
          shotCode: shotOptions[0]?.code ?? state?.plan.scenes[0]?.shotCodes[0] ?? "",
          startSec: "0",
          endSec: "",
          evidence: "",
        }],
      }
      : current);
  };
  const removeCue = (index: number) => {
    setDraft((current) => current ? { ...current, cues: current.cues.filter((_, cueIndex) => cueIndex !== index) } : current);
  };

  const derive = async () => {
    if (busy) return;
    if (state && !state.derived && state.plan.nodes.length > 0 && !window.confirm("重新从现有分镜派生因果计划会覆盖当前计划，是否继续？")) return;
    const targetEpisodeId = episodeId;
    setBusy("derive"); setLocalError(""); setNote("");
    try {
      const result = await api.deriveEpisodeCausality(episodeId, true);
      if (episodeRef.current !== targetEpisodeId) return;
      remote.setData((current) => current ? { ...current, causality: result.causality } : current);
      setNote("已从现有分镜如实派生因果计划，标记为待核对；可直接逐条局部修订，不会凭空编造原剧本没有的剧情。");
      emitPrevisUpdate(episodeId, "causality");
      onChanged?.();
    } catch (error) {
      if (episodeRef.current === targetEpisodeId) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (episodeRef.current === targetEpisodeId) setBusy("");
    }
  };

  const saveNode = async () => {
    if (!state || !draft || !openNodeId || busy) return;
    if (!draft.summary.trim()) {
      setLocalError("请填写节点摘要后再保存。");
      return;
    }
    const targetEpisodeId = episodeId;
    const wasNew = isNewNode;
    const nodePatch = draftToNodePatch(draft);
    setBusy("save-node"); setLocalError(""); setNote("");
    try {
      // 只提交当前节点：服务端按局部修订合并，其他已存节点与场次保持不变；
      // 首次派生尚未存档时也能直接局部修订并生成正式存档。
      const result = await api.reviseEpisodeCausality(episodeId, { nodes: [nodePatch] });
      if (episodeRef.current !== targetEpisodeId) return;
      remote.setData((current) => current ? { ...current, causality: result.causality } : current);
      const savedNode = result.causality.plan.nodes.find((node) => node.id === nodePatch.id);
      setIsNewNode(false);
      setOpenNodeId(nodePatch.id);
      setDraft(savedNode ? nodeDraftFromNode(savedNode, result.causality.plan.scenes) : draft);
      setNote(wasNew
        ? "已补建节点并局部保存；其他已存节点与场次保持不变。请重新核对并确认。"
        : "已只保存当前节点的改动；其他已存节点与场次保持不变。请重新核对并确认。");
      emitPrevisUpdate(episodeId, "causality");
      onChanged?.();
    } catch (error) {
      if (episodeRef.current === targetEpisodeId) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (episodeRef.current === targetEpisodeId) setBusy("");
    }
  };

  const saveScene = async () => {
    if (!state || !draft || busy) return;
    const scene = state.plan.scenes.find((item) => item.id === draft.sceneId);
    if (!scene) {
      setLocalError("请先为节点选择所属场次，再保存场次。");
      return;
    }
    const title = draft.sceneTitle.trim() || scene.title;
    const summary = draft.sceneSummary.trim() || scene.summary;
    if (title === scene.title && summary === scene.summary) {
      setNote("场次标题与摘要没有变化。");
      return;
    }
    const targetEpisodeId = episodeId;
    setBusy("save-scene"); setLocalError(""); setNote("");
    try {
      const result = await api.reviseEpisodeCausality(episodeId, {
        scene: { ...scene, title, summary },
        confirm: false,
      });
      if (episodeRef.current !== targetEpisodeId) return;
      remote.setData((current) => current ? { ...current, causality: result.causality } : current);
      const savedScene = result.causality.plan.scenes.find((item) => item.id === scene.id);
      if (savedScene) setDraft((current) => current ? { ...current, sceneTitle: savedScene.title, sceneSummary: savedScene.summary } : current);
      setNote("已保存受影响场次；其他场次与节点保持不变。请重新核对并确认。");
      emitPrevisUpdate(episodeId, "causality");
      onChanged?.();
    } catch (error) {
      if (episodeRef.current === targetEpisodeId) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (episodeRef.current === targetEpisodeId) setBusy("");
    }
  };

  const confirmPlan = async () => {
    if (!state || busy) return;
    const targetEpisodeId = episodeId;
    setBusy("confirm"); setLocalError(""); setNote("");
    try {
      const result = await api.saveEpisodeCausality(episodeId, { ...state.plan, needsReview: false }, true);
      if (episodeRef.current !== targetEpisodeId) return;
      const next = result.causality;
      remote.setData((current) => current ? { ...current, causality: next } : current);
      emitPrevisUpdate(episodeId, "causality");
      onChanged?.();
      // 只有服务器实际返回 confirmed 且未失效时才展示确认成功。
      if (next.status === "confirmed" && !next.stale) {
        setNote("服务器已确认因果计划，并绑定当前原剧本与分镜指纹。");
      } else {
        const reasons = describeCausalityPendingReasons(next);
        setNote("");
        setLocalError(`服务器尚未确认（当前状态：${causalityStatusText(next)}）。待处理原因：${reasons.join("；")}`);
      }
    } catch (error) {
      if (episodeRef.current === targetEpisodeId) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (episodeRef.current === targetEpisodeId) setBusy("");
    }
  };

  const errors = state?.issues.filter((issue) => issue.severity === "error") ?? [];
  const warnings = state?.issues.filter((issue) => issue.severity !== "error") ?? [];
  const pendingReasons = state && state.status !== "confirmed" ? describeCausalityPendingReasons(state) : [];
  const editingNodeExists = draft ? state?.plan.nodes.some((node) => node.id === draft.id) ?? false : false;
  const nodeName = (id: string) => state?.plan.nodes.find((node) => node.id === id)?.summary || id;

  return (
    <section className="card previs-panel" style={{ borderColor: "#3d4453", marginBottom: 14 }}>
      <div className="between previs-compact-head" style={{ flexWrap: "wrap", gap: 10 }}>
        <div>
          <span className="prompt-engine-kicker">STORY CAUSALITY · 剧情因果计划</span>
          <h2 style={{ margin: "4px 0" }}>整集因果与观众必懂事实</h2>
          <p className="hint" style={{ margin: 0 }}>
            明确场次、人物目标、阻碍、触发、决定、可见反应、结果、必懂事实与原剧本依据；逐条编辑镜头/时间/声画证据、前置依赖与有意保留的悬念。
          </p>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <span className={`tag ${state?.status === "confirmed" ? "ok" : state?.stale ? "err" : "warn"}`}>
            {state ? causalityStatusText(state) : "读取中"}
          </span>
          <button className="ghost" disabled={busy !== ""} onClick={() => void remote.reload().catch(() => {})}>刷新</button>
          {(!state || state.derived || state.status === "missing" || state.stale) && (
            <button className="ghost" disabled={busy !== ""} onClick={() => void derive()}>{busy === "derive" ? "派生中…" : "从现有分镜如实派生"}</button>
          )}
          {state && state.status !== "confirmed" && (
            <button className="primary" disabled={busy !== ""} onClick={() => void confirmPlan()}>{busy === "confirm" ? "确认中…" : "确认因果计划"}</button>
          )}
        </div>
      </div>
      {remote.loading && <p className="hint">正在读取因果计划…</p>}
      <ErrorLine text={localError || remote.error} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      {state && (
        <>
          {!state.sourceScriptAvailable && <p className="hint" style={{ color: "#e5b567" }}>本集尚未保存原始剧本：只能核对分镜内容，不能对照原剧本确认台词与因果依据。</p>}
          {state.stale && state.staleReasons.map((reason, index) => <p key={index} className="hint" style={{ color: "#ff8b8b" }}>⚠ {reason}</p>)}
          {state.derived && !state.updatedAt && (
            <p className="hint" style={{ color: "#79b8ff" }}>当前是尚未写入存档的首次派生结果：可直接逐条局部修订；保存任意节点/场次后会生成正式存档，并自动同步同集导演画布与盲审。</p>
          )}
          {state.plan.warnings.map((warning, index) => <p key={index} className="hint" style={{ color: "#e5b567" }}>提示：{warning}</p>)}
          {pendingReasons.length > 0 && state.status !== "confirmed" && (
            <div className="previs-pending-box">
              <strong>待确认原因（{pendingReasons.length}）</strong>
              <ul>
                {pendingReasons.map((reason, index) => <li key={index}>{reason}</li>)}
              </ul>
            </div>
          )}
          {errors.length > 0 && (
            <div className="err-box" style={{ marginTop: 10 }}>
              <strong>因果硬性缺口 {errors.length} 项（审片/确认前必须处理）</strong>
              {errors.map((issue, index) => (
                <div key={index}>
                  • {issue.shotCode ? `${issue.shotCode}${issue.timeSec !== undefined ? ` ${issue.timeSec}s` : ""} · ` : ""}{issue.message}
                  {issue.suggestion && <span className="hint"> 修复：{issue.suggestion}</span>}
                </div>
              ))}
            </div>
          )}
          {warnings.length > 0 && (
            <details className="previs-disclosure">
              <summary>审查提示（{warnings.length}）</summary>
              <div className="hint">
                {warnings.map((issue, index) => <div key={index}>▲ {issue.message}{issue.suggestion ? `（${issue.suggestion}）` : ""}</div>)}
              </div>
            </details>
          )}
          {state.plan.scenes.length > 0 && (
            <details className="previs-disclosure">
              <summary>场次（{state.plan.scenes.length}）</summary>
              {state.plan.scenes.map((scene) => (
                <div key={scene.id} className="hint" style={{ marginTop: 4 }}>
                  <span className="tag" style={{ marginRight: 6 }}>{scene.id}</span>
                  <b>{scene.title}</b> · {scene.shotCodes.join("、") || "未绑定镜头"} — {scene.summary}
                </div>
              ))}
            </details>
          )}
          <div style={{ marginTop: 10 }}>
            <div className="between" style={{ flexWrap: "wrap", gap: 8 }}>
              <strong>因果节点（{state.plan.nodes.length}）</strong>
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                <button type="button" className="ghost" disabled={busy !== ""} onClick={() => startNewNode("reaction")}>＋补建可见反应节点</button>
                <button type="button" className="ghost" disabled={busy !== ""} onClick={() => startNewNode("fact")}>＋补建事实节点</button>
              </div>
            </div>
            {state.plan.nodes.length === 0 && <p className="hint">尚无因果节点。可点击“从现有分镜如实派生”建立可核对的初稿，或直接补建可见反应/事实节点。</p>}
            {state.plan.nodes.map((node) => {
              const nodeIssues = state.issues.filter((issue) => issue.nodeId === node.id);
              const hasError = nodeIssues.some((issue) => issue.severity === "error");
              return (
                <div key={node.id} style={{ padding: "8px 0", borderBottom: "1px solid var(--line)" }}>
                  <div className="between" style={{ gap: 8, alignItems: "flex-start" }}>
                    <div style={{ flex: 1 }}>
                      <span className={`tag ${hasError ? "err" : node.kind === "suspense" || node.intentionalSuspense ? "accent" : ""}`} style={{ marginRight: 6 }}>
                        {CAUSALITY_KIND_LABEL[node.kind] ?? node.kind}
                      </span>
                      <b>{node.summary}</b>
                      {node.character && <span className="hint" style={{ marginLeft: 6 }}>人物：{node.character}</span>}
                      {node.intentionalSuspense && <span className="tag accent" style={{ marginLeft: 6 }}>有意留白（不算错误）</span>}
                      {node.derived && <span className="tag warn" style={{ marginLeft: 6 }}>自动派生 · 待核对</span>}
                      {node.sourceQuote && <div className="hint">原剧本依据：{node.sourceQuote}</div>}
                      {node.cues.length > 0 ? node.cues.map((cue, cueIndex) => (
                        <div key={cueIndex} className="hint">
                          证据 {cue.shotCode} {cue.startSec !== undefined ? `${cue.startSec}–${cue.endSec ?? ""}s` : ""}：{cue.evidence}
                        </div>
                      )) : <div className="hint">尚无镜头/时间证据（{node.intentionalSuspense ? "有意悬念可暂不解释" : "会被判为漏戏"}）。</div>}
                      {node.prerequisites.length > 0 && <div className="hint">前置：{node.prerequisites.map(nodeName).join("、")}</div>}
                      {node.suspenseReason && <div className="hint" style={{ color: "#c9b8ff" }}>留白理由：{node.suspenseReason}</div>}
                    </div>
                    <button className="ghost" onClick={() => openNode(node)}>{openNodeId === node.id ? "正在编辑" : "编辑节点/证据"}</button>
                  </div>
                </div>
              );
            })}
            {draft && (isNewNode || editingNodeExists) && (
              <div className="card" style={{ marginTop: 10, background: "#12151b" }}>
                <div className="between" style={{ gap: 8, flexWrap: "wrap" }}>
                  <strong>{isNewNode ? `补建新节点 · ${CAUSALITY_KIND_LABEL[draft.kind] ?? draft.kind}` : `编辑节点 · ${CAUSALITY_KIND_LABEL[draft.kind] ?? draft.kind}`}</strong>
                  <span className="hint">{draft.id}</span>
                </div>
                <div className="previs-editor-grid">
                  <label className="assembly-field">节点类型
                    <select aria-label="节点类型" value={draft.kind} onChange={(e) => setDraft((current) => current ? { ...current, kind: e.target.value as CausalityNode["kind"] } : current)}>
                      {CAUSALITY_KIND_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                  <label className="assembly-field">所属场次
                    <select aria-label="所属场次" value={draft.sceneId} onChange={(e) => {
                      const nextSceneId = e.target.value;
                      const nextScene = state.plan.scenes.find((scene) => scene.id === nextSceneId);
                      setDraft((current) => current ? {
                        ...current,
                        sceneId: nextSceneId,
                        sceneTitle: nextScene?.title ?? "",
                        sceneSummary: nextScene?.summary ?? "",
                      } : current);
                    }}>
                      <option value="">未绑定场次</option>
                      {state.plan.scenes.map((scene) => <option key={scene.id} value={scene.id}>{scene.title || scene.id}</option>)}
                    </select>
                  </label>
                  <label className="assembly-field">人物（可选）
                    <input value={draft.character} onChange={(e) => setDraft((current) => current ? { ...current, character: e.target.value } : current)} />
                  </label>
                  <label className="assembly-field">节点摘要
                    <input value={draft.summary} onChange={(e) => setDraft((current) => current ? { ...current, summary: e.target.value } : current)} />
                  </label>
                </div>
                <label className="assembly-field">原剧本逐字依据（sourceQuote）
                  <input value={draft.sourceQuote} onChange={(e) => setDraft((current) => current ? { ...current, sourceQuote: e.target.value } : current)} />
                </label>
                <div className="assembly-field">
                  <span>声画证据（逐条编辑：镜号下拉 + 起止秒 + 证据；可增删多条）</span>
                  <div className="previs-cue-list">
                    {draft.cues.map((cue, cueIndex) => (
                      <div key={cueIndex} className="previs-cue-row">
                        <label>镜号
                          <select aria-label={`证据 ${cueIndex + 1} 镜号`} value={cue.shotCode} onChange={(e) => updateCue(cueIndex, { shotCode: e.target.value })}>
                            <option value="">请选择镜号</option>
                            {shotOptions.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
                          </select>
                        </label>
                        <label>起（秒）
                          <input aria-label={`证据 ${cueIndex + 1} 开始秒`} type="number" min={0} step={0.1} value={cue.startSec} onChange={(e) => updateCue(cueIndex, { startSec: e.target.value })} />
                        </label>
                        <label>止（秒）
                          <input aria-label={`证据 ${cueIndex + 1} 结束秒`} type="number" min={0} step={0.1} value={cue.endSec} onChange={(e) => updateCue(cueIndex, { endSec: e.target.value })} />
                        </label>
                        <label className="previs-cue-evidence">声画证据（可见/可听内容）
                          <textarea rows={2} aria-label={`证据 ${cueIndex + 1} 内容`} value={cue.evidence} onChange={(e) => updateCue(cueIndex, { evidence: e.target.value })} />
                        </label>
                        <button type="button" className="ghost" onClick={() => removeCue(cueIndex)}>删除此条</button>
                      </div>
                    ))}
                    {draft.cues.length === 0 && <span className="hint">当前没有任何镜头证据；非有意悬念节点会被判为漏戏，请至少添加一条。</span>}
                  </div>
                  <button type="button" className="ghost" style={{ marginTop: 6 }} disabled={busy !== ""} onClick={addCue}>＋添加一条镜头证据</button>
                </div>
                <div className="assembly-field">
                  <span>前置因果节点（可多选；只保存当前节点，不改动其他节点）</span>
                  <div className="previs-prereq-list">
                    {state.plan.nodes.filter((node) => node.id !== draft.id).map((node) => (
                      <label key={node.id} className="hint previs-check">
                        <input type="checkbox" checked={draft.prerequisites.includes(node.id)} onChange={(e) => {
                          const checked = e.target.checked;
                          setDraft((current) => {
                            if (!current) return current;
                            const next = checked
                              ? [...new Set([...current.prerequisites, node.id])]
                              : current.prerequisites.filter((id) => id !== node.id);
                            return { ...current, prerequisites: next };
                          });
                        }} />
                        【{CAUSALITY_KIND_LABEL[node.kind] ?? node.kind}】{node.summary || node.id}
                      </label>
                    ))}
                    {state.plan.nodes.filter((node) => node.id !== draft.id).length === 0 && <span className="hint">暂无其他节点可作为前置。</span>}
                  </div>
                </div>
                <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                  <label className="hint previs-check">
                    <input type="checkbox" checked={draft.intentionalSuspense || draft.kind === "suspense"} onChange={(e) => setDraft((current) => current ? { ...current, intentionalSuspense: e.target.checked } : current)} />
                    有意悬念/留白（不算错误）
                  </label>
                  {draft.intentionalSuspense && (
                    <input placeholder="留白理由" value={draft.suspenseReason} onChange={(e) => setDraft((current) => current ? { ...current, suspenseReason: e.target.value } : current)} />
                  )}
                </div>
                {draft.sceneId && (
                  <div style={{ marginTop: 8 }}>
                    <div className="hint">局部修订场次（只保存该场次，其他场次与节点不变）</div>
                    <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                      <input aria-label="场次标题" placeholder="场次标题（可局部修订）" value={draft.sceneTitle} onChange={(e) => setDraft((current) => current ? { ...current, sceneTitle: e.target.value } : current)} />
                      <input aria-label="场次摘要" placeholder="场次摘要（可局部修订）" value={draft.sceneSummary} onChange={(e) => setDraft((current) => current ? { ...current, sceneSummary: e.target.value } : current)} />
                      <button className="ghost" disabled={busy !== ""} onClick={() => void saveScene()}>{busy === "save-scene" ? "保存中…" : "只保存场次"}</button>
                    </div>
                  </div>
                )}
                <div className="row" style={{ marginTop: 8, flexWrap: "wrap", gap: 6 }}>
                  <button className="primary" disabled={busy !== ""} onClick={() => void saveNode()}>
                    {busy === "save-node" ? "保存中…" : isNewNode ? "保存新节点" : "只保存受影响节点"}
                  </button>
                  <button className="ghost" onClick={closeEditor}>关闭</button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function edgeColor(kind: string, status?: string): string {
  if (status === "error") return "#ff7b7b";
  if (kind === "manual") return "#c9a5ff";
  if (kind === "causality-dependency") return "#f0b45a";
  if (kind === "scene-shot") return "#69a7e8";
  if (kind === "shot-asset") return "#61c79a";
  if (kind === "timeline-shot") return "#8e98a8";
  return "#d59cff";
}

export function DirectorPrevisPanel({ episodeId }: { episodeId: string }) {
  const remote = useRemote(() => api.episodePrevis(episodeId), [episodeId]);
  const canvas = remote.data?.canvas ?? null;
  const episodeRef = useRef(episodeId);
  episodeRef.current = episodeId;
  const [zoom, setZoom] = useState(0.75);
  const [pan, setPan] = useState({ x: 20, y: 20 });
  const [selectedId, setSelectedId] = useState<string>("");
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [note, setNote] = useState("");
  const [evidenceDraft, setEvidenceDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [posDraft, setPosDraft] = useState({ x: 0, y: 0 });
  const [edgeFrom, setEdgeFrom] = useState("");
  const [edgeTo, setEdgeTo] = useState("");
  const [edgeLabel, setEdgeLabel] = useState("");
  const [edgeEvidence, setEdgeEvidence] = useState("");
  const [quickToId, setQuickToId] = useState("");
  const [connectFromId, setConnectFromId] = useState("");
  const [sfxShot, setSfxShot] = useState("");
  const [sfxLabel, setSfxLabel] = useState("");
  const [sfxStart, setSfxStart] = useState("0");
  const [sfxEnd, setSfxEnd] = useState("1");
  const [timeMs, setTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [localSpeech, setLocalSpeech] = useState(false);
  const [localSpeechVoices, setLocalSpeechVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioName, setAudioName] = useState("");
  const [audioStatus, setAudioStatus] = useState("");
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioSyncingRef = useRef(false);
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const canvasViewportRef = useRef<HTMLDivElement | null>(null);
  const timeRef = useRef(0);
  const playingRef = useRef(false);
  const playbackAnchorRef = useRef<{ wall: number; media: number } | null>(null);
  const fittedKeyRef = useRef("");
  const speechService = localService();
  const localSpeechAvailable = localSpeechVoices.length > 0;
  const localSpeechReason = localSpeechAvailable
    ? ""
    : (speechService.reason || "未找到本机中文声音，请选择本地参考音轨播放。");

  const nodes = canvas?.nodes ?? [];
  const edges = canvas?.edges ?? [];
  const animatic = canvas?.animatic ?? null;
  const selected = nodes.find((node) => node.id === selectedId) ?? null;
  const protectedShotCodes = canvas?.manual.protectedShotCodes ?? [];

  usePrevisUpdate(episodeId, "previs", () => { void remote.reload().catch(() => {}); });

  // 监听 voiceschanged，兼容浏览器延迟加载本机声音；只接受本机中文声音。
  useEffect(() => {
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synth) {
      setLocalSpeechVoices([]);
      return;
    }
    const refresh = () => setLocalSpeechVoices(synth.getVoices().filter(isLocalChineseVoice));
    refresh();
    if (typeof synth.addEventListener === "function") {
      synth.addEventListener("voiceschanged", refresh);
      return () => synth.removeEventListener("voiceschanged", refresh);
    }
    const previous = synth.onvoiceschanged;
    synth.onvoiceschanged = refresh;
    return () => { synth.onvoiceschanged = previous; };
  }, []);

  useEffect(() => {
    setZoom(0.75);
    setPan({ x: 20, y: 20 });
    setSelectedId("");
    setBusy("");
    setLocalError("");
    setNote("");
    setEvidenceDraft("");
    setNoteDraft("");
    setPosDraft({ x: 0, y: 0 });
    setEdgeFrom("");
    setEdgeTo("");
    setEdgeLabel("");
    setEdgeEvidence("");
    setQuickToId("");
    setConnectFromId("");
    setSfxShot("");
    setSfxLabel("");
    setSfxStart("0");
    setSfxEnd("1");
    timeRef.current = 0;
    setTimeMs(0);
    playingRef.current = false;
    setPlaying(false);
    playbackAnchorRef.current = null;
    setLocalSpeech(false);
    setAudioUrl(null);
    setAudioName("");
    setAudioStatus("");
    setNaturalSize(null);
    fittedKeyRef.current = "";
    localService().cancel();
  }, [episodeId]);

  useEffect(() => {
    if (!canvas) return;
    if (canvas.nodes.length > 0 && !canvas.nodes.some((node) => node.id === selectedId)) {
      setSelectedId(canvas.nodes[0]!.id);
    }
    if (canvas.animatic.shots.length > 0) {
      setSfxShot((current) => canvas.animatic.shots.some((shot) => shot.shotCode === current)
        ? current
        : canvas.animatic.shots[0]!.shotCode);
    }
  }, [canvas, selectedId]);

  useEffect(() => {
    if (!selected) return;
    const manual = canvas?.manual;
    const detail = selected.detail ?? {};
    setEvidenceDraft(manual?.evidence[selected.id] ?? String(detail.evidence ?? ""));
    setNoteDraft(manual?.nodeNotes[selected.id] ?? String(detail.note ?? ""));
    setPosDraft({ x: Math.round(selected.x), y: Math.round(selected.y) });
  }, [selectedId, canvas?.manual, selected]);

  useEffect(() => {
    setNaturalSize(null);
  }, [resolveAnimaticFrameKey(animatic, timeMs)]);

  const syncAudio = useCallback((timelineMs: number, shouldPlay: boolean, force = false) => {
    const audio = audioRef.current;
    if (!audio || !audioUrl) return;
    const targetSec = Math.max(0, timelineMs / 1000);
    audioSyncingRef.current = true;
    try {
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;
      const safeTarget = duration !== null ? Math.min(targetSec, duration) : targetSec;
      if (force || Math.abs(audio.currentTime - safeTarget) > 0.08) audio.currentTime = safeTarget;
    } catch {
      // 本地音频元数据尚未就绪时忽略，后续播放/拖动会再次同步。
    }
    if (shouldPlay) {
      if (audio.paused) {
        void audio.play().catch((error) => {
          setAudioStatus(`本地参考音轨无法播放：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } else if (!audio.paused) {
      audio.pause();
    }
    audioSyncingRef.current = false;
  }, [audioUrl]);

  const seekTimeline = useCallback((nextMs: number, keepPlaying = playingRef.current) => {
    const duration = animatic?.durationMs ?? nextMs;
    const clamped = Math.max(0, Math.min(Math.max(0, duration), nextMs));
    timeRef.current = clamped;
    setTimeMs(clamped);
    if (playingRef.current && keepPlaying) {
      playbackAnchorRef.current = { wall: monotonicNow(), media: clamped };
    } else if (!playingRef.current) {
      playbackAnchorRef.current = null;
    }
    syncAudio(clamped, playingRef.current && keepPlaying, true);
  }, [animatic, syncAudio]);

  const stopAndSeek = useCallback((nextMs: number) => {
    playingRef.current = false;
    setPlaying(false);
    playbackAnchorRef.current = null;
    seekTimeline(nextMs, false);
  }, [seekTimeline]);

  const togglePlay = () => {
    if (!animatic || animatic.durationMs <= 0) return;
    if (playingRef.current) {
      playingRef.current = false;
      setPlaying(false);
      playbackAnchorRef.current = null;
      syncAudio(timeRef.current, false, true);
      return;
    }
    const startMs = timeRef.current >= animatic.durationMs ? 0 : timeRef.current;
    timeRef.current = startMs;
    setTimeMs(startMs);
    playingRef.current = true;
    setPlaying(true);
    playbackAnchorRef.current = { wall: monotonicNow(), media: startMs };
    syncAudio(startMs, true, true);
  };

  // 播放时钟：按实际经过时间推进，不再用定时器固定步进自增当作真实时间。
  useEffect(() => {
    if (!playing || !animatic) return;
    if (!playbackAnchorRef.current) {
      playbackAnchorRef.current = { wall: monotonicNow(), media: timeRef.current };
    }
    const duration = Math.max(0, animatic.durationMs);
    let stopped = false;
    let rafId = 0;
    let timeoutId: number | null = null;
    const hasRaf = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function";
    const tick = () => {
      if (stopped) return;
      const anchor = playbackAnchorRef.current;
      if (!anchor) return;
      const elapsed = Math.max(0, monotonicNow() - anchor.wall);
      const next = anchor.media + elapsed;
      if (next >= duration) {
        timeRef.current = duration;
        setTimeMs(duration);
        playingRef.current = false;
        setPlaying(false);
        playbackAnchorRef.current = null;
        audioRef.current?.pause();
        return;
      }
      timeRef.current = next;
      setTimeMs(next);
      const audio = audioRef.current;
      if (audio && audioUrl) {
        const targetSec = next / 1000;
        if (!audio.paused && Math.abs(audio.currentTime - targetSec) > 0.35) {
          audioSyncingRef.current = true;
          try { audio.currentTime = targetSec; } catch { /* ignore */ }
          audioSyncingRef.current = false;
        } else if (audio.paused && !audio.ended) {
          void audio.play().catch(() => {});
        }
      }
      if (hasRaf) rafId = window.requestAnimationFrame(tick);
      else timeoutId = window.setTimeout(tick, 50);
    };
    if (hasRaf) rafId = window.requestAnimationFrame(tick);
    else timeoutId = window.setTimeout(tick, 50);
    return () => {
      stopped = true;
      if (hasRaf) window.cancelAnimationFrame(rafId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [playing, animatic, audioUrl]);

  const frame = useMemo(() => animatic ? resolveAnimaticFrame(animatic, timeMs) : null, [animatic, timeMs]);
  const zone = useMemo(() => animatic ? protectionZoneAt(animatic, timeMs) : null, [animatic, timeMs]);

  // 本机临时语音只使用本机中文声音；没有合适声音时不发声，也不回退默认或云声音。
  useEffect(() => {
    if (!localSpeech || !playing) return;
    const activeSpeech = frame?.activeSpeech ?? null;
    if (!activeSpeech) return;
    const service = localService();
    const voice = pickLocalChineseVoice(service.localVoices());
    if (!voice) return;
    service.speak(activeSpeech.text, voice);
    return () => service.cancel();
  }, [localSpeech, playing, frame?.activeSpeech?.id, localSpeechVoices]);

  useEffect(() => {
    if (!localSpeechAvailable && localSpeech) setLocalSpeech(false);
  }, [localSpeechAvailable, localSpeech]);

  useEffect(() => {
    syncAudio(timeRef.current, playing, true);
  }, [playing, audioUrl, syncAudio]);

  useEffect(() => () => { if (audioUrl) URL.revokeObjectURL(audioUrl); }, [audioUrl]);

  const bounds = useMemo(() => {
    if (nodes.length === 0) return { minX: 0, minY: 0, maxX: 1400, maxY: 720 };
    const minX = Math.min(...nodes.map((node) => node.x));
    const minY = Math.min(...nodes.map((node) => node.y));
    const maxX = Math.max(...nodes.map((node) => node.x + node.width));
    const maxY = Math.max(...nodes.map((node) => node.y + node.height));
    return { minX, minY, maxX, maxY };
  }, [nodes]);

  const innerWidth = Math.max(1600, Math.ceil(bounds.maxX - bounds.minX + 160));
  const innerHeight = Math.max(720, Math.ceil(bounds.maxY - bounds.minY + 160));

  const fitView = useCallback(() => {
    const viewport = canvasViewportRef.current;
    const width = viewport?.clientWidth || 900;
    const height = viewport?.clientHeight || 480;
    if (nodes.length === 0) {
      setZoom(0.75);
      setPan({ x: 20, y: 20 });
      return;
    }
    const padding = 48;
    const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
    const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
    const nextZoom = Math.max(0.35, Math.min(1.35, Math.min((width - padding * 2) / contentWidth, (height - padding * 2) / contentHeight)));
    const roundedZoom = Math.round(nextZoom * 100) / 100;
    setZoom(roundedZoom);
    setPan({
      x: Math.round((width - contentWidth * roundedZoom) / 2 - bounds.minX * roundedZoom),
      y: Math.round((height - contentHeight * roundedZoom) / 2 - bounds.minY * roundedZoom),
    });
  }, [bounds, nodes.length]);

  useEffect(() => {
    if (!canvas) return;
    const key = `${episodeId}:${canvas.shotsHash}:${nodes.length}`;
    if (fittedKeyRef.current === key) return;
    fittedKeyRef.current = key;
    const hasRaf = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function";
    if (!hasRaf) {
      fitView();
      return;
    }
    const frameId = window.requestAnimationFrame(() => fitView());
    return () => window.cancelAnimationFrame(frameId);
  }, [canvas, episodeId, fitView, nodes.length]);

  const centerNode = (node: PrevisCanvasNode) => {
    const viewport = canvasViewportRef.current;
    const width = viewport?.clientWidth || 900;
    const height = viewport?.clientHeight || 480;
    setSelectedId(node.id);
    setPan({
      x: Math.round(width / 2 - (node.x + node.width / 2) * zoom),
      y: Math.round(height / 2 - (node.y + node.height / 2) * zoom),
    });
  };

  const jumpToNode = (node: PrevisCanvasNode) => {
    centerNode(node);
  };

  const changeZoom = (delta: number) => {
    const next = Math.max(0.35, Math.min(1.8, Math.round((zoom + delta) * 100) / 100));
    if (next === zoom) return;
    const viewport = canvasViewportRef.current;
    const width = viewport?.clientWidth || 900;
    const height = viewport?.clientHeight || 480;
    const worldX = (width / 2 - pan.x) / zoom;
    const worldY = (height / 2 - pan.y) / zoom;
    setZoom(next);
    setPan({ x: Math.round(width / 2 - worldX * next), y: Math.round(height / 2 - worldY * next) });
  };

  const jumpToAnimaticShot = (shot: PrevisAnimatic["shots"][number]) => {
    playingRef.current = false;
    setPlaying(false);
    playbackAnchorRef.current = null;
    timeRef.current = shot.startMs;
    setTimeMs(shot.startMs);
    syncAudio(shot.startMs, false, true);
    const node = nodes.find((item) => item.type === "shot" && item.shotCode === shot.shotCode);
    if (node) centerNode(node);
  };

  const jumpRelativeShot = (delta: number) => {
    if (!animatic || animatic.shots.length === 0) return;
    const currentCode = frame?.shot?.shotCode;
    const currentIndex = animatic.shots.findIndex((shot) => shot.shotCode === currentCode);
    const nextIndex = currentIndex < 0
      ? (delta > 0 ? 0 : animatic.shots.length - 1)
      : Math.max(0, Math.min(animatic.shots.length - 1, currentIndex + delta));
    const shot = animatic.shots[nextIndex];
    if (shot) jumpToAnimaticShot(shot);
  };

  const saveManual = async (patch: Partial<PrevisManualState>): Promise<boolean> => {
    if (!canvas || busy) return false;
    const targetEpisodeId = episodeId;
    setBusy("save"); setLocalError(""); setNote("");
    try {
      const result = await api.saveEpisodePrevisManual(episodeId, { ...canvas.manual, ...patch });
      if (episodeRef.current !== targetEpisodeId) return false;
      remote.setData({ canvas: result.canvas });
      setNote("画布改动已持久化。");
      emitPrevisUpdate(episodeId, "previs");
      return true;
    } catch (error) {
      if (episodeRef.current === targetEpisodeId) setLocalError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      if (episodeRef.current === targetEpisodeId) setBusy("");
    }
  };

  const saveNodeEdit = async () => {
    if (!selected || !canvas) return;
    const evidenceMap = selected.type === "causality"
      ? { ...canvas.manual.evidence, [selected.id]: evidenceDraft.trim() }
      : canvas.manual.evidence;
    const notes = { ...canvas.manual.nodeNotes, [selected.id]: noteDraft.trim() };
    const x = Number(posDraft.x);
    const y = Number(posDraft.y);
    const positions = {
      ...canvas.manual.positions,
      [selected.id]: { x: Number.isFinite(x) ? x : selected.x, y: Number.isFinite(y) ? y : selected.y },
    };
    await saveManual({ evidence: evidenceMap, nodeNotes: notes, positions });
  };

  const addManualEdgeBetween = async (from: string, to: string): Promise<boolean> => {
    if (!canvas) return false;
    if (!from || !to || from === to) {
      setLocalError("请选择两个不同的节点来建立人工关系");
      return false;
    }
    if (canvas.manual.edges.some((edge) => edge.from === from && edge.to === to)) {
      setLocalError("这两个节点之间已有同方向的人工关系。");
      return false;
    }
    const edge = {
      id: `manual-edge-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      from, to,
      label: edgeLabel.trim() || "人工关系",
      evidence: edgeEvidence.trim(),
      note: "",
      createdAt: new Date().toISOString(),
    };
    const ok = await saveManual({ edges: [...canvas.manual.edges, edge] });
    if (ok) {
      setEdgeLabel("");
      setEdgeEvidence("");
      setLocalError("");
      setNote("已添加人工关系并持久化。");
    }
    return ok;
  };

  const addManualEdge = () => {
    void addManualEdgeBetween(edgeFrom, edgeTo);
  };

  const removeManualEdge = async (edgeId: string) => {
    if (!canvas) return;
    await saveManual({ edges: canvas.manual.edges.filter((edge) => edge.id !== edgeId) });
  };

  const addSfx = async () => {
    if (!canvas) return;
    if (!sfxShot || !sfxLabel.trim()) {
      setLocalError("请填写音效分镜与标记名称");
      return;
    }
    const start = Math.max(0, Math.round(Number(sfxStart || 0) * 1000));
    const end = Math.max(start + 50, Math.round(Number(sfxEnd || (Number(sfxStart || 0) + 0.5)) * 1000));
    const cue = { id: `manual-sfx-${Date.now()}`, label: sfxLabel.trim(), shotCode: sfxShot, startMs: start, endMs: end };
    const ok = await saveManual({ sfxCues: [...canvas.manual.sfxCues, cue] });
    if (ok) setSfxLabel("");
  };

  const toggleProtection = async (shotCode: string, protectedNow: boolean) => {
    if (!canvas) return;
    const next = protectedNow
      ? [...new Set([...canvas.manual.protectedShotCodes, shotCode])]
      : canvas.manual.protectedShotCodes.filter((code) => code !== shotCode);
    const ok = await saveManual({ protectedShotCodes: next });
    if (ok) setNote(protectedNow ? `已人工标记 ${shotCode} 为剧情关键/无声反应保护镜头。` : `已取消 ${shotCode} 的人工保护标记。`);
  };

  const loadLocalAudio = (file: File | null) => {
    setAudioStatus("");
    if (!file) {
      setAudioUrl(null);
      setAudioName("");
      if (canvas) void saveManual({ referenceAudioLabel: null });
      return;
    }
    // 仅在本浏览器内用 object URL 播放，不上传任何音频文件。
    setAudioUrl(URL.createObjectURL(file));
    setAudioName(file.name);
    if (canvas) void saveManual({ referenceAudioLabel: file.name });
  };

  const captureNaturalSize = (width: number, height: number) => {
    if (!width || !height) return;
    setNaturalSize((current) => current && current.width === width && current.height === height ? current : { width, height });
  };

  const panHandlers = {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement).closest("[data-previs-node]")) return;
      dragRef.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      setPan({ x: dragRef.current.panX + event.clientX - dragRef.current.x, y: dragRef.current.panY + event.clientY - dragRef.current.y });
    },
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => {
      dragRef.current = null;
      try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    },
    onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => {
      dragRef.current = null;
      try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    },
  };

  const nodeLabelMap = useMemo(() => new Map(nodes.map((node) => [node.id, node.label])), [nodes]);
  const labelForNode = (id: string) => nodeLabelMap.get(id) ?? id;
  const currentShot = frame?.shot ?? null;
  const currentPanel = frame?.panel ?? null;
  const frameSegments = currentShot?.panelSegments ?? [];
  // 单幅按原画幅完整展示不裁切；多格按当前格显示。
  const isSinglePanelFrame = !currentShot || currentShot.panels.length <= 1 || frameSegments.length <= 1;
  const crop = currentPanel?.crop ?? "top-left";
  const cropX = crop === "top-right" || crop === "bottom-right" ? "-50%" : "0";
  const cropY = crop === "bottom-left" || crop === "bottom-right" ? "-50%" : "0";
  const naturalAspect = naturalSize && naturalSize.width > 0 && naturalSize.height > 0
    ? naturalSize.width / naturalSize.height
    : null;
  const displayBox = (() => {
    const maxW = 280;
    const maxH = 320;
    const aspect = naturalAspect ?? 4 / 3;
    let width = maxW;
    let height = width / aspect;
    if (height > maxH) {
      height = maxH;
      width = height * aspect;
    }
    return { width: Math.round(width), height: Math.round(height) };
  })();
  const selectedShotCode = selected ? (selected.shotCode ?? firstCueShotCode(selected.detail)) : "";
  const selectedDetailShotId = selected?.detail && typeof selected.detail.shotId === "string" ? selected.detail.shotId : "";
  const selectedShotId = selected
    ? (selectedDetailShotId || animatic?.shots.find((shot) => shot.shotCode === selectedShotCode)?.shotId || "")
    : "";
  const riskErrorCount = canvas?.risks.filter((risk) => risk.severity === "error").length ?? 0;

  return (
    <section className="card previs-panel" style={{ borderColor: "#3d4453", marginBottom: 14 }}>
      <div className="between previs-compact-head" style={{ flexWrap: "wrap", gap: 8 }}>
        <div>
          <span className="prompt-engine-kicker">DIRECTOR CANVAS · 导演画布与整集动态分镜</span>
          <h2 style={{ margin: "4px 0" }}>从剧情到场次、分镜、资产与时间线</h2>
          <p className="hint" style={{ margin: 0 }}>
            自动连线可缩放/拖动查看；关系、证据或音效标记会持久化。预演只读取现有选片与关键帧，不会自动调用 AI 或覆盖已选素材。
          </p>
        </div>
        <span className={`tag ${canvas?.stale ? "warn" : "ok"}`}>{canvas ? (canvas.stale ? "画布需复核" : "画布已同步") : "读取中"}</span>
      </div>
      {remote.loading && <p className="hint">正在构建导演画布与整集动态分镜…</p>}
      <ErrorLine text={localError || remote.error} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      {canvas && (
        <>
          {canvas.stale && <p className="hint" style={{ color: "#e5b567" }}>⚠ 画布人工编辑已过期：{canvas.staleReasons.join("；")}。自动连线已按最新内容重建。</p>}
          {canvas.risks.length > 0 && (
            <details className="previs-disclosure previs-risks">
              <summary>衔接与因果风险（{canvas.risks.length}）{riskErrorCount > 0 ? ` · 其中硬缺口 ${riskErrorCount} 项` : ""}</summary>
              <div className="row previs-risk-list" style={{ flexWrap: "wrap", gap: 6 }}>
                {canvas.risks.map((risk) => {
                  const target = risk.nodeId ?? (risk.shotCode ? `shot:${risk.shotCode}` : null);
                  return (
                    <button key={risk.id} className={`tag previs-risk-button ${risk.severity === "error" ? "err" : risk.severity === "warning" ? "warn" : ""}`}
                      onClick={() => {
                        setLocalError("");
                        const node = nodes.find((item) => item.id === target);
                        if (node) jumpToNode(node);
                        else if (risk.shotCode) {
                          const shot = animatic?.shots.find((item) => item.shotCode === risk.shotCode);
                          if (shot) jumpToAnimaticShot(shot);
                        }
                      }}>
                      {risk.protected ? "【受保护】" : ""}{risk.shotCode ? `${risk.shotCode} · ` : ""}
                      {RISK_KIND_LABEL[risk.kind] ?? risk.kind}：{risk.message}
                      {risk.suggestion ? ` 建议：${risk.suggestion}` : ""}
                    </button>
                  );
                })}
              </div>
            </details>
          )}

          <h3 style={{ marginBottom: 4, marginTop: 12 }}>整集动态分镜</h3>
          {!animatic ? <p className="hint">尚无动态分镜数据。</p> : (
            <div className="previs-animatic">
              <div className="previs-animatic-main">
                <div className="previs-frame-stage">
                  {currentShot?.keyframeUrl ? (
                    <>
                      <span className="previs-frame-badge">
                        {currentShot.shotCode} · 第 {(currentPanel?.panelIndex ?? 0) + 1} 格
                      </span>
                      {isSinglePanelFrame ? (
                        <img alt={`${currentShot.shotCode} 关键帧单幅完整画幅`} src={currentShot.keyframeUrl} draggable={false}
                          onLoad={(event) => captureNaturalSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
                          style={{ maxWidth: "100%", maxHeight: 320, width: "auto", height: "auto", objectFit: "contain", display: "block", borderRadius: 6 }} />
                      ) : (
                        <div className="previs-frame-crop" style={{ width: displayBox.width, height: displayBox.height }}>
                          <img alt={`${currentShot.shotCode} 关键帧多格面板`} src={currentShot.keyframeUrl} draggable={false}
                            onLoad={(event) => captureNaturalSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
                            style={{
                              position: "absolute", left: 0, top: 0, width: "200%", height: "200%", maxWidth: "none", objectFit: "contain",
                              transform: `translate(${cropX}, ${cropY})`, transformOrigin: "0 0",
                            }} />
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ padding: 16, textAlign: "center", color: "#e5b567", lineHeight: 1.7 }}>
                      <strong>缺少优选关键帧</strong>
                      <div>{currentShot ? `${currentShot.shotCode} ${currentShot.title}` : "本集还没有可预演的分镜"}</div>
                      <small>系统不会用假图冒充画面；请先补齐并优选关键帧。</small>
                    </div>
                  )}
                  {(frame?.activeSubtitles?.length ?? 0) > 0 && (
                    <div className="previs-frame-subtitles">
                      {frame?.activeSubtitles.map((subtitle, index) => (
                        <div key={index}>{subtitle.speaker ? `${subtitle.speaker}：` : ""}{subtitle.text}</div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="previs-animatic-side">
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <button className="primary" disabled={!animatic.durationMs} onClick={togglePlay}>
                      {playing ? "暂停" : "播放"}
                    </button>
                    <button className="ghost" onClick={() => stopAndSeek(0)}>回到开头</button>
                    <label className="hint previs-check">
                      <input type="checkbox" checked={localSpeech && localSpeechAvailable} disabled={!localSpeechAvailable}
                        onChange={(e) => setLocalSpeech(e.target.checked)} /> 本机中文语音（仅使用本机声音，不联网）
                    </label>
                    <label className="hint">本地参考音轨（仅本浏览器加载，不上传）
                      <input type="file" accept="audio/*" onChange={(e) => loadLocalAudio(e.target.files?.[0] ?? null)} />
                    </label>
                    {audioUrl && (
                      <audio ref={audioRef} src={audioUrl} controls style={{ height: 30, maxWidth: 260 }}
                        onLoadedMetadata={() => syncAudio(timeRef.current, playingRef.current, true)}
                        onPlay={() => {
                          if (audioSyncingRef.current) return;
                          if (!playingRef.current && animatic) {
                            const ms = Math.max(0, Math.min(animatic.durationMs, (audioRef.current?.currentTime ?? 0) * 1000));
                            timeRef.current = ms;
                            setTimeMs(ms);
                            playingRef.current = true;
                            setPlaying(true);
                            playbackAnchorRef.current = { wall: monotonicNow(), media: ms };
                          }
                        }}
                        onPause={() => {
                          if (audioSyncingRef.current) return;
                          if (audioRef.current?.ended) return;
                          if (playingRef.current) {
                            playingRef.current = false;
                            setPlaying(false);
                            playbackAnchorRef.current = null;
                          }
                        }}
                        onSeeked={(event) => {
                          if (audioSyncingRef.current) return;
                          const nextMs = Math.max(0, event.currentTarget.currentTime * 1000);
                          if (Math.abs(nextMs - timeRef.current) <= 150) return;
                          timeRef.current = nextMs;
                          setTimeMs(nextMs);
                          if (playingRef.current) playbackAnchorRef.current = { wall: monotonicNow(), media: nextMs };
                        }} />
                    )}
                  </div>
                  {!localSpeechAvailable && (
                    <div className="hint" style={{ color: "#e5b567", marginTop: 4 }}>⚠ {localSpeechReason}</div>
                  )}
                  {audioStatus && <div className="hint" style={{ color: "#e5b567", marginTop: 4 }}>⚠ {audioStatus}</div>}
                  <div className="hint" style={{ marginTop: 6 }}>
                    当前 {(timeMs / 1000).toFixed(2)}s / {(animatic.durationMs / 1000).toFixed(1)}s
                    {frame?.shot ? ` · ${frame.shot.shotCode} ${frame.shot.title}` : ""}
                    {zone ? ` · ⛨ 保护区：${zone.reason}` : ""}
                    {` · 参考音轨：${audioName || canvas.manual.referenceAudioLabel || "未加载"}`}
                  </div>
                  <input aria-label="整集动态分镜进度" type="range" min={0} max={Math.max(1, animatic.durationMs)} step={50}
                    value={Math.min(timeMs, animatic.durationMs)}
                    style={{ width: "100%" }}
                    onChange={(event) => seekTimeline(Number(event.target.value))} />
                  {animatic.protectionZones.length > 0 && (
                    <div className="hint" style={{ marginTop: 4 }}>
                      保护区：
                      {animatic.protectionZones.map((item) => (
                        <span key={item.id} className={`tag ${item.kind === "silent-reaction" ? "accent" : "warn"}`} style={{ marginRight: 4 }}>
                          {item.shotCode} {item.kind === "silent-reaction" ? "无声反应" : "剧情关键"} {(item.startMs / 1000).toFixed(1)}–{(item.endMs / 1000).toFixed(1)}s
                        </span>
                      ))}
                    </div>
                  )}
                  {frame?.activeSfx?.length ? <div className="hint" style={{ marginTop: 6 }}>当前音效标记：{frame.activeSfx.join("、")}</div> : null}
                  {frame?.missingMedia?.length ? (
                    <div className="hint" style={{ marginTop: 6, color: "#e5b567" }}>
                      {frame.missingMedia.slice(0, 4).map((warning, index) => <div key={index}>⚠ {warning}</div>)}
                    </div>
                  ) : null}
                  {animatic.warnings.map((warning, index) => <div key={index} className="hint" style={{ color: "#e5b567" }}>⚠ {warning}</div>)}
                  {zone && <div className="hint" style={{ color: "#79b8ff" }}>当前位于保护区：{zone.reason}（播放/剪辑不得压缩跳过）</div>}
                  <div className="previs-shot-chips">
                    {animatic.shots.map((shot) => (
                      <button key={shot.shotId} className={`ghost previs-shot-chip ${frame?.shot?.shotCode === shot.shotCode ? "is-current" : ""}`}
                        onClick={() => jumpToAnimaticShot(shot)}>
                        {shot.shotCode}{protectedShotCodes.includes(shot.shotCode) ? " ⛨" : ""}
                      </button>
                    ))}
                  </div>
                  <div className="row" style={{ gap: 4, flexWrap: "wrap", marginTop: 4 }}>
                    {animatic.scenes.map((scene) => (
                      <button key={scene.id} className="ghost" style={{ padding: "2px 7px", fontSize: 12 }}
                        onClick={() => stopAndSeek(scene.startMs)}>
                        场次 {scene.title}（{(scene.startMs / 1000).toFixed(1)}s）
                      </button>
                    ))}
                  </div>
                  <details className="previs-disclosure">
                    <summary>人工保护镜头（{protectedShotCodes.length}）</summary>
                    <div className="previs-protect-list">
                      {animatic.shots.map((shot) => (
                        <label key={shot.shotId} className="hint previs-check">
                          <input type="checkbox" checked={protectedShotCodes.includes(shot.shotCode)}
                            onChange={(e) => void toggleProtection(shot.shotCode, e.target.checked)} />
                          {shot.shotCode} {shot.title}
                        </label>
                      ))}
                    </div>
                  </details>
                </div>
              </div>
              <details className="previs-disclosure">
                <summary>音效标记 / 人工参考音轨（{animatic.sfxCues.length}）</summary>
                <strong>音效标记 / 人工参考音轨</strong>
                <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                  <select aria-label="音效标记分镜" value={sfxShot} onChange={(e) => setSfxShot(e.target.value)}>
                    {animatic.shots.map((shot) => <option key={shot.shotId} value={shot.shotCode}>{shot.shotCode}</option>)}
                  </select>
                  <input placeholder="音效标记名称（如 雷声、酒杯碎裂）" value={sfxLabel} onChange={(e) => setSfxLabel(e.target.value)} />
                  <input aria-label="音效开始秒" type="number" min={0} step={0.1} value={sfxStart} onChange={(e) => setSfxStart(e.target.value)} style={{ width: 72 }} />
                  <input aria-label="音效结束秒" type="number" min={0} step={0.1} value={sfxEnd} onChange={(e) => setSfxEnd(e.target.value)} style={{ width: 72 }} />
                  <button className="ghost" disabled={busy !== ""} onClick={() => void addSfx()}>添加音效标记</button>
                  <span className="hint">参考音轨：{audioName || canvas.manual.referenceAudioLabel || "未加载（可加载本地音频或使用本机语音）"}</span>
                </div>
                {animatic.sfxCues.length > 0 && (
                  <div className="hint" style={{ marginTop: 4 }}>
                    {animatic.sfxCues.map((cue) => `${cue.label}（${cue.shotCode} ${(cue.startMs / 1000).toFixed(1)}s，${cue.source === "manual" ? "人工" : "分镜"}）`).join("；")}
                  </div>
                )}
              </details>
            </div>
          )}

          <h3 style={{ marginBottom: 4, marginTop: 12 }}>导演画布（拖动画布平移，点击节点定位查看；节点可“连线”或从选中节点创建关系）</h3>
          <div className="previs-canvas-shell">
            <div className="previs-canvas-toolbar">
              <button className="ghost" onClick={() => changeZoom(-0.1)}>−</button>
              <span className="hint">{Math.round(zoom * 100)}%</span>
              <button className="ghost" onClick={() => changeZoom(0.1)}>+</button>
              <button className="ghost" onClick={fitView}>适应画布</button>
              <button className="ghost" onClick={fitView}>重置视图</button>
              <button className="ghost" disabled={busy !== ""} onClick={() => void remote.reload().catch(() => {})}>刷新</button>
              {animatic && animatic.shots.length > 0 && (
                <span className="previs-toolbar-nav">
                  <button className="ghost" onClick={() => jumpRelativeShot(-1)}>上一镜</button>
                  <select aria-label="快速跳转镜头" value={frame?.shot?.shotCode ?? animatic.shots[0]?.shotCode ?? ""}
                    onChange={(e) => {
                      const shot = animatic.shots.find((item) => item.shotCode === e.target.value);
                      if (shot) jumpToAnimaticShot(shot);
                    }}>
                    {animatic.shots.map((shot, index) => <option key={shot.shotId} value={shot.shotCode}>{`${index + 1}. ${shot.shotCode} ${shot.title}`}</option>)}
                  </select>
                  <button className="ghost" onClick={() => jumpRelativeShot(1)}>下一镜</button>
                </span>
              )}
            </div>
            {connectFromId && (
              <div className="previs-connect-banner">
                连线模式：从「{labelForNode(connectFromId)}」点击目标节点创建人工关系（关系名称/证据沿用节点编辑区输入，默认“人工关系”）
                <button className="ghost" onClick={() => setConnectFromId("")}>取消</button>
              </div>
            )}
            <div ref={canvasViewportRef} {...panHandlers} className="previs-canvas-viewport">
              <div style={{ position: "absolute", left: 0, top: 0, width: innerWidth, height: innerHeight, transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, transformOrigin: "0 0" }}>
                <svg width={innerWidth} height={innerHeight} style={{ position: "absolute", left: 0, top: 0, pointerEvents: "none" }}>
                  {edges.map((edge) => {
                    const from = nodes.find((node) => node.id === edge.from);
                    const to = nodes.find((node) => node.id === edge.to);
                    if (!from || !to) return null;
                    return (
                      <line key={edge.id}
                        x1={from.x + from.width} y1={from.y + from.height / 2}
                        x2={to.x} y2={to.y + to.height / 2}
                        stroke={edgeColor(edge.kind, edge.status)} strokeWidth={edge.manual ? 2.5 : 1.5}
                        strokeDasharray={edge.kind === "causality-dependency" || edge.manual ? "6 4" : undefined} opacity={0.85} />
                    );
                  })}
                </svg>
                {nodes.map((node) => {
                  const risk = canvas.risks.some((item) => (item.nodeId === node.id || (item.shotCode && node.type === "shot" && node.shotCode === item.shotCode)) && item.severity === "error");
                  const warn = canvas.risks.some((item) => (item.nodeId === node.id || (item.shotCode && node.type === "shot" && node.shotCode === item.shotCode)) && item.severity !== "error");
                  const color = node.type === "scene" ? "#2a4d72" : node.type === "shot" ? "#355743" : node.type === "causality" ? "#5d467d"
                    : node.type === "asset" ? "#2e5a63" : "#4d4f59";
                  const inverseScale = Math.max(zoom, 0.5);
                  const nodeFontSize = Math.max(12, Math.round(12 / inverseScale));
                  const nodeTitleSize = Math.max(13, Math.round(13 / inverseScale));
                  const nodeSmallSize = Math.max(11, Math.round(11 / inverseScale));
                  return (
                    <div key={node.id} data-previs-node="1"
                      className={`previs-node ${selectedId === node.id ? "is-selected" : ""} ${connectFromId === node.id ? "is-connect-source" : ""}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (connectFromId) {
                          if (connectFromId === node.id) {
                            setConnectFromId("");
                            return;
                          }
                          const from = connectFromId;
                          setConnectFromId("");
                          void addManualEdgeBetween(from, node.id);
                          return;
                        }
                        setSelectedId(node.id);
                        if (!edgeFrom) setEdgeFrom(node.id);
                      }}
                      style={{
                        position: "absolute", left: node.x, top: node.y, width: node.width, minHeight: node.height,
                        background: color,
                        border: connectFromId === node.id ? "2px solid #c9a5ff"
                          : selectedId === node.id ? "2px solid #fff"
                            : `1px solid ${risk ? "#ff6b6b" : warn ? "#e5b567" : "#5a6475"}`,
                        borderRadius: 8, padding: 7,
                        cursor: connectFromId && connectFromId !== node.id ? "crosshair" : "pointer",
                        color: "#f2f5f8", fontSize: nodeFontSize, boxSizing: "border-box", lineHeight: 1.35,
                        boxShadow: selectedId === node.id ? "0 0 0 3px rgba(255,255,255,.2)" : undefined,
                      }}>
                      <button type="button" className="previs-node-connect" title={connectFromId === node.id ? "取消连线" : "从此节点连线"}
                        style={{ fontSize: Math.max(10, Math.round(10 / inverseScale)) }}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedId(node.id);
                          setEdgeFrom(node.id);
                          setConnectFromId((current) => current === node.id ? "" : node.id);
                        }}>
                        {connectFromId === node.id ? "取消" : "连线"}
                      </button>
                      <strong style={{ display: "block", fontSize: nodeTitleSize, lineHeight: 1.3, paddingRight: 34 }}>{node.label}</strong>
                      {node.sublabel && <small style={{ display: "block", marginTop: 3, opacity: 0.86, lineHeight: 1.35, fontSize: nodeSmallSize }}>{localizeNodeSublabel(node)}</small>}
                      {(risk || warn) && <span style={{ position: "absolute", right: 5, top: 26 }}>{risk ? "⛔" : "⚠"}</span>}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 12, marginTop: 10 }}>
            <div className="card previs-subcard">
              <strong>节点与证据/关系编辑</strong>
              {selected ? (
                <div className="previs-selected-card">
                  <div className="hint">已选：{NODE_TYPE_LABEL[selected.type] ?? selected.type} · {selected.label}</div>
                  <div className="row previs-selected-actions">
                    {selectedShotId && <a className="previs-jump-link" href={`#/shot/${selectedShotId}`}>跳转到原分镜 ›</a>}
                    {selectedShotCode && (
                      <button className="ghost" style={{ padding: "4px 9px", fontSize: 12 }}
                        onClick={() => {
                          const shot = animatic?.shots.find((item) => item.shotCode === selectedShotCode);
                          if (shot) jumpToAnimaticShot(shot);
                        }}>
                        定位到此镜
                      </button>
                    )}
                  </div>
                  {selectedShotCode && (
                    <label className="hint previs-check">
                      <input type="checkbox" checked={protectedShotCodes.includes(selectedShotCode)}
                        onChange={(e) => void toggleProtection(selectedShotCode, e.target.checked)} /> 人工标记 {selectedShotCode} 为剧情关键/无声反应保护区
                    </label>
                  )}
                  {selected.type === "causality" && (
                    <label className="assembly-field">证据（会覆盖自动证据并持久化）
                      <textarea rows={3} value={evidenceDraft} onChange={(e) => setEvidenceDraft(e.target.value)} />
                    </label>
                  )}
                  <label className="assembly-field">节点备注
                    <input value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} />
                  </label>
                  <div className="row" style={{ gap: 6 }}>
                    <label className="hint">X <input type="number" value={posDraft.x} onChange={(e) => setPosDraft((v) => ({ ...v, x: Number(e.target.value) }))} style={{ width: 70 }} /></label>
                    <label className="hint">Y <input type="number" value={posDraft.y} onChange={(e) => setPosDraft((v) => ({ ...v, y: Number(e.target.value) }))} style={{ width: 70 }} /></label>
                  </div>
                  <button className="primary" disabled={busy !== ""} style={{ marginTop: 6 }} onClick={() => void saveNodeEdit()}>保存节点证据/备注/位置</button>
                  <div className="previs-quick-relation">
                    <strong>从选中节点创建关系</strong>
                    <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                      <select aria-label="关系目标节点" value={quickToId} onChange={(e) => setQuickToId(e.target.value)}>
                        <option value="">目标节点</option>
                        {nodes.filter((node) => node.id !== selected.id).map((node) => (
                          <option key={node.id} value={node.id}>{NODE_TYPE_LABEL[node.type] ?? node.type} · {node.label}</option>
                        ))}
                      </select>
                      <input placeholder="关系名称（默认人工关系）" value={edgeLabel} onChange={(e) => setEdgeLabel(e.target.value)} />
                      <input placeholder="关系证据（可选）" value={edgeEvidence} onChange={(e) => setEdgeEvidence(e.target.value)} />
                      <button className="ghost" disabled={busy !== "" || !quickToId}
                        onClick={() => {
                          const target = quickToId;
                          void addManualEdgeBetween(selected.id, target).then((ok) => { if (ok) setQuickToId(""); });
                        }}>
                        从已选节点添加关系
                      </button>
                    </div>
                    <div className="hint">也可点节点右上角“连线”后直接点击目标节点完成连线；关系名称与证据沿用本区输入。</div>
                  </div>
                  {selected.detail && Object.keys(selected.detail).length > 0 && (
                    <details style={{ marginTop: 8 }}>
                      <summary>节点详情</summary>
                      <div className="hint" style={{ display: "grid", gap: 2, marginTop: 4 }}>
                        {Object.entries(selected.detail).map(([key, value]) => (
                          <div key={key}>{DETAIL_KEY_LABEL[key] ?? key}：{detailValueLabel(key, value)}</div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              ) : <p className="hint">点击画布节点查看并编辑。</p>}
            </div>
            <div className="card previs-subcard">
              <details className="previs-disclosure">
                <summary>已有人工关系（{canvas.manual.edges.length}）与新增表单</summary>
                {canvas.manual.edges.length === 0 && <p className="hint">还没有人工关系。可在左侧从选中节点添加，或点节点“连线”。</p>}
                {canvas.manual.edges.map((edge) => (
                  <div key={edge.id} className="hint" style={{ marginTop: 3 }}>
                    {labelForNode(edge.from)} → {labelForNode(edge.to)} · {edge.label}{edge.evidence ? `：${edge.evidence}` : ""}
                    <button className="ghost" style={{ marginLeft: 6 }} disabled={busy !== ""} onClick={() => void removeManualEdge(edge.id)}>删除</button>
                  </div>
                ))}
                <div className="row" style={{ gap: 4, flexWrap: "wrap", marginTop: 6 }}>
                  <select aria-label="关系起点节点" value={edgeFrom} onChange={(e) => setEdgeFrom(e.target.value)}>
                    <option value="">起点节点</option>
                    {nodes.map((node) => <option key={node.id} value={node.id}>{NODE_TYPE_LABEL[node.type] ?? node.type} · {node.label.slice(0, 26)}</option>)}
                  </select>
                  <select aria-label="关系终点节点" value={edgeTo} onChange={(e) => setEdgeTo(e.target.value)}>
                    <option value="">终点节点</option>
                    {nodes.map((node) => <option key={node.id} value={node.id}>{NODE_TYPE_LABEL[node.type] ?? node.type} · {node.label.slice(0, 26)}</option>)}
                  </select>
                  <input placeholder="关系名称" value={edgeLabel} onChange={(e) => setEdgeLabel(e.target.value)} />
                  <input placeholder="关系证据" value={edgeEvidence} onChange={(e) => setEdgeEvidence(e.target.value)} />
                  <button className="ghost" disabled={busy !== ""} onClick={() => addManualEdge()}>添加人工关系</button>
                </div>
              </details>
              <details className="previs-disclosure">
                <summary>连接关系（{edges.length}）与保护检查</summary>
                <p className="hint">自动连线：场次→分镜→因果证据/素材→时间线；人工关系虚线显示并持久化。缺少因果或衔接风险会同步高亮在节点与列表。</p>
                <div style={{ maxHeight: 220, overflow: "auto", marginTop: 6 }}>
                  {edges.map((edge) => (
                    <div key={edge.id} className="hint">
                      {labelForNode(edge.from)} → {labelForNode(edge.to)} · {edge.label ?? EDGE_KIND_LABEL[edge.kind] ?? edge.kind}
                      {edge.evidence ? ` · ${edge.evidence}` : ""}
                    </div>
                  ))}
                </div>
              </details>
              <div className="hint" style={{ marginTop: 8 }}>
                <strong>画面显示</strong>：
                {currentShot
                  ? (isSinglePanelFrame
                    ? "单幅按原画幅完整显示。"
                    : `四格按当前第 ${(currentPanel?.panelIndex ?? 0) + 1} 格显示。`)
                  : "尚无播放画面。"}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/** 只提取当前镜头关键帧地址，用于在换镜时重置图片自然尺寸缓存。 */
function resolveAnimaticFrameKey(animatic: PrevisAnimatic | null, timeMs: number): string {
  if (!animatic) return "";
  const frame = resolveAnimaticFrame(animatic, timeMs);
  return frame.shot?.keyframeUrl ?? frame.shot?.shotId ?? "";
}

function parseMotiveLines(text: string) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [character = "未说明", motive = "", time = ""] = line.split("|").map((part) => part.trim());
    const seconds = Number(time);
    return { character, motive, ...(Number.isFinite(seconds) && time ? { timeMs: Math.round(seconds * 1000) } : {}) };
  }).filter((item) => item.motive);
}
function parseConfusionLines(text: string) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.split("|").map((part) => part.trim());
    if (parts.length >= 2) {
      const seconds = Number(parts[0]);
      const description = parts.slice(1).join("|");
      return { description, ...(Number.isFinite(seconds) && parts[0] !== "" ? { timeMs: Math.round(seconds * 1000) } : {}) };
    }
    return { description: line };
  }).filter((item) => item.description);
}

function blindReviewStatusLabel(review: BlindAudienceReview): string {
  if (review.stale || review.status === "stale") return "已失效 · 需重新盲审";
  if (review.status === "compared") return review.mode === "final" ? "已比对（规则初筛）" : "已比对";
  if (review.status === "retelling") return "已有复述待比对";
  return "等待复述";
}

type BlindVisualSupport = "declared" | "unknown" | "unsupported";

/** 盲审视觉通道必须由用户显式选择：停用或明确不支持图片的排除，未标明支持图片的标记为待确认。 */
function blindVisualSupport(profile: Profile): BlindVisualSupport {
  if (!profile.enabled || profile.capability !== "text" || profile.adapter !== "deepseek-chat") return "unsupported";
  const features = profile.features ?? {};
  const directFlags = [
    features.supportsVision, features.supportsImages, features.supportsImage,
    features.vision, features.imageInput, features.image_input, features.visionInput,
  ];
  if (directFlags.some((value) => value === true)) return "declared";
  if (directFlags.some((value) => value === false)) return "unsupported";
  const modalities = features.inputModalities ?? features.modalities ?? features.inputs ?? features.capabilities;
  if (Array.isArray(modalities)) {
    return modalities.some((item) => /image|vision|图片|图像/iu.test(String(item))) ? "declared" : "unsupported";
  }
  return "unknown";
}

export function BlindAudiencePanel({ episodeId }: { episodeId: string }) {
  const [mode, setMode] = useState<"previs" | "final">("previs");
  const remote = useRemote(() => api.episodeBlindReviews(episodeId, mode), [episodeId, mode]);
  const profilesRemote = useRemote(() => api.profilesByCapability("text"), []);
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [note, setNote] = useState("");
  const [summary, setSummary] = useState("");
  const [motivesText, setMotivesText] = useState("");
  const [confusionsText, setConfusionsText] = useState("");
  const [selectedReviewId, setSelectedReviewId] = useState("");
  const [visualProfileId, setVisualProfileId] = useState("");
  const [visualConfirmChecked, setVisualConfirmChecked] = useState(false);
  const previousReviewId = useRef<string | null>(null);
  const actionSeqRef = useRef(0);
  const reviews = useMemo(
    () => (remote.data?.reviews ?? []).filter((item) => item.episodeId === episodeId),
    [remote.data?.reviews, episodeId],
  );
  const latest = useMemo(
    () => remote.data?.latest && remote.data.latest.episodeId === episodeId ? remote.data.latest : null,
    [remote.data?.latest, episodeId],
  );
  const review = reviews.find((item) => item.id === selectedReviewId) ?? latest;
  const visualProfileOptions = useMemo(
    () => (profilesRemote.data?.profiles ?? []).flatMap((profile) => {
      const support = blindVisualSupport(profile);
      return support === "unsupported" ? [] : [{ profile, support }];
    }),
    [profilesRemote.data?.profiles],
  );
  const selectedVisualOption = visualProfileOptions.find((item) => item.profile.id === visualProfileId) ?? null;
  const selectedVisualProfile = selectedVisualOption?.profile ?? null;
  const visualNeedsConfirmation = selectedVisualOption?.support === "unknown";

  usePrevisUpdate(episodeId, "blind", () => { void remote.reload().catch(() => {}); });

  useEffect(() => {
    if (visualProfileId && !visualProfileOptions.some((item) => item.profile.id === visualProfileId)) {
      setVisualProfileId("");
      setVisualConfirmChecked(false);
    }
  }, [visualProfileOptions, visualProfileId]);

  // 切换集数或盲审模式时清空旧状态，避免把上一集/上一模式的复述带入当前记录。
  useEffect(() => {
    actionSeqRef.current += 1;
    previousReviewId.current = null;
    setBusy("");
    setLocalError("");
    setNote("");
    setSelectedReviewId("");
    setVisualProfileId("");
    setVisualConfirmChecked(false);
    setSummary("");
    setMotivesText("");
    setConfusionsText("");
  }, [episodeId, mode]);

  useEffect(() => {
    if (!review) {
      previousReviewId.current = null;
      setSummary("");
      setMotivesText("");
      setConfusionsText("");
      return;
    }
    if (previousReviewId.current === review.id) return;
    previousReviewId.current = review.id;
    setSummary(review.retelling?.sequenceSummary ?? "");
    setMotivesText((review.retelling?.motives ?? []).map((item) => `${item.character}|${item.motive}|${item.timeMs !== undefined ? (item.timeMs / 1000) : ""}`).join("\n"));
    setConfusionsText((review.retelling?.confusions ?? []).map((item) => `${item.timeMs !== undefined ? (item.timeMs / 1000) : ""}|${item.description}`).join("\n"));
  }, [review]);

  useEffect(() => {
    if (selectedReviewId && reviews.length > 0 && !reviews.some((item) => item.id === selectedReviewId)) {
      setSelectedReviewId(reviews[0]!.id);
    }
    if (selectedReviewId && reviews.length === 0) setSelectedReviewId("");
  }, [reviews, selectedReviewId]);

  const selectReview = (reviewId: string) => {
    actionSeqRef.current += 1;
    previousReviewId.current = null;
    setSelectedReviewId(reviewId);
    setSummary("");
    setMotivesText("");
    setConfusionsText("");
    setLocalError("");
    setNote("");
  };

  const createReview = async (runStep1: boolean) => {
    if (busy) return;
    if (runStep1 && !selectedVisualProfile) {
      setLocalError("请先选择支持图片的直连视觉通道；未选择时不会调用模型。人工复述、保存与导出仍可照常使用。");
      return;
    }
    if (runStep1 && visualNeedsConfirmation && !visualConfirmChecked) {
      setLocalError("所选通道未标明支持图片：请先勾选“我确认所选模型支持图片输入”，否则不会手动发起调用。人工复述与导出仍可照常使用。");
      return;
    }
    const seq = ++actionSeqRef.current;
    setBusy(runStep1 ? "ai" : "new"); setLocalError(""); setNote("");
    try {
      // 默认不调用 AI：只有用户显式点击“手动触发 AI 视觉盲审第一步”才传入 runStep1=true。
      // 不携带任何默认/流水线文本组合；仅提交用户在下拉中明确选择的视觉通道。
      const created = await api.createBlindReview(episodeId, {
        mode,
        runStep1,
        ...(runStep1 && selectedVisualProfile ? { profileId: selectedVisualProfile.id } : {}),
      });
      if (actionSeqRef.current !== seq) return;
      remote.setData((current) => {
        const existing = current?.reviews ?? [];
        return { reviews: [created.review, ...existing.filter((item) => item.id !== created.review.id)], latest: created.review };
      });
      setSelectedReviewId(created.review.id);
      previousReviewId.current = null;
      setNote(runStep1
        ? (created.review.degradedReason ? created.review.degradedReason : "已手动触发视觉通道完成第一步盲审复述，请核对/补充后进入第二步规则初筛。")
        : "已创建全新上下文的盲审材料（不含原剧本、分镜标题/提示词或剧情预期）。默认不调用 AI，可人工填写复述后再比对。");
    } catch (error) {
      if (actionSeqRef.current === seq) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (actionSeqRef.current === seq) setBusy("");
    }
  };

  const submitRetelling = async (compare: boolean) => {
    if (!review || busy) return;
    const seq = actionSeqRef.current;
    const reviewId = review.id;
    setBusy(compare ? "compare" : "save"); setLocalError(""); setNote("");
    try {
      let current = await api.submitBlindRetelling(reviewId, {
        sequenceSummary: summary,
        motives: parseMotiveLines(motivesText),
        confusions: parseConfusionLines(confusionsText),
      });
      if (actionSeqRef.current !== seq) return;
      if (compare) {
        current = await api.compareBlindReview(reviewId);
        if (actionSeqRef.current !== seq) return;
        setNote("第二步已按规则初筛完成比对（确定性规则，不是人工审片结论）；请查看问题时间与修复方式。");
      } else setNote("复述已保存；可继续对照原剧本。");
      remote.setData((data) => data ? {
        ...data,
        latest: current.review,
        reviews: data.reviews.map((item) => item.id === current.review.id ? current.review : item),
      } : data);
      previousReviewId.current = current.review.id;
    } catch (error) {
      if (actionSeqRef.current === seq) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (actionSeqRef.current === seq) setBusy("");
    }
  };

  const exportPacket = async () => {
    if (!review) return;
    const seq = actionSeqRef.current;
    setBusy("export"); setLocalError("");
    try {
      const exported = await api.exportBlindReview(review.id);
      if (actionSeqRef.current !== seq) return;
      const blob = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `blind-audience-${review.mode}-${review.id}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setNote("已导出盲审材料（仅按顺序的可见画面/可听文本与填写模板，不含原剧本、分镜标题或提示词）。");
    } catch (error) {
      if (actionSeqRef.current === seq) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (actionSeqRef.current === seq) setBusy("");
    }
  };

  const comparison = review?.comparison ?? null;
  const aiChannelReason = profilesRemote.loading
    ? "正在读取可用通道…"
    : profilesRemote.error
      ? `无法读取可用通道：${profilesRemote.error}。AI 视觉盲审已禁用，人工复述与导出仍可照常使用。`
      : visualProfileOptions.length === 0
        ? "当前没有可用的支持图片直连视觉通道；AI 按钮已禁用。人工复述、保存、规则初筛与导出仍可照常使用。"
        : !selectedVisualProfile
          ? "尚未选择视觉通道：请先在下拉中选择；默认未选，AI 按钮保持禁用且不会调用模型。"
          : visualNeedsConfirmation && !visualConfirmChecked
            ? "所选通道未标明支持图片：请勾选“我确认所选模型支持图片输入”后才能手动发起；未勾选不会调用模型。"
            : "";

  return (
    <section className="card previs-panel" style={{ borderColor: "#3d4453", marginBottom: 14 }}>
      <div className="between previs-compact-head" style={{ flexWrap: "wrap", gap: 10 }}>
        <div>
          <span className="prompt-engine-kicker">BLIND AUDIENCE · 独立观众盲审</span>
          <h2 style={{ margin: "4px 0" }}>新上下文只看画面与可听内容，再对照原剧本</h2>
          <p className="hint" style={{ margin: 0 }}>
            预演支持单幅或四格字幕；正式片只抽帧、未听音。第一步不提供原剧本、分镜标题/提示词或前文；第二步对照原剧本做规则初筛。创建材料默认不调用 AI。
          </p>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          <select aria-label="盲审模式" value={mode} onChange={(e) => setMode(e.target.value === "final" ? "final" : "previs")}>
            <option value="previs">预演（单幅或四格字幕）</option>
            <option value="final">正式片（只抽帧，未听音）</option>
          </select>
          <label className="hint previs-record-select">盲审视觉通道（默认未选）
            <select aria-label="盲审视觉通道" value={selectedVisualProfile?.id ?? ""}
              onChange={(e) => { setVisualProfileId(e.target.value); setVisualConfirmChecked(false); setLocalError(""); setNote(""); }}>
              <option value="">未选择（不调用模型）</option>
              {visualProfileOptions.map(({ profile, support }) => (
                <option key={profile.id} value={profile.id}>{profile.label}{support === "unknown" ? "（图片支持待确认）" : ""}</option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={busy !== ""} onClick={() => void createReview(false)}>{busy === "new" ? "创建中…" : "新建盲审材料（人工，默认）"}</button>
          <button className="ghost" disabled={busy !== "" || profilesRemote.loading || !selectedVisualProfile || (visualNeedsConfirmation && !visualConfirmChecked)} onClick={() => void createReview(true)}
            title={aiChannelReason || "仅在你手动点击时调用所选直连视觉通道，可能产生调用费用；不会自动执行或覆盖选片"}>
            {busy === "ai" ? "视觉盲审中…" : "手动触发 AI 视觉盲审第一步"}
          </button>
        </div>
      </div>
      {visualNeedsConfirmation && (
        <label className="hint previs-check" style={{ marginTop: 6 }}>
          <input type="checkbox" checked={visualConfirmChecked} onChange={(e) => setVisualConfirmChecked(e.target.checked)} /> 我确认所选模型支持图片输入
        </label>
      )}
      <p className="hint" style={{ margin: "8px 0 0" }}>
        请选择支持图片输入的直连视觉通道；已停用或明确不支持图片的通道不会列出，支持情况未标明的会标注“图片支持待确认”，需勾选确认后才能手动发起。无法读取真实音轨，仅提供抽样画面与字幕/文本记录；手动调用可能产生费用。人工复述、保存与导出始终可用。
      </p>
      {aiChannelReason && (
        <p className="hint" style={{ margin: "4px 0 0", color: profilesRemote.loading ? "#97a4b3" : "#e5b567" }}>⚠ {aiChannelReason}</p>
      )}
      {(mode === "final" || review?.mode === "final") && (
        <p className="hint previs-final-note">
          <strong>正式片：</strong>只抽帧、未听音；声音信息仅来自字幕/文本记录。
        </p>
      )}
      {reviews.length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
          <label className="hint previs-record-select">切换盲审记录
            <select aria-label="切换盲审记录" value={review?.id ?? ""} onChange={(e) => selectReview(e.target.value)}>
              {reviews.map((item) => (
                <option key={item.id} value={item.id}>
                  {new Date(item.createdAt).toLocaleString("zh-CN")} · {item.mode === "final" ? "正式片" : "预演"} · {blindReviewStatusLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <span className="hint">共 {reviews.length} 条记录；切换记录会清空旧编辑状态并按该记录加载复述。</span>
        </div>
      )}
      <ErrorLine text={localError || remote.error} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      {review && (
        <div style={{ marginTop: 10 }}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span className={`tag ${review.stale ? "err" : review.status === "compared" ? "ok" : "warn"}`}>
              {blindReviewStatusLabel(review)}
            </span>
            <span className="hint">模式：{review.mode === "previs" ? "预演（单幅或四格字幕）" : "正式片（只抽帧，未听音）"} · 可见片段 {review.packet.visible.length} · 可听/字幕 {review.packet.audible.length} · 总时长 {(review.packet.totalDurationMs / 1000).toFixed(1)}s</span>
            <span className="hint">视觉通道：【{review.reviewedVisual ? (review.mode === "final" ? "已查看按顺序抽样帧（未听音）" : "已查看按顺序画面/抽样帧") : "未由系统观看全片（人工/降级）"}】</span>
            <button className="ghost" disabled={busy !== ""} onClick={() => void exportPacket()}>导出盲审材料</button>
          </div>
          {review.stale && review.staleReasons.map((reason, index) => <p key={index} className="hint" style={{ color: "#ff8b8b" }}>⚠ {reason}</p>)}
          {review.degradedReason && <p className="hint" style={{ color: "#e5b567" }}>诚实降级说明：{review.degradedReason}</p>}
          {review.packet.visible.some((item) => !item.hasFrame) && (
            <p className="hint" style={{ color: "#e5b567" }}>⚠ 有 {review.packet.visible.filter((item) => !item.hasFrame).length} 个可见片段缺少画面，系统不会声称已看全片。</p>
          )}
          <details style={{ marginTop: 6 }}>
            <summary>盲审材料（不含原剧本/分镜标题/提示词/剧情预期）</summary>
            <div className="hint" style={{ marginTop: 4 }}>
              {review.packet.visible.map((segment) => (
                <div key={`v-${segment.order}`}>
                  {segment.frameLabel} · {segment.kind === "video-clip" ? "抽帧画面" : "关键帧面板"} · {(segment.startMs / 1000).toFixed(1)}–{(segment.endMs / 1000).toFixed(1)}s · {segment.hasFrame ? "有画面" : "缺画面"}
                </div>
              ))}
              {review.packet.audible.slice(0, 40).map((cue) => (
                <div key={`a-${cue.order}`}>
                  {(cue.startMs / 1000).toFixed(1)}s [{AUDIBLE_KIND_LABEL[cue.kind] ?? cue.kind}] {cue.speaker ? `${cue.speaker}：` : ""}{cue.text}
                </div>
              ))}
            </div>
          </details>
          {review.stale ? (
            <p className="hint" style={{ color: "#e5b567" }}>内容已变化，原复述与比对已失效；请点击上方“新建盲审材料（人工，默认）”重新开始，不会复用旧上下文。</p>
          ) : (
            <>
              <div className="grid cols-2" style={{ marginTop: 8, gap: 10 }}>
                <label className="assembly-field">观众复述（按顺序描述看到的画面、听到的内容与理解到的因果）
                  <textarea rows={4} value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="例如：她跪在殿中拿父亲功劳求情，太子说更不能留他，她随后垂下眼握紧玉佩退下……" />
                </label>
                <label className="assembly-field">人物动机（每行：角色|动机|时间秒，可选）
                  <textarea rows={4} value={motivesText} onChange={(e) => setMotivesText(e.target.value)} placeholder="功臣之女|想用父亲救主之功救父亲|12" />
                </label>
                <label className="assembly-field">困惑点（每行：时间秒|哪里看不懂）
                  <textarea rows={3} value={confusionsText} onChange={(e) => setConfusionsText(e.target.value)} placeholder="28|她说这一次，我不知道指哪一次" />
                </label>
                <div>
                  <p className="hint">复述可来自人工填写、导出后回填，或由你手动触发的 AI 第一步生成；未观看全片时系统会明确标注，不冒充已看全片。比对环节是规则初筛，不是 AI 主观结论。</p>
                  <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                    <button className="ghost" disabled={busy !== ""} onClick={() => void submitRetelling(false)}>{busy === "save" ? "保存中…" : "保存复述"}</button>
                    <button className="primary" disabled={busy !== ""} onClick={() => void submitRetelling(true)}>{busy === "compare" ? "初筛中…" : "提交复述并对照原剧本（规则初筛）"}</button>
                  </div>
                </div>
              </div>
              {comparison && (
                <div style={{ marginTop: 10 }}>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <strong>第二步规则初筛比对结果 · 理解覆盖初筛 {comparison.understandingScore}%</strong>
                    <span className="tag">规则初筛</span>
                    <span className="hint">理解事实 {comparison.understoodFacts.length} · 遗漏 {comparison.missedFacts.length} · 问题 {comparison.issues.length} · 有意留白 {comparison.intentionalAmbiguities.length}</span>
                  </div>
                  <p className="hint">规则初筛：按关键词覆盖与因果事实做确定性规则比对，不是人工审片结论；{review.mode === "final" ? "正式片只抽帧、未听音。" : "预演基于单幅或四格字幕。"}</p>
                  <p className="hint">{comparison.caveat}</p>
                  {comparison.issues.length === 0 && <p className="hint" style={{ color: "#3ecf8e" }}>规则初筛未发现漏戏或非有意困惑，仍请人工复核。</p>}
                  {comparison.issues.map((issue, index) => (
                    <div key={index} className="card" style={{ marginTop: 6, background: "#12151b" }}>
                      <span className={`tag ${issue.kind === "intentional-ambiguity" ? "accent" : issue.kind === "missing-beat" ? "err" : "warn"}`} style={{ marginRight: 6 }}>
                        {issue.kind === "missing-beat" ? "漏戏/缺口" : issue.kind === "intentional-ambiguity" ? "有意留白" : issue.kind === "motive-unclear" ? "动机不清" : "非有意困惑"}
                      </span>
                      {issue.timeMs !== null && <b>{(issue.timeMs / 1000).toFixed(1)}s </b>}
                      {issue.shotCode && <b>{issue.shotCode} </b>}
                      {issue.description}
                      <div className="hint">修复方式：{issue.fix}</div>
                    </div>
                  ))}
                  {comparison.missedFacts.length > 0 && (
                    <details style={{ marginTop: 6 }}>
                      <summary>遗漏的剧情事实</summary>
                      {comparison.missedFacts.map((fact) => (
                        <div key={fact.nodeId} className="hint">• {fact.shotCode ? `${fact.shotCode} ` : ""}「{fact.summary}」</div>
                      ))}
                    </details>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {!review && !remote.loading && <p className="hint" style={{ marginTop: 8 }}>本集该模式还没有盲审记录。点击“新建盲审材料（人工，默认）”准备材料（不调用 AI），或手动触发 AI 视觉盲审第一步。</p>}
    </section>
  );
}

export function AssemblyPrevisReworkPanel({ assemblyId }: { assemblyId: string }) {
  const remote = useRemote<{ review: AssemblyPrevisReview }>(() => api.assemblyPrevisRework(assemblyId), [assemblyId]);
  const review = remote.data?.review ?? null;
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  const [note, setNote] = useState("");
  const [repairPlan, setRepairPlan] = useState<Awaited<ReturnType<typeof api.prepareLocalShotRepair>>["plan"] | null>(null);
  const [versions, setVersions] = useState<Awaited<ReturnType<typeof api.assemblyVersions>>["versions"]>([]);
  const [diff, setDiff] = useState<Awaited<ReturnType<typeof api.assemblyVersions>>["diff"]>(null);
  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("current");

  const loadVersions = async (from?: string, to?: string) => {
    try {
      const result = await api.assemblyVersions(assemblyId, from, to);
      setVersions(result.versions);
      setDiff(result.diff);
      setFromId(from ?? result.versions.find((item) => !item.isCurrent)?.id ?? "current");
      setToId(to ?? "current");
    } catch (error) { setLocalError(error instanceof Error ? error.message : String(error)); }
  };

  useEffect(() => {
    setBusy("");
    setLocalError("");
    setNote("");
    setRepairPlan(null);
    setVersions([]);
    setDiff(null);
    setFromId("");
    setToId("current");
    void loadVersions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assemblyId]);

  const prepare = async (shotId: string, fix: string) => {
    if (busy) return;
    setBusy("repair"); setLocalError(""); setNote("");
    try {
      const result = await api.prepareLocalShotRepair(assemblyId, shotId, fix);
      setRepairPlan(result.plan);
      setNote("已准备单镜修复计划；不会自动提交付费生成或覆写已确认素材。");
    } catch (error) { setLocalError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(""); }
  };

  const compare = async () => {
    if (busy) return;
    setBusy("versions"); setLocalError("");
    try { await loadVersions(fromId, toId); }
    finally { setBusy(""); }
  };

  return (
    <section className="card previs-panel" style={{ borderColor: "#3d4453", marginBottom: 14 }}>
      <div className="between previs-compact-head" style={{ flexWrap: "wrap", gap: 8 }}>
        <div>
          <span className="prompt-engine-kicker">ASSEMBLY PREVIS REWORK · 总装连续性与局部返工</span>
          <h2 style={{ margin: "4px 0" }}>相邻切点连续性、保护区、补镜建议与版本对比</h2>
          <p className="hint" style={{ margin: 0 }}>结合总装 AI 导演与现有非破坏 EDL；高风险建议只提供跳转/修复计划，不擅自触发付费生成或覆写确认素材。</p>
        </div>
        <button className="ghost" disabled={busy !== ""} onClick={() => { void remote.reload().catch(() => {}); void loadVersions(); }}>刷新检查</button>
      </div>
      <ErrorLine text={localError || remote.error} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      {review && (
        <>
          <p className="hint" style={{ color: "#79b8ff" }}>{review.safety.note}</p>
          {review.protectionZones.length > 0 && (
            <details className="previs-disclosure">
              <summary>剧情关键/无声反应保护区（{review.protectionZones.length}）</summary>
              {review.protectionZones.map((zone) => (
                <div key={zone.id} className="hint">
                  ⛨ {zone.shotCode} {(zone.assemblyStartMs / 1000).toFixed(1)}–{(zone.assemblyEndMs / 1000).toFixed(1)}s · {zone.kind === "silent-reaction" ? "无声反应保护" : "剧情关键"} · {zone.reason}
                </div>
              ))}
            </details>
          )}
          <div style={{ marginTop: 10 }}>
            <strong>审片问题与补镜/修复建议（{review.suggestions.length}）</strong>
            {review.suggestions.length === 0 && <p className="hint" style={{ color: "#3ecf8e" }}>当前相邻切点未发现连续性/因果风险。</p>}
            {review.suggestions.map((suggestion) => (
              <div key={suggestion.id} className="card" style={{ marginTop: 6, background: "#12151b" }}>
                <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  <span className={`tag ${suggestion.severity === "error" ? "err" : suggestion.severity === "warning" ? "warn" : ""}`}>
                    {suggestion.protected ? "受保护" : suggestion.kind === "insert-shot" ? "补镜建议" : suggestion.kind === "keep-protected" ? "保护区禁止删剪" : suggestion.kind === "causality-gap" ? "因果缺口" : suggestion.kind === "continuity-risk" ? "连续性风险" : "单镜修复"}
                  </span>
                  {suggestion.shotCode && <b>{suggestion.shotCode}</b>}
                  {suggestion.assemblyStartMs !== undefined && <span className="hint">总装时间 {(suggestion.assemblyStartMs / 1000).toFixed(1)}s</span>}
                  {suggestion.jumpHref && <a href={suggestion.jumpHref}>跳转到分镜 ›</a>}
                </div>
                <div>{suggestion.message}</div>
                <div className="hint">处理方式：{suggestion.fix}</div>
                {suggestion.shotId && (
                  <div className="row" style={{ marginTop: 6 }}>
                    <button className="ghost" disabled={busy !== ""} onClick={() => void prepare(suggestion.shotId!, suggestion.fix)}>
                      {busy === "repair" ? "准备中…" : "准备单镜修复（不自动付费）"}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          {repairPlan && (
            <div className="card" style={{ marginTop: 10, background: "#101b17", borderColor: "#2f6b54" }}>
              <strong>单镜修复计划 · {repairPlan.shotCode} {repairPlan.title}</strong>
              {repairPlan.protected && <div className="hint" style={{ color: "#e5b567" }}>⛨ 该镜在剧情关键/无声反应保护区：请优先补足反应与因果证据，不要用删剪/加速跳过。</div>}
              <div className="hint">修复要求：{repairPlan.instructions}</div>
              <div className="hint">现有提示词：{repairPlan.existingPrompt || "（空）"}</div>
              <div className="hint">现有优选素材：{repairPlan.currentVideoAssetId ? `视频 ${repairPlan.currentVideoAssetId}` : "无优选视频"} / {repairPlan.currentKeyframeAssetId ? `关键帧 ${repairPlan.currentKeyframeAssetId}` : "无优选关键帧"}（不会被自动覆写）</div>
              <div className="hint">{repairPlan.note}</div>
              <div className="row" style={{ marginTop: 6 }}>
                <a className="btn primary" href={repairPlan.href}>前往单镜工作台修复（需手动确认生成）</a>
                <button className="ghost" onClick={() => setRepairPlan(null)}>关闭</button>
              </div>
            </div>
          )}
          <div style={{ marginTop: 12 }}>
            <strong>版本前后对比（复用非破坏 EDL 历史）</strong>
            <div className="row" style={{ gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              <select value={fromId} onChange={(e) => setFromId(e.target.value)}>
                {versions.map((version) => <option key={version.id} value={version.id}>{version.isCurrent ? "当前剪辑" : `${version.label} · ${new Date(version.createdAt).toLocaleString("zh-CN")}`}</option>)}
              </select>
              <span>→</span>
              <select value={toId} onChange={(e) => setToId(e.target.value)}>
                {versions.map((version) => <option key={version.id} value={version.id}>{version.isCurrent ? "当前剪辑" : `${version.label} · ${new Date(version.createdAt).toLocaleString("zh-CN")}`}</option>)}
              </select>
              <button className="ghost" disabled={busy !== ""} onClick={() => void compare()}>{busy === "versions" ? "对比中…" : "对比所选版本"}</button>
            </div>
            {versions.length <= 1 && <p className="hint">还没有历史 EDL 版本；保存剪辑或自动应用修改后会出现可对比版本。</p>}
            {diff && (
              <div style={{ marginTop: 6 }}>
                <div className="hint">{diff.fromLabel} → {diff.toLabel}：新增 {diff.summary.added} · 移除 {diff.summary.removed} · 修改 {diff.summary.changed}{diff.summary.reordered ? " · 顺序变化" : ""}</div>
                {diff.changes.map((change, index) => (
                  <div key={index} className="hint">• 【{DIFF_KIND_LABEL[change.kind] ?? change.kind}】{change.shotCode} {change.title}：{change.detail}</div>
                ))}
                {diff.changes.length === 0 && <div className="hint">两个版本没有片段差异。</div>}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

void DEFAULT_EPISODE_PACING;
void activePanelAt;
