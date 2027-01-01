/** 导演预演画布与整集动态分镜的共享数据结构（前后端复用）。 */
export type PrevisNodeType = "scene" | "shot" | "causality" | "asset" | "timeline";

export type PrevisCanvasNode = {
  id: string;
  type: PrevisNodeType;
  label: string;
  sublabel?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  shotCode?: string;
  sceneId?: string;
  causalityNodeId?: string;
  assetId?: string;
  refId?: string;
  status?: "ok" | "warning" | "error" | "missing";
  detail?: Record<string, unknown>;
};

export type PrevisEdgeKind =
  | "scene-shot" | "shot-causality" | "causality-dependency" | "shot-asset"
  | "timeline-shot" | "manual";

export type PrevisCanvasEdge = {
  id: string;
  from: string;
  to: string;
  kind: PrevisEdgeKind;
  label?: string;
  evidence?: string;
  manual?: boolean;
  note?: string;
  status?: "ok" | "warning" | "error";
};

export type PrevisRisk = {
  id: string;
  /** 稳定问题代码（例如 MISSING_REACTION），界面与测试不要依赖中文文案。 */
  code?: string;
  kind: "causality" | "character" | "prop" | "action" | "ambient-audio" | "state-anomaly" | "missing-keyframe" | "stale" | "manual-link";
  severity: "info" | "warning" | "error";
  message: string;
  shotCode?: string;
  timeSec?: number;
  nodeId?: string;
  causalityNodeId?: string;
  suggestion?: string;
  protected?: boolean;
};

export type PrevisProtectionZone = {
  id: string;
  kind: "narrative-critical" | "silent-reaction";
  shotCode: string;
  startMs: number;
  endMs: number;
  reason: string;
};

export type PrevisKeyframePanel = {
  role: string;
  position: string;
  description: string;
};

export type PrevisAnimaticPanelSegment = {
  startMs: number;
  endMs: number;
  panelIndex: number;
  role: string;
  position: string;
  /** full 表示单幅原图完整展示；其余四种表示 2×2 四格中的真实位置。 */
  crop: "full" | "top-left" | "top-right" | "bottom-left" | "bottom-right";
};

export type PrevisSpeechCue = {
  id: string;
  kind: "dialogue" | "narration" | "subtitle";
  speaker?: string;
  text: string;
  shotCode: string;
  shotId: string;
  startMs: number;
  endMs: number;
  /** 相对本镜开始时间，便于分镜内定位。 */
  localStartMs: number;
  localEndMs: number;
};

export type PrevisSfxCue = {
  id: string;
  label: string;
  shotCode: string;
  startMs: number;
  endMs: number;
  source: "spec" | "manual";
};

export type PrevisAnimaticShot = {
  shotId: string;
  shotCode: string;
  title: string;
  ord: number;
  sceneId: string | null;
  startMs: number;
  endMs: number;
  durationMs: number;
  keyframeAssetId: string | null;
  keyframeUrl: string | null;
  hasKeyframe: boolean;
  hasVideo: boolean;
  videoAssetId: string | null;
  panels: PrevisKeyframePanel[];
  panelSegments: PrevisAnimaticPanelSegment[];
  dialogue: PrevisSpeechCue[];
  narration: PrevisSpeechCue[];
  subtitles: PrevisSpeechCue[];
  protectionZones: PrevisProtectionZone[];
  silentReactionProtected: boolean;
  warnings: string[];
};

export type PrevisAnimatic = {
  episodeId: string;
  durationMs: number;
  shots: PrevisAnimaticShot[];
  scenes: Array<{ id: string; title: string; startMs: number; endMs: number; shotCodes: string[] }>;
  sfxCues: PrevisSfxCue[];
  protectionZones: PrevisProtectionZone[];
  audio: {
    /** 浏览器本地临时参考音轨只在前端存在；后端最多记录人工参考音轨标签。 */
    referenceLabel: string | null;
    hasNarrationOrDialogue: boolean;
    localSpeechRecommended: boolean;
  };
  warnings: string[];
};

export type PrevisManualState = {
  edges: Array<{
    id: string;
    from: string;
    to: string;
    label: string;
    evidence: string;
    note: string;
    createdAt: string;
  }>;
  evidence: Record<string, string>;
  nodeNotes: Record<string, string>;
  positions: Record<string, { x: number; y: number }>;
  sfxCues: Array<{ id: string; label: string; shotCode: string; startMs: number; endMs: number }>;
  referenceAudioLabel: string | null;
  protectedShotCodes: string[];
};

export type PrevisCanvas = {
  episodeId: string;
  dramaId: string;
  generatedAt: string;
  stale: boolean;
  staleReasons: string[];
  nodes: PrevisCanvasNode[];
  edges: PrevisCanvasEdge[];
  risks: PrevisRisk[];
  manual: PrevisManualState;
  animatic: PrevisAnimatic;
  causalityStatus: string;
  sourceHash: string;
  shotsHash: string;
};
