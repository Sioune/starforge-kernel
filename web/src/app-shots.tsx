import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { mediaUrl } from "./media-source.ts";
import { createDraftReadFence, type DraftReadToken } from "./draft-read-fence.ts";
import { restorablePromptJob } from "./prompt-result-tracking.ts";
import { keyframeSelectionState } from "./keyframe-selection-state.ts";
import { startPolling } from "./polling.ts";
import { IdentityDecisionCard } from "./identity-decision-card.tsx";
import { nativeImageRetryPresentation } from "./native-image-retry.ts";
import { keyframeQcRetryPresentation } from "./keyframe-qc-retry.ts";
import { api, type Asset, type JimengBrowserTask, type Job, type PromptPanel, type ShotAssetRef, type Rejection } from "./api.ts";
import { ShotVideoClipEditor } from "./ShotVideoClipEditor.tsx";
import { resolveAutomationMode } from "../../src/shared/automation-mode.ts";
import { canResumeJimengPreparation } from "../../src/shared/jimeng-recovery.ts";
import { useManagementConfirmation, useAsync, useEnginePreference, JIMENG_VIDEO_MODELS, JIMENG_LATEST_VIDEO_MODEL, isJimengVideoAdapter, isJimengVideoProfileId, ProjectScopeContext, profilesForMode, stripClientReferenceManifests, Crumbs, ErrorLine, engineProfileLabel, RejectionRemediationNotice, ReferencePackingPreviewCard, JobRow, AssetCard, RejectionListCard } from "./app-shared.tsx";
import { PropContinuityCard, AssetRefPanel, ReferencePanel } from "./app-episode.tsx";

type ShotDraftField = "prompt" | "keyframe" | "video";
type PromptDraftResult = { prompt: string; panels?: PromptPanel[]; sourceSignature?: string; referenceManifest?: string };

export function ShotWorkbench({ shotId, reviewJobId }: { shotId: string; reviewJobId?: string }) {
  const { requestConfirmation, confirmationDialog } = useManagementConfirmation();
  const { data, error, reload } = useAsync(() => api.shot(shotId), [shotId]);
  const continuity = useAsync(() => api.shotContinuity(shotId), [shotId]);
  const [sceneBusy, setSceneBusy] = useState(false);
  const [sceneError, setSceneError] = useState("");
  const [firstFrameBusy, setFirstFrameBusy] = useState(false);
  const [firstFrameBaseId, setFirstFrameBaseId] = useState("");
  const [firstFrameNote, setFirstFrameNote] = useState("");
  useEffect(() => { setFirstFrameBaseId(""); setFirstFrameNote(""); setSceneError(""); }, [shotId]);
  const [prompt, setPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyKind, setBusyKind] = useState("");
  const [promptError, setPromptError] = useState("");
  const [promptSaveNote, setPromptSaveNote] = useState("");
  const [keyframeError, setKeyframeError] = useState("");
  const [videoError, setVideoError] = useState("");
  const [manualKeyframeRequest, setManualKeyframeRequest] = useState<{ assetId: string; nonce: number } | null>(null);
  const [videoAuditRetryJobId, setVideoAuditRetryJobId] = useState("");
  const [keyframeAssetError, setKeyframeAssetError] = useState("");
  const [keyframeAssetNote, setKeyframeAssetNote] = useState("");
  const [videoAssetError, setVideoAssetError] = useState("");
  const [videoUploadBusy, setVideoUploadBusy] = useState(false);
  const [deletingVideoId, setDeletingVideoId] = useState("");
  const [identityQcBusy, setIdentityQcBusy] = useState("");
  const [keyframeQcBusy, setKeyframeQcBusy] = useState("");
  const [refineBusy, setRefineBusy] = useState(false);
  const [refineNote, setRefineNote] = useState("");
  const [refineError, setRefineError] = useState("");
  const [refineBaseId, setRefineBaseId] = useState("");
  const [refinePanel, setRefinePanel] = useState<"auto" | "whole" | "top-left" | "top-right" | "bottom-left" | "bottom-right">("auto");
  const [videoUploadNote, setVideoUploadNote] = useState("");
  const [selectUploadedVideo, setSelectUploadedVideo] = useState(true);
  const [rejectError, setRejectError] = useState("");
  const [textOutput, setTextOutput] = useState("");
  const [keyframePrompt, setKeyframePrompt] = useState("");
  const [videoPrompt, setVideoPrompt] = useState("");
  const [videoSource, setVideoSource] = useState<{ signature?: string; manifest?: string }>({});
  const [videoPromptModelDraft, setVideoPromptModelDraft] = useState("");
  const [panels, setPanels] = useState<PromptPanel[]>([]);
  const draftFence = useMemo(() => createDraftReadFence<ShotDraftField>(), [shotId]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const [deferredPromptResults, setDeferredPromptResults] = useState<Partial<Record<"keyframe" | "video", {
    result: PromptDraftResult; videoModel?: string;
  }>>>({});
  const lastAppliedResults = useRef<Partial<Record<"keyframe" | "video", {
    result: PromptDraftResult; videoModel?: string; read: DraftReadToken<ShotDraftField>;
  }>>>({});
  const acceptPromptResult = useCallback((target: "keyframe" | "video", result: PromptDraftResult,
    read: DraftReadToken<ShotDraftField>, videoModel?: string) => {
    if (!draftFence.canApply(read)) {
      const previous = lastAppliedResults.current[target];
      if (previous && draftFence.canApply(previous.read) && previous.videoModel === videoModel
        && previous.result.prompt === result.prompt
        && previous.result.sourceSignature === result.sourceSignature
        && previous.result.referenceManifest === result.referenceManifest
        && JSON.stringify(previous.result.panels ?? []) === JSON.stringify(result.panels ?? [])) return true;
      setDeferredPromptResults(current => ({ ...current, [target]: { result, videoModel } }));
      (target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote)("任务结果已完成；当前手动修改已保留，可查看结果后自行载入。");
      return false;
    }
    draftFence.changed(target);
    lastAppliedResults.current[target] = { result, videoModel, read: draftFence.capture(target, true) };
    if (target === "keyframe") {
      setKeyframePrompt(result.prompt); setPanels(result.panels ?? []);
    } else {
      setVideoPrompt(result.prompt);
      setVideoSource({ signature: result.sourceSignature, manifest: result.referenceManifest });
      if (videoModel !== undefined) setVideoPromptModelDraft(videoModel);
    }
    setDeferredPromptResults(current => ({ ...current, [target]: undefined }));
    return true;
  }, [draftFence]);
  const [keyframePromptProfileId, setKeyframePromptProfileId] = useEnginePreference(
    "kernel.engine.keyframe-prompt.text",
    "text-codex-local",
  );
  const [videoPromptProfileId, setVideoPromptProfileId] = useEnginePreference(
    "kernel.engine.video-prompt.text",
    "text-codex-local",
  );
  const [imageProfileId, setImageProfileId] = useEnginePreference("kernel.engine.keyframe.image", "image-codex-local");
  const [videoProfileId, setVideoProfileId] = useEnginePreference("kernel.engine.video.generate", "video-ark");
  const [jimengVideoModel, setJimengVideoModel] = useEnginePreference(
    "kernel.engine.video.jimeng-model",
    JIMENG_LATEST_VIDEO_MODEL,
  );
  type PromptTracking = { id: string; target: "keyframe" | "video"; videoModel?: string; draftRead?: DraftReadToken<ShotDraftField>; readOnly?: boolean };
  const [codexPromptJob, setCodexPromptJob] = useState<PromptTracking | null>(null);
  const [remediationAssetBusy, setRemediationAssetBusy] = useState(false);
  const [remediationAssetsPending, setRemediationAssetsPending] = useState(false);
  const [keyframeWriteNote, setKeyframeWriteNote] = useState("");
  const [videoWriteNote, setVideoWriteNote] = useState("");
  const [jimengTask, setJimengTask] = useState<JimengBrowserTask | null>(null);
  const [jimengTaskPending, setJimengTaskPending] = useState(false);
  const [jimengTaskError, setJimengTaskError] = useState("");
  const [jimengControlBusy, setJimengControlBusy] = useState("");
  const [jimengManualResolveBusy, setJimengManualResolveBusy] = useState(false);
  const [jimengQueuePosition, setJimengQueuePosition] = useState<number | null>(null);
  const [jimengQueueDepth, setJimengQueueDepth] = useState<number | null>(null);
  const [activeReviewTarget, setActiveReviewTarget] = useState<"keyframe" | "video" | null>(null);
  const [videoCopied, setVideoCopied] = useState(false);
  const [rejectingAsset, setRejectingAsset] = useState<Asset | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [videoRepairScope, setVideoRepairScope] = useState<"motion" | "reference" | "story" | "technical">("motion");
  const [rejectBusy, setRejectBusy] = useState(false);
  const promptLoaded = useRef("");
  const restoredReviewJob = useRef("");
  const restoredRemediationPrompt = useRef("");
  const keyframeReviewRef = useRef<HTMLDivElement>(null);
  const videoReviewRef = useRef<HTMLDivElement>(null);
  const writePromptInFlight = useRef(false);
  const promptProfiles = useAsync(() => api.profilesByCapability("text"), []);
  const project = useContext(ProjectScopeContext);
  const automationMode = resolveAutomationMode(project.enginePreferences);
  const imageProfiles = useAsync(() => api.profilesByCapability("image"), []);
  const allowedPromptProfiles = profilesForMode(promptProfiles.data?.profiles ?? [], automationMode, "text");
  const allowedImageProfiles = profilesForMode(imageProfiles.data?.profiles ?? [], automationMode, "image");
  const videoProfiles = useAsync(() => api.profilesByCapability("video"), []);
  const selectedKeyframePromptProfile = (promptProfiles.data?.profiles ?? []).find((profile) => profile.id === keyframePromptProfileId);
  const selectedVideoPromptProfile = (promptProfiles.data?.profiles ?? []).find((profile) => profile.id === videoPromptProfileId);
  const keyframePromptUsesCodex = selectedKeyframePromptProfile?.adapter === "codex-agent" || selectedKeyframePromptProfile?.adapter === "antigravity-agent" || keyframePromptProfileId === "text-codex-local";
  const videoPromptUsesCodex = selectedVideoPromptProfile?.adapter === "codex-agent" || selectedVideoPromptProfile?.adapter === "antigravity-agent" || videoPromptProfileId === "text-codex-local";
  const selectedImageProfile = (imageProfiles.data?.profiles ?? []).find((profile) => profile.id === imageProfileId);
  const imageUsesCodex = selectedImageProfile?.adapter === "codex-image-agent" || selectedImageProfile?.adapter === "antigravity-image-agent" || selectedImageProfile?.adapter === "gemini-app-image-agent" || imageProfileId === "image-codex-local";
  const selectedVideoProfile = (videoProfiles.data?.profiles ?? []).find((profile) => profile.id === videoProfileId);
  const videoUsesJimeng = isJimengVideoAdapter(selectedVideoProfile?.adapter) || isJimengVideoProfileId(videoProfileId);
  const selectedJimengVideoModel = JIMENG_VIDEO_MODELS.find((model) => model === jimengVideoModel)
    ?? JIMENG_LATEST_VIDEO_MODEL;
  const jimengUsesCli = selectedVideoProfile?.adapter === "dreamina-canvas-cli" || videoProfileId === "video-jimeng-cli";
  const currentVideoModel = videoUsesJimeng
    ? selectedJimengVideoModel
    : String(selectedVideoProfile?.config.model ?? "");
  const videoPromptModelChanged = Boolean(
    videoPromptModelDraft && currentVideoModel && videoPromptModelDraft !== currentVideoModel,
  );
  const videoPromptModelUnknown = Boolean(videoPrompt.trim() && !videoPromptModelDraft && currentVideoModel);
  // Browser tasks keep their dedicated task-card/poller. CLI jobs are normal
  // async jobs but still block duplicate submissions while they are active.
  const latestJimengJob = data?.jobs.find((job) => job.adapter === "jimeng-browser");
  const activeBrowserJimengJob = data?.jobs.find((job) =>
    job.adapter === "jimeng-browser" && (job.status === "queued" || job.status === "running"),
  );
  const activeJimengJob = data?.jobs.find((job) =>
    isJimengVideoAdapter(job.adapter) && (job.status === "queued" || job.status === "running"),
  );
  const jimengTaskActive = Boolean(
    activeJimengJob
    || (jimengTask && jimengTask.state !== "completed" && jimengTask.state !== "failed" && jimengTask.state !== "cancelled"),
  );
  const referenceVersion = [
    ...(data?.assetRefs ?? []).map((ref) => `${ref.id}:${ref.resolvedAssetId ?? "blocked"}`),
    ...(data?.assets ?? []).filter((asset) => asset.selected).map((asset) => `${asset.id}:${asset.kind}`),
    ...(data?.references ?? []).map((ref) => ref.id),
  ].join("|");
  const imagePacking = useAsync(
    () => api.referencePacking(shotId, "image", imageProfileId || undefined, String(selectedImageProfile?.config.model ?? "")),
    [shotId, imageProfileId, selectedImageProfile?.config.model, referenceVersion],
  );
  const videoPacking = useAsync(
    () => api.referencePacking(
      shotId,
      "video",
      videoProfileId || undefined,
      videoUsesJimeng ? selectedJimengVideoModel : String(selectedVideoProfile?.config.model ?? ""),
    ),
    [shotId, videoProfileId, videoUsesJimeng, selectedJimengVideoModel, selectedVideoProfile?.config.model, referenceVersion],
  );
  const imageReferenceBlocked = imagePacking.loading || Boolean(
    imagePacking.data && (
      imagePacking.data.blocked.length > 0
      || imagePacking.data.preview.physicalCount > imagePacking.data.preview.maxReferences
    ),
  );
  const videoReferenceBlocked = videoPacking.loading || Boolean(
    videoPacking.data && (
      videoPacking.data.blocked.length > 0
      || videoPacking.data.preview.physicalCount > videoPacking.data.preview.maxReferences
    ),
  );

  useEffect(() => {
    if (data?.shot.id === shotId && promptLoaded.current !== shotId) {
      if (draftFence.pristine("prompt")) setPrompt(data.shot.prompt);
      if (draftFence.pristine("keyframe")) {
        setKeyframePrompt(data.shot.keyframePrompt ?? "");
        setPanels(data.shot.keyframePanels ?? []);
      }
      if (draftFence.pristine("video")) {
        setVideoPrompt(stripClientReferenceManifests(data.shot.videoPrompt ?? ""));
        setVideoSource({});
        setVideoPromptModelDraft(data.shot.videoPromptModel ?? "");
      }
      // The route keys this editor by shot/review ID. Do not reset local
      // controls here: an action may already have started before this read.
      promptLoaded.current = data.shot.id;

      // 切走页面再回来时，提示词任务可能仍在跑或已经完成。这里主动恢复：
      // 运行中 → 继续跟踪；已完成但没落库 → 把结果恢复到编辑框并提示复核。
      const promptJobs = (data.jobs ?? []).filter((job) =>
        job.reviewKind === "keyframe-prompt" || job.reviewKind === "video-prompt");
      const restoredJob = restorablePromptJob(promptJobs);
      const runningPromptJob = restoredJob && ["queued", "running"].includes(restoredJob.status);
      if (restoredJob && !reviewJobId && !codexPromptJob && !writePromptInFlight.current) {
        const jobTarget = restoredJob.reviewKind === "video-prompt" ? "video" : "keyframe";
        const setCurrentNote = jobTarget === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
        setCodexPromptJob({ id: restoredJob.id, target: jobTarget, draftRead: draftFence.capture(jobTarget), readOnly: true });
        if (runningPromptJob) {
          setBusyKind(jobTarget === "keyframe" ? "write-kf" : "write-video");
          setCurrentNote(`检测到未完成的${jobTarget === "keyframe" ? "关键帧" : "视频"}提示词任务 ${restoredJob.id}，已自动恢复跟踪。`);
        } else {
          setCurrentNote(`已恢复上一次${jobTarget === "keyframe" ? "关键帧" : "视频"}提示词任务 ${restoredJob.id} 的结果。`);
        }
      }
    }
  }, [data, shotId, draftFence, codexPromptJob]);

  // “去审核”可以从任意页面进入；用深链接里的 jobId 重新解析并恢复结果，不能依赖发起页的临时 state。
  useEffect(() => {
    if (!reviewJobId || data?.shot.id !== shotId || restoredReviewJob.current === reviewJobId) return;
    restoredReviewJob.current = reviewJobId;
    let active = true;
    const reads = { keyframe: draftFence.capture("keyframe"), video: draftFence.capture("video") };
    setBusyKind("review-codex");
    setKeyframeError("");
    setVideoError("");

    api.codexPromptTask(shotId, reviewJobId, true)
      .then((task) => {
        if (!active) return;
        const target = task.target ?? task.result?.target ?? (task.job.reviewKind === "video-prompt" ? "video" : task.job.reviewKind === "keyframe-prompt" ? "keyframe" : undefined);
        if (!target) throw new Error("该任务没有可恢复的提示词类型");
        setActiveReviewTarget(target);
        const setCurrentError = target === "keyframe" ? setKeyframeError : setVideoError;
        const setCurrentNote = target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
        if (task.status === "stale") {
          setBusyKind(""); setCodexPromptJob(null);
          setCurrentNote(task.note ?? "历史提示词结果无需继续处理。");
          return;
        }
        if (task.status === "pending") {
          setBusyKind("");
          setCodexPromptJob({ id: task.job.id, target, readOnly: true, draftRead: reads[target] });
          setCurrentNote("原任务结果正在后台自动交接，无需点击继续；完成后将自动更新。");
          return;
        }
        const focusResult = () => window.requestAnimationFrame(() => {
          (target === "keyframe" ? keyframeReviewRef.current : videoReviewRef.current)
            ?.scrollIntoView({ behavior: "smooth", block: "center" });
        });

        if (task.status === "queued" || task.status === "running" || task.status === "retrying" || task.status === "assets_pending") {
          setCurrentError("");
          setCodexPromptJob({ id: task.job.id, target, draftRead: reads[target], readOnly: true });
          setBusyKind(target === "keyframe" ? "write-kf" : "write-video");
          setCurrentNote(task.note ?? "已恢复本机智能体审核任务，正在等待最终结果。");
          focusResult();
          return;
        }

        setBusyKind("");
        if (task.status === "cancelled") {
          setCurrentError(""); setCurrentNote("原任务已取消，不会自动恢复或重新提交。");
          return;
        }
        if (task.status === "succeeded" && task.result) {
          setCurrentError("");
          if (acceptPromptResult(target, task.result, reads[target])) {
            setCurrentNote(task.note ?? "已恢复本机智能体完成结果。请在下方复核，确认后点击“保存提示词”。");
          }
          reload();
          focusResult();
          return;
        }
        setCurrentError(task.error?.message ?? "本机智能体提示词任务没有返回可审核结果");
        if (target === "video") setVideoAuditRetryJobId(task.auditRetryJobId ?? "");
        reload();
        focusResult();
      })
      .catch((e: unknown) => {
        if (!active) return;
        setBusyKind("");
        setPromptError(e instanceof Error ? e.message : String(e));
      });

    return () => { active = false; };
  }, [reviewJobId, data?.shot.id, shotId, draftFence, acceptPromptResult]);

  // 有任务在跑时轮询刷新
  const hasActive = Boolean(data?.manualKeyframeQcPending
    || data?.jobs.some((j) => j.status === "queued" || j.status === "running")
    || data?.assets.some((asset) => asset.keyframeQc?.status === "running" || asset.keyframeQc?.status === "pending"));
  useEffect(() => {
    if (!hasActive) return;
    return startPolling(reload, 1500, false);
  }, [hasActive, reload]);

  // “写关键帧提示词”和“生成关键帧总图”是两个独立 Job。生图开始后，
  // 工作台不能继续显示上一个写作阶段的运行文案，也不能用写作完成冒充图片完成。
  const latestKeyframeImageJob = data?.jobs
    .filter((job) => job.capability === "image")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const latestKeyframePromptJob = data?.jobs
    .filter((job) => job.reviewKind === "keyframe-prompt")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const latestKeyframeQcRetry = keyframeQcRetryPresentation(data?.assets
    .find(asset => asset.kind === "image" && asset.jobId === latestKeyframeImageJob?.id)?.keyframeQc);
  const latestKeyframeQcNote = latestKeyframeQcRetry ? `${latestKeyframeQcRetry.label}：${latestKeyframeQcRetry.message}` : undefined;
  useEffect(() => {
    if (!latestKeyframeImageJob) return;
    if (latestKeyframePromptJob && Date.parse(latestKeyframePromptJob.createdAt) > Date.parse(latestKeyframeImageJob.createdAt)) return;
    const engine = latestKeyframeImageJob.adapter === "codex-image-agent"
      ? "Codex"
      : (latestKeyframeImageJob.profileLabel || "生图引擎");
    const imageRetry = nativeImageRetryPresentation(latestKeyframeImageJob);
    if (imageRetry) {
      setKeyframeWriteNote(`${imageRetry.label}。${imageRetry.message} 任务编号：${latestKeyframeImageJob.id}。`);
    } else if (latestKeyframeImageJob.status === "queued") {
      setKeyframeWriteNote(`关键帧提示词写作已经结束；${engine} 关键帧总图任务 ${latestKeyframeImageJob.id} 正在排队。`);
    } else if (latestKeyframeImageJob.status === "running") {
      setKeyframeWriteNote(`关键帧提示词写作已经结束；${engine} 正在生成关键帧总图。任务编号：${latestKeyframeImageJob.id}。`);
    } else if (latestKeyframeImageJob.status === "succeeded") {
      setKeyframeWriteNote(latestKeyframeQcNote || (data?.manualKeyframeQcPending
        ? "关键帧总图已生成，正在自动质检；结果会自动更新。"
        : "关键帧总图已生成，可在下方候选图中查看质检结果和优选状态。"));
    } else if (latestKeyframeImageJob.status === "failed") {
      setKeyframeWriteNote(`关键帧总图生成失败。任务编号：${latestKeyframeImageJob.id}；提示词写作完成不代表图片已完成。`);
    } else if (latestKeyframeImageJob.status === "cancelled") {
      setKeyframeWriteNote(`关键帧总图生成已取消。任务编号：${latestKeyframeImageJob.id}。`);
    }
  }, [
    latestKeyframeImageJob?.id,
    latestKeyframeImageJob?.status,
    latestKeyframeImageJob?.progress,
    latestKeyframeImageJob?.error?.code,
    latestKeyframeImageJob?.error?.rateLimit?.attempts,
    latestKeyframeImageJob?.error?.rateLimit?.maxAttempts,
    latestKeyframeImageJob?.error?.rateLimit?.nextCheckAt,
    latestKeyframePromptJob?.id,
    latestKeyframePromptJob?.status,
    latestKeyframeQcNote,
    data?.manualKeyframeQcPending,
  ]);

  // 即梦网页任务是独立于生成 Job 的浏览器状态机。页面重开后也要从任务包恢复，
  // 这样“等待接管 / 填写中 / 已提交”不会只存在于一次性的按钮反馈里。
  useEffect(() => {
    const jobId = latestJimengJob?.id;
    if (!jobId) return;
    let active = true;
    const load = async () => {
      try {
        const result = await api.jimengBrowserTask(jobId);
        if (!active) return;
        setJimengTask(result.task);
        setJimengTaskPending(result.pending);
        setJimengQueuePosition(result.queuePosition);
        setJimengQueueDepth(result.queueDepth);
        setJimengTaskError("");
      } catch (e) {
        if (!active) return;
        setJimengTaskPending(false);
        setJimengQueuePosition(null);
        setJimengQueueDepth(null);
        setJimengTaskError(e instanceof Error ? e.message : String(e));
      }
    };
    if (!activeBrowserJimengJob) { void load(); return () => { active = false; }; }
    const stop = startPolling(load, 1500);
    return () => {
      active = false;
      stop();
    };
  }, [latestJimengJob?.id, activeBrowserJimengJob?.id]);

  const save = async () => {
    const submitted = draftFence.captureWrite(["prompt"]);
    setSaving(true); setPromptError(""); setPromptSaveNote("");
    try {
      await api.updateShot(shotId, { prompt });
      if (!draftFence.isOpen()) return;
      setPromptSaveNote(draftFence.isCurrentWrite(submitted) ? "分镜叙事提示词已保存。"
        : "已保存提交时的分镜叙事提示词；保存期间的新修改已保留，尚未保存。");
      reload();
    }
    catch (e) { if (draftFence.isOpen()) setPromptError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isOpen()) setSaving(false); }
  };

  // promptText 显式传入：用户看到的哪条提示词，就发哪条
  const generate = async (
    capability: string,
    promptText: string,
    options?: Record<string, unknown>,
    profileId?: string,
  ) => {
    const setCurrentError = capability === "image" ? setKeyframeError : capability === "video" ? setVideoError : setPromptError;
    setBusyKind(capability); setCurrentError("");
    try {
      const result = await api.generate(shotId, { capability, profileId, prompt: promptText, options });
      window.dispatchEvent(new CustomEvent<Job>("starforge:job-created", { detail: result.job }));
      if (capability === "image") {
        const engine = result.job.adapter === "codex-image-agent" ? "Codex" : (result.job.profileLabel || "生图引擎");
        setKeyframeWriteNote(
          `关键帧提示词写作已经结束；${engine} 正在生成关键帧总图。任务编号：${result.job.id}，最终完成状态以这条生图任务为准。`,
        );
      } else if (capability === "video") {
        setVideoWriteNote(`视频提示词写作已经结束；视频生成任务 ${result.job.id} 已提交。`);
      }
      if (result.job.adapter === "jimeng-browser") {
        setJimengTaskPending(true);
        setJimengTaskError("");
        try {
          const browserResult = await api.jimengBrowserTask(result.job.id);
          setJimengTask(browserResult.task);
          setJimengTaskPending(browserResult.pending);
          setJimengQueuePosition(browserResult.queuePosition);
          setJimengQueueDepth(browserResult.queueDepth);
          setJimengTaskError("");
        } catch (e) {
          setJimengTaskPending(false);
          setJimengQueuePosition(null);
          setJimengQueueDepth(null);
          setJimengTaskError(e instanceof Error ? e.message : String(e));
        }
      }
      reload();
    } catch (e) { setCurrentError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyKind(""); }
  };

  const writePrompt = async (target: "keyframe" | "video") => {
    if (writePromptInFlight.current) return;
    writePromptInFlight.current = true;
    const setCurrentError = target === "keyframe" ? setKeyframeError : setVideoError;
    const setCurrentNote = target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
    const selectedProfileId = target === "keyframe" ? keyframePromptProfileId : videoPromptProfileId;
    const usesCodex = target === "keyframe" ? keyframePromptUsesCodex : videoPromptUsesCodex;
    const draftRead = draftFence.capture(target, true);
    let backgroundJobStarted = false;
    setBusyKind(target === "keyframe" ? "write-kf" : "write-video");
    setCurrentError("");
    setCurrentNote("");
    setCodexPromptJob(null);

    try {
      if (usesCodex) {
        const videoModel = target === "video" ? currentVideoModel : undefined;
        const queued = await api.queueCodexPrompt(
          shotId,
          target,
          selectedProfileId || undefined,
          videoModel,
          target === "video" ? videoProfileId : undefined,
        );
        setCodexPromptJob({ id: queued.job.id, target, videoModel, draftRead });
        setCurrentNote(`已交给本机智能体编写${target === "keyframe" ? "关键帧" : "视频"}提示词，正在后台执行。`);
        return;
      }
      const videoModel = target === "video" ? currentVideoModel : undefined;
      const res = await api.writePrompt(
        shotId,
        target,
        selectedProfileId || undefined,
        videoModel,
        target === "video" ? videoProfileId : undefined,
      );
      if (res.mode === "background") {
        // 外部文本通路已经入队成正式任务：交给轮询跟踪，切页也不会丢。
        backgroundJobStarted = true;
        setCodexPromptJob({ id: res.job.id, target, videoModel, draftRead });
        setCurrentNote(`已交给「${res.job.profileLabel}」编写${target === "keyframe" ? "关键帧" : "视频"}提示词，任务编号 ${res.job.id}；可以切走，${target === "video" ? "完成复审后请回来复核并保存" : "完成后会自动写回本分镜"}。`);
        reload();
        return;
      }
      acceptPromptResult(target, res, draftRead, videoModel ?? "");
      reload();
    } catch (e) {
      setCurrentError(e instanceof Error ? e.message : String(e));
      setBusyKind("");
    }
    finally {
      writePromptInFlight.current = false;
      if (!usesCodex && !backgroundJobStarted) setBusyKind("");
    }
  };

  useEffect(() => {
    if (!codexPromptJob) return;
    let active = true;
    let inFlight = false;
    const draftRead = codexPromptJob.draftRead ?? draftFence.capture(codexPromptJob.target);
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      const target = codexPromptJob.target;
      const setCurrentError = target === "keyframe" ? setKeyframeError : setVideoError;
      const setCurrentNote = target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
      try {
        const task = await api.codexPromptTask(shotId, codexPromptJob.id, codexPromptJob.readOnly === true);
        if (!active) return;
        if (task.status === "stale") {
          setBusyKind(""); setCodexPromptJob(null);
          setCurrentNote(task.note ?? "历史提示词结果无需继续处理。");
          return;
        }
        if (task.status === "pending") {
          // Continue observing GET receipts: the background owner may finish
          // without any user action. Pending is not a terminal/manual stop.
          setBusyKind("");
          setCurrentNote("原任务结果正在后台自动交接，无需点击继续；完成后将自动更新。");
          return;
        }

        if (task.status === "queued" || task.status === "running") {
          setCurrentError("");
          setCurrentNote(task.note ?? (task.status === "queued"
            ? "本机智能体提示词任务已入队，等待本机执行。"
            : `本机智能体正在读取分镜、资产引用与历史驳回要求，编写${target === "keyframe" ? "关键帧" : "视频"}提示词。`));
          return;
        }
        if (task.status === "retrying") {
          setCurrentError("");
          setCodexPromptJob({ id: task.job.id, target, videoModel: codexPromptJob.videoModel, draftRead, readOnly: codexPromptJob.readOnly });
          setCurrentNote(task.note ?? "本机智能体正在根据校验结果修正提示词。");
          return;
        }
        if (task.status === "assets_pending") {
          setCurrentError("");
          setCurrentNote(task.note ?? "正在补齐并审核缺失资产，完成后自动复审提示词。");
          reload();
          return;
        }
        setBusyKind("");
        setCodexPromptJob(null);
        if (task.status === "cancelled") {
          setCurrentError(""); setCurrentNote("原任务已取消，不会自动恢复或重新提交。");
          return;
        }
        if (task.status === "succeeded" && task.result) {
          setCurrentError("");
          const applied = acceptPromptResult(target, task.result, draftRead, codexPromptJob.videoModel ?? currentVideoModel);
          const externalPromptJob = task.job?.adapter !== "codex-agent" && task.job?.adapter !== "antigravity-agent";
          if (applied) setCurrentNote(task.note ?? (target === "video"
            ? `「${task.job?.profileLabel ?? "模型"}」已完成独立写作和复审。请复核后点击“保存提示词”。`
            : externalPromptJob
            ? `「${task.job?.profileLabel ?? "外部模型"}」已完成并通过校验，结果已自动写回本分镜。`
            : "本机智能体已完成并通过校验。请复核后点击“保存提示词”。"));
          reload();
          return;
        }
        setCurrentError(task.error?.message ?? "本机智能体提示词任务没有返回可用结果");
        if (target === "video") setVideoAuditRetryJobId(task.auditRetryJobId ?? "");
        reload();
      } catch (e) {
        if (!active) return;
        setBusyKind("");
        setCodexPromptJob(null);
        setCurrentError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight = false;
      }
    };
    const stop = startPolling(poll, 2000);
    return () => {
      active = false;
      stop();
    };
  }, [codexPromptJob, shotId, draftFence, acceptPromptResult]);

  const ensureRemediationAssets = async (stillCurrent = () => true): Promise<boolean> => {
    const refs = data?.assetRefs ?? [];
    const packing = await api.referencePacking(
      shotId,
      "image",
      imageProfileId || undefined,
      String(selectedImageProfile?.config.model ?? ""),
    );
    if (!stillCurrent()) return false;
    const blocked = packing.blocked ?? [];
    const targets = new Map<string, ShotAssetRef>();
    for (const item of blocked) {
      const ref = refs.find((candidate) => candidate.item?.uid === item.uid);
      if (ref && ref.item?.status !== "approved") targets.set(ref.itemId, ref);
    }
    if (targets.size === 0) return true;
    setRemediationAssetBusy(true);
    setKeyframeError("");
    try {
      let generated = 0;
      let approved = 0;
      for (const ref of targets.values()) {
        const detail = await api.assetItem(ref.itemId);
        if (!stillCurrent()) return false;
        const existing = (detail.candidates ?? [])[0];
        if (existing) {
          await api.approveAssetItem(ref.itemId, existing.id);
          approved += 1;
        } else {
          await api.generateAssetItem(ref.itemId, { profileId: imageProfileId, autoApprove: true });
          generated += 1;
        }
      }
      setRemediationAssetsPending(generated > 0);
      setKeyframeWriteNote(
        generated > 0
          ? `已自动发起 ${generated} 个缺失资产生成${approved > 0 ? `，并复用 ${approved} 个现有候选` : ""}；完成后会自动批准并解锁关键帧生成。`
          : `已自动批准 ${approved} 个现有资产候选，关键帧生成已解锁。`,
      );
      reload();
      imagePacking.reload();
      return true;
    } catch (e) {
      setKeyframeError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setRemediationAssetBusy(false);
    }
  };

  useEffect(() => {
    if (!remediationAssetsPending) return;
    if ((imagePacking.data?.blocked.length ?? 0) === 0) {
      setRemediationAssetsPending(false);
      setKeyframeWriteNote("缺失资产已生成并通过自动批准，关键帧生成已解锁。");
      return;
    }
    return startPolling(() => Promise.all([reload(), imagePacking.reload()]), 2000, false);
  }, [remediationAssetsPending, imagePacking.data?.blocked.length, imagePacking.reload, reload]);

  const saveKeyframePrompt = async () => {
    const submitted = draftFence.captureWrite(["keyframe"]);
    setBusyKind("save-kf"); setKeyframeError("");
    try {
      const unchanged = keyframePrompt === data?.shot.keyframePrompt;
      const readyRemediation = (data?.remediations ?? [])
        .filter((item) => item.status === "ready")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      const result = await api.updateShot(shotId, {
        keyframePrompt,
        keyframePanels: panels.map((panel) => ({
          position: panel.position ?? "",
          role: panel.role ?? panel.label ?? "",
          description: panel.description,
        })),
        ...(readyRemediation ? { remediationId: readyRemediation.id } : {}),
      });
      if (!draftFence.isOpen()) return;
      if (!draftFence.isCurrentWrite(submitted)) {
        setKeyframeWriteNote("已保存提交时的关键帧提示词；保存期间的新修改已保留，尚未保存。未按旧回执启动资产准备。");
        reload();
        return;
      }
      setKeyframeWriteNote(result.remediation?.status === "applied"
        ? "修复后的关键帧提示词已确认应用，关键帧生成已解锁。"
        : unchanged
          ? "当前关键帧提示词已经是数据库中的保存版本，无需重复修改。"
          : "关键帧提示词已保存。");
      await ensureRemediationAssets(() => draftFence.isCurrentWrite(submitted));
      if (!draftFence.isOpen()) return;
      if (!draftFence.isCurrentWrite(submitted)) {
        setKeyframeWriteNote("已保存提交时的关键帧提示词；保存期间的新修改已保留，尚未保存。未按旧回执启动资产准备。");
      }
      reload();
    }
    catch (e) { if (draftFence.isOpen()) setKeyframeError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isOpen()) setBusyKind(""); }
  };
  const saveVideoPrompt = async () => {
    const submitted = draftFence.captureWrite(["video"]);
    setBusyKind("save-video"); setVideoError("");
    try {
      const unchanged = videoPrompt === data?.shot.videoPrompt && currentVideoModel === data?.shot.videoPromptModel;
      await api.updateShot(shotId, { videoPrompt, videoPromptModel: currentVideoModel,
        videoPromptSourceSignature: videoSource.signature, videoPromptReferenceManifest: videoSource.manifest });
      if (!draftFence.isOpen()) return;
      const current = draftFence.isCurrentWrite(submitted);
      if (current) setVideoPromptModelDraft(currentVideoModel);
      setVideoWriteNote(!current
        ? "已保存提交时的视频提示词；保存期间的新修改已保留，尚未保存。"
        : unchanged
        ? "当前视频提示词已经是数据库中的保存版本，无需重复修改。"
        : "视频提示词已保存。");
      reload();
    }
    catch (e) { if (draftFence.isOpen()) setVideoError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isOpen()) setBusyKind(""); }
  };

  const copyVideoPrompt = async () => {
    if (!videoPrompt.trim()) return;
    const copyText = stripClientReferenceManifests(videoPrompt) + (videoPacking.data?.preview.manifest ?? "");
    try {
      await navigator.clipboard.writeText(copyText);
    } catch {
      // 某些本地浏览器上下文没有 Clipboard API，用临时 textarea 兜底。
      const area = document.createElement("textarea");
      area.value = copyText;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setVideoCopied(true);
    window.setTimeout(() => setVideoCopied(false), 2000);
  };

  const pick = async (asset: Asset) => {
    const isVideo = asset.kind === "video";
    const setCurrentError = isVideo ? setVideoAssetError : setKeyframeAssetError;
    setCurrentError("");
    try {
      await api.selectAsset(shotId, asset.id);
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
      continuity.reload();
    }
    catch (e) { setCurrentError(e instanceof Error ? e.message : String(e)); }
  };

  const runIdentityQc = async (asset: Asset) => {
    setIdentityQcBusy(asset.id);
    setVideoAssetError("");
    setVideoUploadNote("");
    try {
      const { qc } = await api.runVideoIdentityQc(shotId, asset.id, true);
      if (qc.status === "passed") {
        setVideoUploadNote(qc.report?.summary || "人物语义身份与数量 QC 已通过。");
      } else {
        setVideoAssetError(qc.report?.summary || qc.error?.message || "人物身份 QC 未通过，请检查候选视频后重生成或人工处理。");
      }
      reload();
    } catch (e) {
      setVideoAssetError(e instanceof Error ? e.message : String(e));
    } finally {
      setIdentityQcBusy("");
    }
  };

  const runKeyframeQc = async (asset: Asset) => {
    setKeyframeQcBusy(asset.id);
    setKeyframeAssetError("");
    let wake: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = api.runKeyframeImageQc(shotId, asset.id, true);
      // The endpoint holds its HTTP response until the full audit finishes (often
      // >100s) and a proxy may cut that response. Refresh after the durable
      // 'running' claim so the existing active-QC poller shows live progress
      // and still settles on the saved result without another click.
      wake = setTimeout(() => { void reload(); }, 800);
      const { qc } = await request;
      if (!qc.manualReview?.valid && (qc.status === "failed" || qc.status === "error")) {
        setKeyframeAssetError(keyframeQcRetryPresentation(qc)?.message || qc.report?.summary || qc.error?.message || "关键帧自动质检未通过，请查看硬门禁问题。");
      }
      void reload();
    } catch (e) {
      // A dropped long response does not cancel the server-side audit. Refresh
      // the running row so polling can pick up its eventual verdict.
      setKeyframeAssetError(e instanceof Error ? e.message : String(e));
      void reload();
    } finally {
      if (wake !== undefined) clearTimeout(wake);
      setKeyframeQcBusy("");
    }
  };

  const uploadExternalVideo = async (file: File | null) => {
    if (!file) return;
    setVideoUploadBusy(true);
    setVideoAssetError("");
    setVideoUploadNote("");
    try {
      const result = await api.uploadShotVideo(shotId, file, selectUploadedVideo);
      setVideoUploadNote(result.duplicate
        ? `系统中已有相同视频，已${selectUploadedVideo ? "设为优选" : "保留原候选"}，没有重复入库。`
        : `《${file.name}》已回传并通过媒体校验${selectUploadedVideo ? "，已设为本镜优选，可进入总装" : "，已加入视频候选"}。`);
      if (selectUploadedVideo) window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setVideoAssetError(e instanceof Error ? e.message : String(e));
    } finally {
      setVideoUploadBusy(false);
    }
  };

  const deleteExternalVideo = async (asset: Asset) => {
    if (!asset.externalUpload || deletingVideoId) return;
    const confirmed = await requestConfirmation({
      title: "删除外部回传视频",
      message: `从本分镜删除这个外部上传的视频？\n${asset.selected ? "该视频是当前优选：删除后清除优选，不自动替选；运行中的本集自动化会暂停，避免自动补片花费。\n" : ""}视频将从候选及精剪选材中移除。系统保留归档文件供恢复，不删除您原始上传的文件。已有总装及成片不自动修改，如已使用此视频，请重新优选并同步总装。`,
      confirmLabel: "确认删除视频", danger: true,
    });
    if (!confirmed) return;
    setDeletingVideoId(asset.id);
    setVideoAssetError("");
    setVideoUploadNote("");
    try {
      const { removed } = await api.deleteShotVideoUpload(shotId, asset.id);
      setVideoUploadNote("已从本分镜删除外部回传视频，归档文件保留。"
        + (removed.wasSelected ? "已清除优选，请重新选择。" : "")
        + (removed.shotHeld ? "仅本镜等待重新优选，保存合格成果后自动接续；其他独立镜头继续。" : removed.pipelinePaused ? "本集自动化已暂停，重新优选后可从检查点继续。" : "")
        + (removed.assemblyAffected ? "已有总装引用未改动，请重新优选并同步总装后再渲染。" : ""));
      if (rejectingAsset?.id === asset.id) setRejectingAsset(null);
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
      continuity.reload();
    } catch (cause) {
      setVideoAssetError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeletingVideoId("");
    }
  };

  const retryRejectionRemediation = async () => {
    const reads = { keyframe: draftFence.capture("keyframe", true), video: draftFence.capture("video", true) };
    setBusyKind("remediation-retry");
    setKeyframeError("");
    setKeyframeWriteNote("");
    try {
      const result = await api.retryRejectionRemediation(shotId, keyframePromptProfileId || undefined);
      const target = result.remediation.target ?? "keyframe";
      setCodexPromptJob({ id: result.remediation.job.id, target, draftRead: reads[target] });
      setActiveReviewTarget(target);
      (target === "video" ? setVideoWriteNote : setKeyframeWriteNote)("已按当前运行模式重新启动对应提示词修复。");
      reload();
    } catch (e) {
      setKeyframeError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKind("");
    }
  };

  const refineKeyframe = async () => {
    setRefineBusy(true);
    setRefineError("");
    setRefineNote("");
    try {
      const result = await api.refineKeyframe(shotId, {
        assetId: refineBaseId || undefined,
        profileId: imageProfileId || undefined,
        panel: refinePanel,
      });
      const base = result.plan.history.find((entry) => entry.isBase);
      const panelText = result.panel === "whole"
        ? "整图精修"
        : `单格精修：${result.panelLabel ?? result.panel}（结果会原位贴回，其它三格保持原样）`;
      setRefineNote(
        `已提交精修任务 ${result.job.id}：${panelText}；共 ${result.referenceCount} 项参考，其中 ${result.plan.history.length} 版历史关键帧档案`
        + `（${result.plan.history.map((entry) => `图${entry.referenceIndex}=${entry.label}`).join("、")}），以`
        + `${base ? `图${base.referenceIndex}` : "最新一版"}为底图。完成后在下方候选图审核。`,
      );
      reload();
    } catch (e) {
      setRefineError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefineBusy(false);
    }
  };

  const reject = async () => {
    if (!rejectingAsset || !rejectReason.trim()) return;
    const reads = { keyframe: draftFence.capture("keyframe", true), video: draftFence.capture("video", true) };
    setRejectBusy(true); setRejectError("");
    try {
      const result = await api.rejectShotAsset(
        shotId,
        rejectingAsset.id,
        rejectReason.trim(),
        (rejectingAsset.kind === "video" && videoRepairScope === "motion" ? videoPromptProfileId : keyframePromptProfileId) || undefined,
        rejectingAsset.kind === "video" ? videoRepairScope : undefined,
      );
      if (result.remediation && "job" in result.remediation) {
        const target = result.remediation.target ?? "keyframe";
        setCodexPromptJob({ id: result.remediation.job.id, target, draftRead: reads[target] });
        setActiveReviewTarget(target);
        (target === "video" ? setVideoWriteNote : setKeyframeWriteNote)(target === "video"
          ? "驳回已记录：保留关键帧，只重写视频动态提示词。"
          : "驳回已记录：修复关键帧提示词并进行独立审计。");
      } else if (result.remediationSkipped) {
        setActiveReviewTarget("video");
        setVideoWriteNote(result.remediationSkipped);
      } else if (result.remediation && "error" in result.remediation) {
        const target = rejectingAsset.kind === "video" && videoRepairScope === "motion" ? "video" : "keyframe";
        setActiveReviewTarget(target);
        (target === "video" ? setVideoError : setKeyframeError)(`驳回已记录，但修复启动失败：${result.remediation.error.message}`);
      }
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      setRejectingAsset(null);
      setRejectReason("");
      reload();
    } catch (e) {
      // 回执丢失但写入可能已经生效：重读该镜核对一次，已生效就按成功收尾，
      // 不再用“结果尚未确认”把用户挡在错误页（刷新后驳回记录确实在）。
      // 未知回执先做一次幂等重试（服务端对相同资产+理由复用已有驳回），
      // 仍失败再按最新数据核对是否已生效。
      if ((e as { code?: string }).code === "WRITE_RESULT_UNKNOWN") {
        try {
          const retried = await api.rejectShotAsset(shotId, rejectingAsset.id, rejectReason.trim(),
            (rejectingAsset.kind === "video" && videoRepairScope === "motion" ? videoPromptProfileId : keyframePromptProfileId) || undefined,
            rejectingAsset.kind === "video" ? videoRepairScope : undefined);
          const target = rejectingAsset.kind === "video" ? "video" : "keyframe";
          if (retried.remediation && "job" in retried.remediation) {
            setCodexPromptJob({ id: retried.remediation.job.id, target: retried.remediation.target ?? target, draftRead: reads[target] });
            setActiveReviewTarget(target);
            (target === "video" ? setVideoWriteNote : setKeyframeWriteNote)(target === "video"
              ? "驳回已记录：保留关键帧，只重写视频动态提示词。"
              : "驳回已记录：修复关键帧提示词并进行独立审计。");
          } else {
            (target === "video" ? setVideoWriteNote : setKeyframeWriteNote)("驳回已生效（回执丢失，已重试核对）");
          }
          window.dispatchEvent(new Event("starforge:shot-nav-changed"));
          setRejectingAsset(null);
          setRejectReason("");
          reload();
          return;
        } catch { /* 重试也失败：继续按最新数据核对 */ }
      }
      if ((e as { code?: string }).code === "WRITE_RESULT_UNKNOWN") {
        try {
          const fresh = await api.shot(shotId);
          const applied = fresh.rejections.some((rejection) => !rejection.resolved
            && rejection.assetId === rejectingAsset.id && rejection.reason === rejectReason.trim());
          if (applied) {
            const target = rejectingAsset.kind === "video" ? "video" : "keyframe";
            (target === "video" ? setVideoWriteNote : setKeyframeWriteNote)("驳回已生效（回执丢失，已按最新数据核对）");
            window.dispatchEvent(new Event("starforge:shot-nav-changed"));
            setRejectingAsset(null);
            setRejectReason("");
            reload();
            return;
          }
        } catch { /* 核对失败时保留原始错误 */ }
      }
      setRejectError(e instanceof Error ? e.message : String(e));
    } finally {
      setRejectBusy(false);
    }
  };

  useEffect(() => {
    const textJob = data?.jobs.find((j) => j.capability === "text" && j.status === "succeeded" && j.output?.text);
    if (textJob?.output?.text) setTextOutput(textJob.output.text);
  }, [data]);

  const grouped = useMemo(() => {
    const assets = data?.assets ?? [];
    return {
      image: assets.filter((a) => a.kind === "image"),
      video: assets.filter((a) => a.kind === "video"),
    };
  }, [data]);
  const keyframeSelection = keyframeSelectionState(data?.assets ?? [], new Set(
    (data?.rejections ?? []).filter(r => !r.resolved && r.assetId).map(r => r.assetId!)));
  const preferredKeyframe = keyframeSelection.selected;
  const preferredVideo = data?.assets.find((a) => a.kind === "video" && a.selected);
  // 后端只接受「不早于本次即梦任务」的优选视频；提前做同样的判断，
  // 避免用户点了必然被拒的结案按钮（历史优选视频早于本次任务时提示重传）。
  const preferredVideoFitsJimengTask = Boolean(
    preferredVideo
    && jimengTask
    && Date.parse(preferredVideo.createdAt) >= Date.parse(jimengTask.createdAt),
  );
  const activeRejectionsByAsset = useMemo(() => {
    const map = new Map<string, Rejection[]>();
    for (const rejection of data?.rejections ?? []) {
      if (rejection.resolved || !rejection.assetId) continue;
      const list = map.get(rejection.assetId) ?? [];
      list.push(rejection);
      map.set(rejection.assetId, list);
    }
    return map;
  }, [data?.rejections]);
  const activeRejectionByAsset = useMemo(() => {
    const map = new Map<string, Rejection>();
    for (const [assetId, rejections] of activeRejectionsByAsset) {
      if (rejections[0]) map.set(assetId, rejections[0]);
    }
    return map;
  }, [activeRejectionsByAsset]);
  const activeShotRejections = (data?.rejections ?? []).filter((r) => !r.resolved);
  const activeKeyframeRejections = activeShotRejections.filter((r) => r.mediaKind !== "video");
  const activeVideoRejections = activeShotRejections.filter((r) => r.mediaKind === "video");
  const latestRemediation = (data?.remediations ?? []).slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  const remediationBlocksKeyframe = Boolean(activeShotRejections.length > 0 && latestRemediation && latestRemediation.status !== "applied");
  const remediationNeedsVideoRewrite = Boolean(activeShotRejections.length > 0 && latestRemediation?.triggerMediaKind === "video");

  useEffect(() => {
    const jobId = latestRemediation?.jobId;
    if (!jobId) return;
    if (!["queued", "running", "audit_retry", "assets_pending"].includes(latestRemediation.status)) return;
    setCodexPromptJob((current) => current ?? { id: jobId, target: "keyframe", readOnly: true });
    setActiveReviewTarget("keyframe");
    setKeyframeWriteNote((current) => current || "已恢复驳回修复任务，正在等待关键帧提示词和独立审计结果。");
  }, [latestRemediation?.id, latestRemediation?.jobId, latestRemediation?.status]);

  useEffect(() => {
    const jobId = latestRemediation?.jobId;
    if (!jobId || latestRemediation.status !== "ready") return;
    if (restoredRemediationPrompt.current === jobId) return;
    restoredRemediationPrompt.current = jobId;
    let active = true;
    const read = draftFence.capture("keyframe");
    setKeyframeWriteNote("正在恢复已通过审计的关键帧提示词…");
    api.codexPromptTask(shotId, jobId, true)
      .then((task) => {
        if (!active) return;
        if (task.status === "stale") {
          setKeyframeWriteNote(task.note ?? "旧审计记录已保留，当前输入已更新，无需手动交接。");
          return;
        }
        if (task.status === "pending") {
          setCodexPromptJob(current => current ?? { id: jobId, target: "keyframe", readOnly: true, draftRead: read });
          setKeyframeWriteNote("原审计记录已保留，后台正在自动交接结果。");
          return;
        }
        if (!active || task.status !== "succeeded" || !task.result) {
          throw new Error(task.error?.message ?? "无法恢复已审计的关键帧提示词");
        }
        const applied = acceptPromptResult("keyframe", task.result, read);
        setActiveReviewTarget("keyframe");
        if (applied) setKeyframeWriteNote(task.note ?? "新提示词已通过驳回吸收审计，请复核并保存。");
      })
      .catch((error: unknown) => {
        if (active) setKeyframeError(error instanceof Error ? error.message : String(error));
      });
    return () => { active = false; };
  }, [shotId, latestRemediation?.id, latestRemediation?.jobId, latestRemediation?.status, draftFence, acceptPromptResult]);
  const cancelRejections = async (asset: Asset) => {
    const rejections = activeRejectionsByAsset.get(asset.id) ?? [];
    if (rejections.length === 0) return;
    const setCurrentError = asset.kind === "video" ? setVideoAssetError : setKeyframeAssetError;
    setCurrentError("");
    try {
      await Promise.all(rejections.map((rejection) => api.resolveRejection(rejection.id, true)));
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setCurrentError(e instanceof Error ? e.message : String(e));
    }
  };
  const rejectingLabel = rejectingAsset?.kind === "video" ? "视频" : "关键帧总图";
  const safetyAdaptation = useMemo(() => {
    try {
      return (JSON.parse(data?.shot.specJson || "{}") as { imageSafetyAdaptation?: {
        reason: string; narrativeIntent: string; changedAt: string; refusal: string;
        original: { prompt: string; keyframePrompt: string; videoPrompt: string };
      } }).imageSafetyAdaptation;
    } catch { return undefined; }
  }, [data?.shot.specJson]);
  const jimengStateCopy = jimengTask ? {
    awaiting_browser: {
      title: "即梦任务正在排队",
      detail: jimengQueuePosition && jimengQueueDepth
        ? `当前位于自动化队列第 ${jimengQueuePosition} 位（共 ${jimengQueueDepth} 个待处理任务）。轮到后本机浏览器接管线程会自动接管，不会重复上传或提交。`
        : "任务正在等待本机浏览器接管线程打开即梦页面。排队不会被误判为失败，也不会重复提交。",
    },
    filling: {
      title: "正在填写即梦任务",
      detail: "浏览器正在上传去重后的参考图，并填写提示词与生成参数。",
    },
    auto_confirming: {
      title: "积分已获自动放行",
      detail: `预计消耗 ${jimengTask.estimatedCredits ?? 0} 积分，未超过单视频 ${jimengTask.confirmationPolicy?.maxCreditsPerVideo ?? 300} 积分上限，系统正在自动确认。`,
    },
    awaiting_confirmation: {
      title: jimengTask.confirmationDecision === "manual_required" ? "需要人工确认积分" : "即梦参数已填写",
      detail: jimengTask.confirmationDecision === "manual_required"
        ? `预计消耗 ${jimengTask.estimatedCredits ?? "较多"} 积分，超过单视频 ${jimengTask.confirmationPolicy?.maxCreditsPerVideo ?? 300} 积分上限。请打开即梦人工确认后继续生成。`
        : `模型、参数、附件和提示词已经填好，接管线程正在执行积分审计；不超过 ${jimengTask.confirmationPolicy?.maxCreditsPerVideo ?? 300} 积分将自动确认。`,
    },
    submitted: {
      title: "即梦已接收任务",
      detail: jimengTask.confirmationDecision === "auto_approved"
        ? `系统已自动确认 ${jimengTask.estimatedCredits ?? 0} 积分，${jimengTask.resultCallback?.installedAt ? "完成监听已启动" : "正在等待网页接管安装完成监听"}。`
        : `素材审计已通过，${jimengTask.resultCallback?.installedAt ? "完成监听已启动" : "正在等待网页接管安装完成监听"}。`,
    },
    awaiting_collection: {
      title: "等待回收即梦结果",
      detail: jimengTask.error || "即梦可能已经生成完成，浏览器接管程序需要重新检查并回收视频。",
    },
    collecting_result: {
      title: "正在下载并回传",
      detail: "已检测到即梦视频，内核正在下载、校验并归档到本镜候选。",
    },
    blocked_setup: {
      title: "等待即梦上传桥准备",
      detail: jimengTask.error || "浏览器尚未加载星火即梦上传桥。安装并刷新即梦页面后，任务会自动继续，不会重复提交。",
    },
    blocked_interference: {
      title: jimengTask.automation.interferenceDetectedAt
        ? "工作页异常，已安全暂停"
        : "网页自动化已暂停",
      detail: jimengTask.error || "工作页在接管后与任务检查点不一致。系统不会继续提交，会在安全校验后恢复。",
    },
    awaiting_manual: {
      title: "需要人工处理，已退出自动队列",
      detail: jimengTask.error || "该任务存在无法安全自动裁决的情况，已经隔离，不会阻塞后续视频任务。",
    },
    paused: {
      title: "网页自动化已暂停",
      detail: jimengTask.pausedAt
        ? `暂停于 ${jimengTask.pausedAt.replace("T", " ").slice(0, 19)}；恢复后会从原检查点继续，不会重复提交。`
        : "恢复后会从原检查点继续，不会重复提交。",
    },
    cancelled: {
      title: "网页自动化已取消",
      detail: jimengTask.cancelReason || "任务已终止；如远端已经提交，积分是否扣除以即梦账户为准。",
    },
    completed: {
      title: "即梦任务已完成",
      detail: jimengTask.manualResolution
        ? "人工选定并上传的视频已接管原任务，生成 Job 已结案，自动流水线将继续推进。"
        : "生成结果已下载并回传到本镜头的视频候选中。",
    },
    failed: {
      title: "即梦任务失败，可人工接管",
      detail: `${jimengTask.error || "网页自动化未完成。"} 若即梦页面其实已经出片，可以下载后上传到本镜并设为优选，再点“确认已人工处理”结案，不必重新生成。`,
    },
  }[jimengTask.state] : null;
  const jimengCanPause = Boolean(jimengTask && [
    "awaiting_browser", "filling", "auto_confirming", "awaiting_confirmation", "blocked_setup", "blocked_interference",
  ].includes(jimengTask.state));
  const jimengCanCancel = Boolean(jimengTask && !["completed", "failed", "cancelled"].includes(jimengTask.state));

  const resolveJimengManually = async () => {
    if (!jimengTask || !["awaiting_manual", "failed"].includes(jimengTask.state)) return;
    setJimengTaskError("");
    if (!preferredVideo) {
      setJimengTaskError("请先在下方上传正确视频并将它设为优选，再确认已处理。");
      return;
    }
    if (Date.parse(preferredVideo.createdAt) < Date.parse(jimengTask.createdAt)) {
      setJimengTaskError("当前优选视频早于本次即梦任务；请上传本次人工取回的结果并设为优选，再确认已处理。");
      return;
    }
    const accepted = window.confirm(
      `确认用当前优选视频 ${preferredVideo.id} 完成 ${jimengTask.id}？\n\n确认后原即梦任务会结案，自动流水线将继续处理后续镜头。`,
    );
    if (!accepted) return;
    setJimengManualResolveBusy(true);
    try {
      const result = await api.resolveJimengManualTask(jimengTask.id, preferredVideo.id);
      setJimengTask(result.task);
      setJimengTaskPending(false);
      setJimengQueuePosition(null);
      setJimengQueueDepth(null);
      setVideoUploadNote(result.pipeline?.status === "running"
        ? `已用优选视频 ${result.asset.id} 完成人工结案；剧集自动流水线已从原检查点恢复。`
        : `已用优选视频 ${result.asset.id} 完成人工结案；原生成任务已结束，后续流程不再被它占用。`);
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengManualResolveBusy(false);
    }
  };

  const pauseJimengTask = async () => {
    if (!jimengTask) return;
    setJimengControlBusy("pause");
    setJimengTaskError("");
    try {
      const result = await api.pauseJimengTask(jimengTask.id);
      setJimengTask(result.task);
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengControlBusy("");
    }
  };

  const resumeJimengTask = async () => {
    if (!jimengTask) return;
    setJimengControlBusy("resume");
    setJimengTaskError("");
    try {
      const result = await api.resumeJimengTask(jimengTask.id, jimengTask.updatedAt);
      setJimengTask(result.task);
      reload();
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengControlBusy("");
    }
  };

  const cancelJimengTask = async () => {
    if (!jimengTask) return;
    const submitted = Boolean(jimengTask.submittedAt || ["submitted", "awaiting_collection", "collecting_result"].includes(jimengTask.state));
    const accepted = window.confirm(
      submitted
        ? `取消 ${jimengTask.id}？\n\n远端任务可能已经提交并扣除积分，取消后系统不会继续回收该结果。`
        : `取消 ${jimengTask.id}？\n\n任务尚未提交到即梦，取消不会消耗积分。`,
    );
    if (!accepted) return;
    setJimengControlBusy("cancel");
    setJimengTaskError("");
    try {
      const result = await api.cancelJimengTask(jimengTask.id, "用户在自动化工作页取消了任务");
      setJimengTask(result.task);
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengControlBusy("");
    }
  };

  return (
    <>
      <Crumbs items={[
        { label: "漫剧", href: "#/dramas" },
        { label: "分镜" },
      ]} />
      <h1>{data?.shot.code} {data?.shot.title}</h1>
      <p className="sub">分镜 #{data?.shot.ord} · 建议时长 {(data?.shot.durationMs ?? 0) / 1000} 秒</p>
      {data?.shot && <IdentityDecisionCard key={shotId} episodeId={data.shot.episodeId} shotId={shotId} onChanged={reload} />}
      <ErrorLine text={error} />
      <ErrorLine text={promptError} />

      {safetyAdaptation && <div className="card">
        <h2>生图安全拒绝后的镜头改编</h2>
        <p>{safetyAdaptation.reason}</p>
        <p className="hint">保留的剧情作用：{safetyAdaptation.narrativeIntent}。改编于 {safetyAdaptation.changedAt.replace("T", " ").slice(0, 19)}。
          本次改编采用非直接伤害画面表达，新图仍需自检；视频提示词独立重写。后续人工修改以当前分镜为准。</p>
        <details><summary>对比改编前版本与模型拒绝记录</summary>
          <p>原分镜描述</p><pre style={{ whiteSpace: "pre-wrap" }}>{safetyAdaptation.original.prompt}</pre>
          <p>原关键帧提示词</p><pre style={{ whiteSpace: "pre-wrap" }}>{safetyAdaptation.original.keyframePrompt}</pre>
          {safetyAdaptation.original.videoPrompt && <><p>原视频提示词</p><pre style={{ whiteSpace: "pre-wrap" }}>{safetyAdaptation.original.videoPrompt}</pre></>}
          <p>模型拒绝记录</p><pre style={{ whiteSpace: "pre-wrap" }}>{safetyAdaptation.refusal}</pre>
        </details>
      </div>}

      <div className="card">
        <div className="between"><h2>提示词</h2>
          <button onClick={() => void save()} disabled={saving || prompt === data?.shot.prompt}>
            {saving ? "保存中…" : "保存提示词"}
          </button>
        </div>
        <textarea aria-label="分镜叙事提示词" value={prompt} onChange={(e) => { draftFence.changed("prompt"); setPrompt(e.target.value); }}
          placeholder="描述画面、主体、光线与镜头运动。这一条会被送去生成关键帧。" />
        <p className="hint">提示词会随任务快照一起存档；换供应商不会改变历史记录里当时发出去的内容。</p>
        {promptSaveNote && <p className="prompt-write-note">{promptSaveNote}</p>}
      </div>

      <PropContinuityCard shotId={shotId}
        version={`${data?.shot.prompt ?? ""}|${data?.shot.keyframePrompt ?? ""}|${data?.shot.videoPrompt ?? ""}|${(data?.assets ?? []).filter((asset) => asset.selected).map((asset) => asset.id).join(",")}`}
        selectedImageAssetId={(data?.assets ?? []).find((asset) => asset.kind === "image" && asset.selected)?.id}
        onChanged={reload} />

      <AssetRefPanel shotId={shotId} onChanged={reload} />

      <ReferencePanel shotId={shotId} onChanged={reload} />

      {/* 关键帧总图 */}
      <div ref={keyframeReviewRef} className={`card${activeReviewTarget === "keyframe" ? " prompt-review-card" : ""}`} style={{ borderColor: "#3d4453" }}>
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>关键帧总图</h2>
          <div className="prompt-card-actions">
            <label className="prompt-card-engine-select">
              <span>关键帧写作通路</span>
              <select value={keyframePromptProfileId} disabled={busyKind !== ""} onChange={(e) => {
                setKeyframePromptProfileId(e.target.value);
                setCodexPromptJob(null);
                setKeyframeWriteNote("");
              }}>
                {automationMode === "codex" && !allowedPromptProfiles.some((profile) => profile.id === "text-codex-local") && (
                  <option value="text-codex-local">Codex · 关键帧提示词智能体</option>
                )}
                {allowedPromptProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                    {engineProfileLabel(profile, "keyframe-prompt-writing")}
                    {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busyKind !== ""} onClick={() => void writePrompt("keyframe")}>
              {busyKind === "write-kf"
                ? (keyframePromptUsesCodex ? "本机智能体写作中…" : "AI 写作中…")
                : (keyframePromptUsesCodex ? "本机智能体写关键帧提示词" : "AI 写关键帧提示词")}
            </button>
          </div>
        </div>
        <p className="hint" style={{ marginTop: 0 }}>
          由 AI 把整镜剧情按时间顺序拆成<strong>四段</strong>：左上 First、右上过渡1、左下过渡2、右下 Last，
          汇总成<strong>一张 2×2 四宫格总图</strong>的提示词。因为每格与成片同比例，四宫格拼合后的总图比例也与成片一致。
          生成时走<strong>参考图模式</strong>，传入的参考图就是本镜挂载的<strong>资产引用</strong>。
        </p>
        {latestRemediation && activeShotRejections.length > 0 && (
          <RejectionRemediationNotice
            cycle={latestRemediation}
            onRetry={() => void retryRejectionRemediation()}
            busy={busyKind === "remediation-retry"}
          />
        )}
        <ReferencePackingPreviewCard result={imagePacking.data} error={imagePacking.error} />
        <textarea aria-label="关键帧生图提示词" value={keyframePrompt} onChange={(e) => { draftFence.changed("keyframe"); setKeyframePrompt(e.target.value); setPanels([]); }}
          placeholder="点右上角「AI 写关键帧提示词」，或直接手写整张总图的画面描述…" />
        {deferredPromptResults.keyframe && <details className="prompt-write-note">
          <summary>查看已完成的关键帧提示词（未覆盖手动修改）</summary>
          <textarea readOnly aria-label="待载入的关键帧提示词" value={deferredPromptResults.keyframe.result.prompt} />
          <button onClick={() => {
            const pending = deferredPromptResults.keyframe;
            if (pending) acceptPromptResult("keyframe", pending.result, draftFence.capture("keyframe", true));
          }}>载入关键帧结果（替换当前输入）</button>
        </details>}
        {panels.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div className="hint" style={{ marginBottom: 6 }}>
              AI 把这一镜按时间顺序拆成四段，对应 2×2 四宫格（每格与成片同比例，
              因此拼合后的总图比例也与成片一致）：
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {panels.map((p, i) => (
                <div key={i} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: "8px 10px" }}>
                  <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                    <span className="tag accent">{p.position ?? ["左上", "右上", "左下", "右下"][i]}</span>
                    <strong style={{ fontSize: 12.5 }}>{p.role ?? p.label}</strong>
                  </div>
                  <div className="hint" style={{ lineHeight: 1.6 }}>{p.description}</div>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
          <button disabled={busyKind !== "" || !keyframePrompt.trim()}
            onClick={() => void saveKeyframePrompt()}>
            {busyKind === "save-kf"
              ? "保存中…"
              : latestRemediation?.status === "ready"
                ? "确认并应用提示词"
                : keyframePrompt === data?.shot.keyframePrompt
                  ? "重新保存提示词"
                  : "保存提示词"}
          </button>
          <label className="keyframe-generation-engine">
            <span>关键帧生图引擎</span>
            <select value={imageProfileId} disabled={busyKind !== ""} onChange={(e) => setImageProfileId(e.target.value)}>
              {automationMode === "codex" && !allowedImageProfiles.some((profile) => profile.id === "image-codex-local") && (
                <option value="image-codex-local">Codex · 关键帧总图智能体</option>
              )}
              {allowedImageProfiles.map((profile) => (
                <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                  {engineProfileLabel(profile, "keyframe-image")}{!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          {(imagePacking.data?.blocked.length ?? 0) > 0 && (
            <button disabled={busyKind !== "" || remediationAssetBusy || remediationAssetsPending} onClick={() => void ensureRemediationAssets()}>
              {remediationAssetBusy ? "处理中…" : remediationAssetsPending ? "资产生成中…" : "生成缺失资产并批准"}
            </button>
          )}
          <button className="primary" disabled={busyKind !== "" || !keyframePrompt.trim() || imageReferenceBlocked || remediationBlocksKeyframe}
            onClick={() => void generate("image", keyframePrompt, { aspectRatio: data?.dramaAspect ?? "3:4" }, imageProfileId)}>
            {busyKind === "image"
              ? (imageUsesCodex ? "本机智能体生图中…" : "生成中…")
              : (imageUsesCodex ? "本机智能体生成关键帧总图" : "生成关键帧总图")}
          </button>
          <span className="hint">画幅 {data?.dramaAspect ?? "3:4"} · 2×2 四宫格 · 与成片同比例</span>
        </div>
        {keyframeWriteNote && <div className="prompt-write-note">{keyframeWriteNote}</div>}
        <ErrorLine text={keyframeError} />
      </div>

      {/* 视频 */}
      <div ref={videoReviewRef} className={`card${activeReviewTarget === "video" ? " prompt-review-card" : ""}`} style={{ borderColor: "#3d4453" }}>
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>生视频</h2>
          <div className="prompt-card-actions">
            <label className="prompt-card-engine-select">
              <span>视频提示词通路</span>
              <select value={videoPromptProfileId} disabled={busyKind !== ""} onChange={(e) => {
                setVideoPromptProfileId(e.target.value);
                setCodexPromptJob(null);
                setVideoWriteNote("");
              }}>
                {automationMode === "codex" && !allowedPromptProfiles.some((profile) => profile.id === "text-codex-local") && (
                  <option value="text-codex-local">Codex · 视频提示词智能体</option>
                )}
                {allowedPromptProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                    {engineProfileLabel(profile, "video-prompt-writing")}
                    {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busyKind !== ""} onClick={() => void writePrompt("video")}>
              {busyKind === "write-video"
                ? (videoPromptUsesCodex ? "本机智能体写作中…" : "AI 写作中…")
                : (videoPromptUsesCodex ? "本机智能体写视频提示词" : "AI 写视频提示词")}
            </button>
          </div>
        </div>
        <p className="hint" style={{ marginTop: 0 }}>
          依据已确认分镜独立写<strong>动作、运镜、对白和节奏</strong>，通常200–400字；四格是先后状态，不强制等分时间。不带入生图修正历史。
        </p>
        {remediationNeedsVideoRewrite && latestRemediation && (
          <div className={`remediation-notice${latestRemediation.status === "applied" ? " is-ready" : " is-running"}`}>
            <div className="remediation-notice-head">
              <strong>本次驳回已明确选择参考图修复</strong>
              <span className="tag">关键帧依赖已失效</span>
            </div>
            <p>旧关键帧已取消优选。请先完成关键帧提示词修复、生成并优选新的关键帧总图，再重写本镜视频提示词后提交生视频。</p>
          </div>
        )}
        <p className="hint">{data?.videoPromptReadiness?.reason}</p>
        <ReferencePackingPreviewCard result={videoPacking.data} error={videoPacking.error} />
        <textarea aria-label="视频动态提示词" value={videoPrompt} onChange={(e) => { draftFence.changed("video"); setVideoPrompt(e.target.value); }}
          placeholder="点右上角「AI 写视频提示词」，或直接手写这一镜怎么动…" />
        {deferredPromptResults.video && <details className="prompt-write-note">
          <summary>查看已完成的视频提示词（未覆盖手动修改）</summary>
          <textarea readOnly aria-label="待载入的视频提示词" value={deferredPromptResults.video.result.prompt} />
          <button onClick={() => {
            const pending = deferredPromptResults.video;
            if (pending) acceptPromptResult("video", pending.result, draftFence.capture("video", true), pending.videoModel);
          }}>载入视频结果（替换当前输入）</button>
        </details>}
        {(videoPromptModelChanged || videoPromptModelUnknown) && (
          <div className="prompt-write-note" style={{ marginTop: 8 }}>
            {videoPromptModelChanged
              ? <>当前提示词保存于 <strong>{videoPromptModelDraft}</strong>，但当前选择的是 <strong>{currentVideoModel}</strong>。</>
              : <>这份旧提示词尚未记录所属模型，当前选择的是 <strong>{currentVideoModel}</strong>。</>}
            参考图会在提交时按当前模型重新编排；建议用当前模型重写提示词后再生成。
            <button className="ghost" style={{ marginLeft: 10, padding: "2px 8px", fontSize: 12 }}
              disabled={busyKind !== ""}
              onClick={() => void writePrompt("video")}>按当前模型重写</button>
          </div>
        )}
        <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
          <button disabled={busyKind !== "" || !videoPrompt.trim()}
            onClick={() => void saveVideoPrompt()}>
            {busyKind === "save-video"
              ? "保存中…"
              : videoPrompt === data?.shot.videoPrompt && currentVideoModel === data?.shot.videoPromptModel
                ? "重新保存提示词"
                : "保存提示词"}
          </button>
          <button disabled={!videoPrompt.trim()} onClick={() => void copyVideoPrompt()}>
            {videoCopied ? "已复制" : "复制提示词"}
          </button>
          <label className="keyframe-generation-engine">
            <span>视频生成引擎</span>
            <select value={videoProfileId} disabled={busyKind !== ""} onChange={(e) => setVideoProfileId(e.target.value)}>
              {(videoProfiles.data?.profiles ?? []).map((profile) => (
                <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                  {engineProfileLabel(profile, "video-generation")}{!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          {videoUsesJimeng && (
            <label className="keyframe-generation-engine jimeng-model-selector">
              <span>即梦视频模型</span>
              <select
                value={selectedJimengVideoModel}
                disabled={busyKind !== "" || jimengTaskActive}
                onChange={(event) => setJimengVideoModel(event.target.value)}
              >
                {JIMENG_VIDEO_MODELS.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
              {selectedJimengVideoModel === "Seedance 2.5 (样片模式)" && <small>本次生成 480P 样片；总装先输出带字幕与 BGM 的纯正片，外部超分后上传，再加入片头片尾。</small>}
              {selectedJimengVideoModel === "Seedance 2.6 Flash" && <small>本次生成默认 720P；不需要超分，生成后可直接进入正式总装。</small>}
            </label>
          )}
          <button className="primary" disabled={busyKind !== "" || !videoPrompt.trim() || !preferredKeyframe || keyframeSelection.blocked || videoReferenceBlocked || (videoUsesJimeng && jimengTaskActive) || (remediationNeedsVideoRewrite && remediationBlocksKeyframe)}
            onClick={() => void generate("video", videoPrompt, {
              aspectRatio: data?.dramaAspect ?? "3:4",
              durationSeconds: Math.round((data?.shot.durationMs ?? 5000) / 1000),
              ...(videoUsesJimeng ? { browserModel: selectedJimengVideoModel } : {}),
            }, videoProfileId)}>
            {busyKind === "video"
              ? "提交中…"
              : videoUsesJimeng && jimengTaskActive
                ? jimengUsesCli ? "即梦 CLI 任务运行中" : "即梦网页任务已创建"
                : videoUsesJimeng ? jimengUsesCli ? "提交即梦 CLI 任务" : "提交即梦网页任务" : "生成视频"}
          </button>
          <span className="hint">
            画幅 {data?.dramaAspect ?? "3:4"} · {(data?.shot.durationMs ?? 0) / 1000} 秒 ·
            人脸井字预处理：{videoUsesJimeng ? "不适用（即梦参考图直传）" : data?.dramaFaceGridEnabled ? "开" : "关"}
            {videoUsesJimeng ? ` · ${selectedJimengVideoModel} · ${jimengUsesCli ? "由即梦 CLI 异步生成并回传候选" : "创建网页接管任务并回传候选"}` : ""}
          </span>
        </div>
        {jimengTask && jimengStateCopy && (
          <section className={`jimeng-task-card is-${jimengTask.state}`} aria-live="polite">
            <div className="jimeng-task-status-mark" aria-hidden="true"><span /></div>
            <div className="jimeng-task-copy">
              <div className="jimeng-task-kicker">JIMENG BROWSER TASK</div>
              <strong>{jimengStateCopy.title}</strong>
              <p>{jimengStateCopy.detail}</p>
              <div className="jimeng-task-meta">
                <span>{jimengTask.id}</span>
                <span>对话：{jimengTask.conversationTitle}</span>
                <span>模型：{jimengTask.browserModel}</span>
                {jimengTask.controller && <span>接管：{jimengTask.controller.label}</span>}
                {jimengTask.workerSlot && <span>即梦工作位 {jimengTask.workerSlot}</span>}
                <span>{jimengTask.referenceImages.length} 张唯一参考图</span>
                {jimengTask.uploadPolicy?.strategy === "clipboard-paste-prune-transient-duplicate" && (
                  <span>逐图上传 · 自动清理即梦重复副本</span>
                )}
                <span>检查点：{jimengTask.automation.checkpoint}</span>
                {jimengTask.state === "awaiting_browser" && jimengQueuePosition && jimengQueueDepth && (
                  <span>队列 {jimengQueuePosition}/{jimengQueueDepth}</span>
                )}
                {jimengTask.automation.uploadedReferenceCount > 0 && (
                  <span>已上传 {jimengTask.automation.uploadedReferenceCount}/{jimengTask.referenceImages.length}</span>
                )}
                {jimengTask.automation.lease && <span>自动化工作页已锁定</span>}
                {jimengTask.remoteProgressPercent != null && jimengTask.state !== "completed" && (
                  <span>即梦生成 {Math.round(jimengTask.remoteProgressPercent)}%</span>
                )}
                {jimengTask.estimatedCredits != null && <span>预计 {jimengTask.estimatedCredits} 积分</span>}
                {jimengTask.confirmationDecision === "auto_approved" && <span>系统自动确认</span>}
                {jimengTask.confirmationDecision === "manual_required" && <span>需人工确认</span>}
                {jimengTask.uploadAudit && <span>{jimengTask.uploadAudit.orderVerified === true
                  && jimengTask.uploadAudit.expectedCount === jimengTask.referenceImages.length
                  && jimengTask.uploadAudit.receivedCount === jimengTask.uploadAudit.expectedCount
                  && jimengTask.uploadAudit.uniqueCount === jimengTask.uploadAudit.expectedCount
                  && jimengTask.uploadAudit.duplicateCount === 0
                  ? "远端附件审计通过"
                  : `远端附件待核对 ${jimengTask.uploadAudit.receivedCount}/${jimengTask.uploadAudit.expectedCount}`}</span>}
                {jimengTask.manualResolution && <span>人工结案 · {jimengTask.manualResolution.assetId}</span>}
              </div>
            </div>
            <div className="jimeng-task-actions">
              {["awaiting_manual", "failed"].includes(jimengTask.state) && (
                <button
                  className="jimeng-task-resolve"
                  type="button"
                  disabled={jimengManualResolveBusy || !preferredVideoFitsJimengTask}
                  title={preferredVideoFitsJimengTask
                    ? `使用当前优选视频 ${preferredVideo!.id} 完成本任务`
                    : preferredVideo
                      ? `当前优选视频 ${preferredVideo.id} 早于本次即梦任务，请上传本次结果并设为优选`
                      : "请先在下方上传正确视频并设为优选"}
                  onClick={() => void resolveJimengManually()}
                >
                  {jimengManualResolveBusy ? "正在核验并继续…" : preferredVideoFitsJimengTask ? "确认已人工处理" : preferredVideo ? "优选视频过旧，请重传本次结果" : "等待优选视频"}
                </button>
              )}
              {jimengTask.state === "paused" || canResumeJimengPreparation(jimengTask) ? (
                <button
                  className="jimeng-task-pause"
                  type="button"
                  disabled={jimengControlBusy !== ""}
                  onClick={() => void resumeJimengTask()}
                >
                  {jimengControlBusy === "resume" ? "恢复中…" : "恢复原任务自动化"}
                </button>
              ) : jimengCanPause && (
                <button
                  className="jimeng-task-pause"
                  type="button"
                  disabled={jimengControlBusy !== ""}
                  onClick={() => void pauseJimengTask()}
                >
                  {jimengControlBusy === "pause" ? "暂停中…" : "暂停自动化"}
                </button>
              )}
              {jimengCanCancel && (
                <button
                  className="jimeng-task-cancel"
                  type="button"
                  disabled={jimengControlBusy !== ""}
                  onClick={() => void cancelJimengTask()}
                >
                  {jimengControlBusy === "cancel" ? "取消中…" : "取消任务"}
                </button>
              )}
              <button
                className="jimeng-task-open"
                type="button"
                disabled={!["awaiting_confirmation", "blocked_setup", "blocked_interference", "awaiting_manual", "paused", "cancelled", "failed", "completed"].includes(jimengTask.state)}
                title={!["awaiting_confirmation", "blocked_setup", "blocked_interference", "awaiting_manual", "paused", "cancelled", "failed", "completed"].includes(jimengTask.state)
                  ? "自动执行期间工作页已锁定，避免人工操作破坏检查点"
                  : undefined}
                onClick={() => window.open(jimengTask.remoteUrl || jimengTask.pageUrl, "_blank", "noopener,noreferrer")}
              >
                {jimengTask.state === "awaiting_confirmation"
                  ? "打开即梦确认 ↗"
                  : jimengTask.state === "blocked_setup"
                    ? "打开即梦刷新 ↗"
                  : jimengTask.state === "blocked_interference"
                    ? "打开页面核对 ↗"
                    : jimengTask.state === "awaiting_manual"
                      ? "打开并人工处理 ↗"
                    : jimengTask.state === "paused"
                      ? "暂停中查看页面 ↗"
                    : jimengTask.state === "cancelled"
                      ? "查看已取消任务页 ↗"
                    : ["failed", "completed"].includes(jimengTask.state)
                      ? "查看即梦页面 ↗"
                      : "自动化工作页已锁定"}
              </button>
            </div>
          </section>
        )}
        {!jimengTask && jimengTaskPending && activeBrowserJimengJob && (
          <section className="jimeng-task-card is-initializing" aria-live="polite">
            <div className="jimeng-task-status-mark" aria-hidden="true"><span /></div>
            <div className="jimeng-task-copy">
              <div className="jimeng-task-kicker">JIMENG BROWSER TASK</div>
              <strong>正在创建即梦任务包</strong>
              <p>视频 Job 已进入网页自动化队列，任务包落盘后会自动交给本机浏览器接管线程；这不是任务丢失。</p>
              <div className="jimeng-task-meta"><span>{activeBrowserJimengJob.id}</span><span>初始化中</span></div>
            </div>
            <button className="jimeng-task-open" type="button" disabled>请稍候</button>
          </section>
        )}
        <ErrorLine text={jimengTaskError} />
        <div className="hint" style={{ marginTop: 8 }}>
          {preferredKeyframe
            ? `视频主参考：已优选关键帧 ${preferredKeyframe.width}×${preferredKeyframe.height}；手动模式请按提示词里的图号顺序上传到第三方平台，自动模式会按同一顺序传给 API。`
            : "生视频前请先在下方「关键帧图」生成并点击“优选”。未优选关键帧时不会提交视频任务。"}
        </div>
        {(videoPrompt.includes("【实际参考附件映射") || videoPrompt.includes("【参考图上传顺序与作用")) && (
          <div className="hint" style={{ marginTop: 4 }}>
            当前提示词已内置参考图编排作业单：关键帧、人物身份板、主要场景、道具板及板内编号都写在正文里。
          </div>
        )}
        {videoWriteNote && <div className="prompt-write-note">{videoWriteNote}</div>}
        {preferredKeyframe && <div className="card" aria-label="当前视频关键帧参考" style={{ marginTop: 12 }}>
          <strong>当前视频引用：{preferredKeyframe.id} · {new Date(preferredKeyframe.createdAt).toLocaleString()}</strong>
          <p className="hint">{keyframeSelection.blocked
            ? "当前优选图尚未通过有效质检，视频提交被拦截。其他候选通过后，仍需设为优选才能用于视频。"
            : "下游使用此优选图；其他候选的质检结论不会替代这张图。"}</p>
          <p className="hint">{preferredKeyframe.keyframeQc?.manualReview?.valid ? "人工复核已采纳；" : ""}
            {keyframeQcRetryPresentation(preferredKeyframe.keyframeQc)?.message || preferredKeyframe.keyframeQc?.error?.message || preferredKeyframe.keyframeQc?.report?.summary || "此图暂无自动质检记录"}</p>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button className="ghost" onClick={() => document.getElementById(`keyframe-asset-${preferredKeyframe.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}>查看当前图和质检</button>
            {keyframeSelection.blocked && <>
              <button className="ghost" disabled={Boolean(keyframeQcBusy)} onClick={() => void runKeyframeQc(preferredKeyframe)}>重新质检当前图</button>
              <button className="primary" disabled={activeRejectionByAsset.has(preferredKeyframe.id)}
                onClick={() => setManualKeyframeRequest({ assetId: preferredKeyframe.id, nonce: Date.now() })}>人工复核当前优选图</button>
            </>}
            {keyframeSelection.blocked && keyframeSelection.alternatives.map(asset => <button key={asset.id} className="primary"
              disabled={busyKind !== ""} onClick={() => void pick(asset)}>采用通过候选 · {new Date(asset.createdAt).toLocaleTimeString()} · {asset.id}</button>)}
          </div>
          {keyframeSelection.blocked && keyframeSelection.alternatives.length > 0 && <p className="hint">已有 {keyframeSelection.alternatives.length} 张通过候选，无需重新生图。换图后视频文字须按新图复审，自动模式会继续原检查点。</p>}
        </div>}
        <ErrorLine text={videoError} />
        {videoAuditRetryJobId && <button disabled={Boolean(busyKind)} onClick={async () => {
          const draftRead = draftFence.capture("video", true);
          setBusyKind("write-video");
          setVideoError("");
          try {
            const task = await api.retryVideoPromptAudit(shotId, videoAuditRetryJobId);
            setCodexPromptJob({ id: task.job.id, target: "video", videoModel: currentVideoModel, draftRead });
            setVideoWriteNote(task.note ?? "沿用已有候选，仅重试审核。");
            setVideoAuditRetryJobId("");
          } catch (error) {
            setVideoError(error instanceof Error ? error.message : String(error));
            setBusyKind("");
          }
        }}>仅重试审核（保留提示词）</button>}
      </div>

      <div className="card">
        <h2>任务</h2>
        {!data?.jobs.length && <div className="empty">还没有任务。</div>}
        {data?.jobs.map((job) => {
          const imageRetry = nativeImageRetryPresentation(job);
          return imageRetry ? <div className="job" key={job.id} data-task-id={job.id}>
            <span className="job-row-identity">
              <span><span className="tag">{job.capability}</span> {job.profileLabel}</span>
              <span className="job-task-id" title={job.id}>任务编号 {job.id}</span>
            </span>
            <span className="tag warn">{imageRetry.label}</span>
            <span className="meta" role="status">{imageRetry.message}</span>
          </div> : <JobRow key={job.id} job={job} />;
        })}
      </div>

      <h2>关键帧图</h2>
      {continuity.data?.continuity.sceneRelation && (
        <div className="card" style={{ marginBottom: 12 }}>
          <div className="between"><h2 style={{ margin: 0 }}>跨镜头连续性对照</h2>
            <button className="ghost" onClick={continuity.reload}>刷新对照</button></div>
          <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
            <span className="hint">{continuity.data.continuity.sceneRelation.previousShotCode ?? "本剧首镜"} → 本镜：</span>
            <select key={`${shotId}:${continuity.data.continuity.sceneRelation.source}:${continuity.data.continuity.sceneRelation.mode}`}
              defaultValue={continuity.data.continuity.sceneRelation.source === "inferred" ? "auto" : continuity.data.continuity.sceneRelation.mode}
              disabled={sceneBusy || !continuity.data.continuity.sceneRelation.previousShotId}
              onChange={(event) => {
                const mode = event.target.value as "auto" | "continuous" | "same-location" | "new-scene" | "review";
                setSceneBusy(true); setSceneError("");
                void api.setShotSceneContinuity(shotId, mode).then(() => continuity.reload())
                  .catch((err) => setSceneError(err instanceof Error ? err.message : String(err)))
                  .finally(() => setSceneBusy(false));
              }}>
              <option value="auto">自动判断：{continuity.data.continuity.sceneRelation.mode === "continuous" ? "无缝承接" : continuity.data.continuity.sceneRelation.mode === "same-location" ? "同场景非连续" : continuity.data.continuity.sceneRelation.mode === "new-scene" ? "新场景" : "待复核"}</option>
              <option value="continuous">人工确认：无缝承接</option>
              <option value="same-location">人工确认：同场景非连续</option>
              <option value="new-scene">人工确认：新场景</option>
              <option value="review">标记待复核</option>
            </select>
            <span className="hint">{continuity.data.continuity.sceneRelation.reason}</span>
          </div>
          <div className="hint" style={{ marginTop: 6 }}>判断依据：{continuity.data.continuity.sceneRelation.evidence.join("；")}</div>
          <div className="hint">“无缝承接”使用上一镜优选图的 Last。人工确认无缝承接或直接复制末格后，以人工决定为准，不要求上一镜通过 AI 质检；自动判断仍检查来源质量。来源文件缺失时无法复制；人工标记“待复核”仍会暂停。</div>
          {continuity.data.continuity.firstFrame && (
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
              <h3 style={{ margin: "0 0 8px" }}>首帧承接 · 上一镜右下 → 本镜左上</h3>
              <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                <select value={continuity.data.continuity.firstFrame.mode} disabled={firstFrameBusy || sceneBusy}
                  aria-label="首帧承接方式" onChange={(event) => {
                    setFirstFrameBusy(true); setSceneError(""); setFirstFrameNote("");
                    void api.setFirstFrameMode(shotId, event.target.value as "auto" | "reference-only" | "copy-last")
                      .then(() => { continuity.reload(); reload(); })
                      .catch((err) => { setSceneError(err instanceof Error ? err.message : String(err)); continuity.reload(); })
                      .finally(() => setFirstFrameBusy(false));
                  }}>
                  <option value="auto">智能：明确同机位承接时直接贴图</option>
                  <option value="reference-only">只作参考：允许重新构图，不替换首格</option>
                  <option value="copy-last">人工确认：直接复制上一镜末格</option>
                </select>
                <span className="hint">{continuity.data.continuity.firstFrame.action === "copy" ? "像素锁定已开启" : continuity.data.continuity.firstFrame.action === "blocked" ? "承接尚未就绪" : "不强制复制"} · {continuity.data.continuity.firstFrame.reason}</span>
              </div>
              <p className="hint">开启后，新生图和精修结果会在落档前自动贴回承接帧，再走原有自检与优选流程。仅复制首格；其他三格推进本镜剧情。原图保留，不代表最终视频已保证无缝。</p>
              {grouped.image.length > 0 && <div className="row" style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                <label>本地替换底图：<select value={firstFrameBaseId} disabled={firstFrameBusy}
                  onChange={(event) => setFirstFrameBaseId(event.target.value)}>
                  <option value="">当前优选（没有则用最新候选）</option>
                  {grouped.image.map((asset) => <option key={asset.id} value={asset.id}>{asset.createdAt} · {asset.width}×{asset.height}{asset.selected ? " · 已优选" : ""}</option>)}
                </select></label>
                <button className="primary" disabled={firstFrameBusy || busyKind !== "" || continuity.data.continuity.firstFrame.action !== "copy"}
                  onClick={() => {
                    const plan = continuity.data?.continuity.firstFrame;
                    const base = firstFrameBaseId || preferredKeyframe?.id || grouped.image[0]?.id;
                    if (!plan || !base) return;
                    setFirstFrameBusy(true); setSceneError(""); setFirstFrameNote("");
                    void api.copyFirstFrame(shotId, base, plan.signature).then((result) => {
                      setFirstFrameNote(result.note); reload(); continuity.reload();
                    }).catch((err) => setSceneError(err instanceof Error ? err.message : String(err)))
                      .finally(() => setFirstFrameBusy(false));
                  }}>{firstFrameBusy ? "处理中…" : "免费替换首格，生成新候选"}</button>
                <span className="hint">不调用AI；不自动替换优选。复核新候选后再优选。</span>
              </div>}
              {firstFrameNote && <p className="hint" role="status">{firstFrameNote}</p>}
              {continuity.data.continuity.firstFrame.sourceAssetId && <details style={{ marginTop: 10 }}>
                <summary>查看来源：{continuity.data.continuity.firstFrame.previousShotCode} 优选总图的右下 Last</summary>
                <img style={{ display: "block", maxWidth: 300, width: "100%", marginTop: 8 }}
                  src={mediaUrl(`/api/assets/${continuity.data.continuity.firstFrame.sourceAssetId}/file`)} alt="承接来源：取右下格" />
              </details>}
            </div>
          )}
          <ErrorLine text={sceneError} />
          {(continuity.data?.continuity.comparisons.length ?? 0) > 0 && (
            <>
              <p className="hint">分别对照本镜各个人物、道具或场景上次入镜的已优选关键帧。紧邻镜头核对衣着与状态；隔镜或跨集镜头重点核对稳定身份及道具形制、材质、相对尺寸。</p>
              <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
                {continuity.data?.continuity.comparisons.map((comparison) => <div key={comparison.assetId} style={{ flex: "1 1 240px", maxWidth: 360 }}>
                  <span className="hint">{comparison.shot} · {comparison.entities.join("、")}{comparison.adjacent ? "（紧邻）" : "（上次入镜）"}</span>
                  <img style={{ display: "block", width: "100%", marginTop: 6 }} src={mediaUrl(`/api/assets/${comparison.assetId}/file`)} alt={`${comparison.shot}关键帧总图`} />
                </div>)}
                {preferredKeyframe && <div style={{ flex: "1 1 240px", maxWidth: 360 }}><span className="hint">本镜已优选</span><img style={{ display: "block", width: "100%", marginTop: 6 }} src={mediaUrl(`/api/assets/${preferredKeyframe.id}/file`)} alt="本镜关键帧总图" /></div>}
              </div>
            </>
          )}
          {continuity.data?.continuity.locks.length ? <div className="hint" style={{ marginTop: 10 }}>固定属性：{continuity.data.continuity.locks.join("；")}</div> : null}
        </div>
      )}
      <ErrorLine text={keyframeAssetError} />
      {grouped.image.length > 0 && activeKeyframeRejections.length > 0 && (
        <div className="card" style={{ marginBottom: 12, borderColor: "#5b4a2a" }}>
          <div className="between" style={{ alignItems: "flex-start", gap: 12 }}>
            <div style={{ flex: 1 }}>
              <h2 style={{ margin: 0 }}>带驳回档案精修</h2>
              <p className="hint" style={{ margin: "6px 0 0", lineHeight: 1.6 }}>
                不再整张重抽：把历史每一版被驳回的关键帧总图按「图N = 第几版 + 当时的驳回理由」组成档案一起传给生图模型，
                默认只重画被点名的那一格（裁切 → 单格重绘 → 原位贴回，其它三格保持原样），并把历史各版的驳回理由按图号一并传过去。当前有 {activeKeyframeRejections.length} 条未解决驳回。
              </p>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <label className="keyframe-generation-engine">
                <span>精修范围</span>
                <select value={refinePanel} disabled={refineBusy} onChange={(event) => setRefinePanel(event.target.value as typeof refinePanel)}>
                  <option value="auto">自动：按驳回理由判断要改哪一格</option>
                  <option value="top-left">只改左上 First</option>
                  <option value="top-right">只改右上 过渡1</option>
                  <option value="bottom-left">只改左下 过渡2</option>
                  <option value="bottom-right">只改右下 Last</option>
                  <option value="whole">整图重绘（不推荐）</option>
                </select>
              </label>
              <label className="keyframe-generation-engine">
                <span>精修底图</span>
                <select value={refineBaseId} disabled={refineBusy} onChange={(event) => setRefineBaseId(event.target.value)}>
                  <option value="">自动：最新被驳回的一版</option>
                  {grouped.image.map((asset) => {
                    const rejected = activeRejectionByAsset.get(asset.id);
                    return (
                      <option key={asset.id} value={asset.id}>
                        {asset.createdAt} · {asset.width}×{asset.height}
                        {rejected ? " · 已驳回" : asset.selected ? " · 已优选" : ""}
                      </option>
                    );
                  })}
                </select>
              </label>
              <button className="primary" disabled={refineBusy || busyKind !== ""} onClick={() => void refineKeyframe()}>
                {refineBusy ? "精修提交中…" : "带驳回档案精修"}
              </button>
            </div>
          </div>
          {refineNote && <div className="prompt-write-note">{refineNote}</div>}
          <ErrorLine text={refineError} />
        </div>
      )}
      {keyframeAssetNote && <p className="hint">{keyframeAssetNote}</p>}
      {grouped.image.length === 0 ? <div className="empty">还没有图。</div> : (
        <div className="assets" style={{ marginBottom: 20 }}>
          {grouped.image.map((a) => (
            <AssetCard
              key={a.id}
              asset={a}
              rejectedReason={activeRejectionByAsset.get(a.id)?.reason}
              onPick={() => void pick(a)}
              onKeyframeQc={() => void runKeyframeQc(a)}
              keyframeQcBusy={keyframeQcBusy === a.id}
              manualReviewRequest={manualKeyframeRequest?.assetId === a.id ? manualKeyframeRequest.nonce : undefined}
              onManualReview={async (body) => {
                setKeyframeAssetError("");
                const result = await api.reviewKeyframeManually(shotId, a.id, body);
                setKeyframeAssetNote(body.decision === "approve"
                  ? "已按人工复核优选，保留 AI 原结论；原自动化会复核并接管后续。主动暂停或取消的流程仍保持停止。"
                  : `已撤销人工采纳${result.shotHeld ? "，仅本镜等待重新优选，保存合格成果后自动接续；其他独立镜头继续" : result.pipelinePaused ? "，运行中的流水线已暂停，未自动补图" : ""}。`);
                window.dispatchEvent(new Event("starforge:shot-nav-changed"));
                reload(); continuity.reload();
              }}
              onReject={() => { setRejectingAsset(a); setVideoRepairScope("motion"); setRejectReason(""); setRejectError(""); }}
              onUnreject={() => void cancelRejections(a)}
            />
          ))}
        </div>
      )}

      <RejectionListCard
        title="关键帧必须规避"
        description="驳回后会自动重启关键帧提示词生成，并自动补齐/挂载相关人物、场景和道具；每条理由必须转写进四格画面并通过独立审计。"
        rejections={activeKeyframeRejections}
        onChanged={reload}
      />

      <h2>视频</h2>
      <section className="external-video-upload">
        <div className="external-video-upload__copy">
          <span className="external-video-upload__kicker">EXTERNAL RETURN</span>
          <strong>系统外成片回传</strong>
          <span>反复生成仍不理想时，可把外部完成的视频直接归档到当前分镜。</span>
        </div>
        <div className="external-video-upload__actions">
          <label className={`external-video-upload__button${videoUploadBusy ? " is-busy" : ""}`}>
            <input
              type="file"
              accept=".mp4,.mov,.m4v,.webm,video/mp4,video/quicktime,video/webm"
              disabled={videoUploadBusy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0] ?? null;
                event.currentTarget.value = "";
                void uploadExternalVideo(file);
              }}
            />
            {videoUploadBusy ? "正在校验并归档…" : "选择视频上传"}
          </label>
          <label className="external-video-upload__select">
            <input
              type="checkbox"
              checked={selectUploadedVideo}
              disabled={videoUploadBusy}
              onChange={(event) => setSelectUploadedVideo(event.target.checked)}
            />
            上传后直接优选
          </label>
        </div>
        <div className="external-video-upload__foot">
          支持 MP4 / MOV / M4V / WebM，单文件不超过 250MB；系统会校验尺寸、时长与内容指纹。
        </div>
      </section>
      {videoUploadNote && <div className="ok-box external-video-upload__note">{videoUploadNote}</div>}
      <ErrorLine text={videoAssetError} />
      <ShotVideoClipEditor shotId={shotId} assets={grouped.video} onCreated={reload} />
      {grouped.video.length === 0 ? <div className="empty">还没有视频。</div> : (
        <div className="assets">
          {grouped.video.map((a) => (
            <AssetCard
              key={a.id}
              asset={a}
              rejectedReason={activeRejectionByAsset.get(a.id)?.reason}
              onPick={() => void pick(a)}
              onIdentityQc={() => void runIdentityQc(a)}
              identityQcBusy={identityQcBusy === a.id}
              onDelete={a.externalUpload ? () => void deleteExternalVideo(a) : undefined}
              deleteBusy={Boolean(deletingVideoId)}
              onReject={() => { setRejectingAsset(a); setVideoRepairScope("motion"); setRejectReason(""); setRejectError(""); }}
              onUnreject={() => void cancelRejections(a)}
            />
          ))}
        </div>
      )}

      <RejectionListCard
        title="视频必须规避"
        description="动作、节奏、口型或运镜问题只重写视频提示词，保留关键帧；参考图、剧情及技术问题按所选类型单独处理。"
        rejections={activeVideoRejections}
        onChanged={reload}
      />

      {confirmationDialog}
      {rejectingAsset && (
        <div className="err-box" style={{ background: "#1f1a13", borderColor: "#6a5528", color: "var(--text)" }}>
          <h2 style={{ marginTop: 0 }}>驳回{rejectingLabel}候选</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            {rejectingAsset.kind === "video" ? "请选择问题来源并填写理由。默认保留关键帧，只重写视频动态；不为动作问题重复生图。" : "填写关键帧问题；系统改写生图提示词并执行独立审计。"}
          </p>
          {rejectingAsset.kind === "video" && (
            <label>修复方向
              <select value={videoRepairScope} onChange={(e) => setVideoRepairScope(e.target.value as typeof videoRepairScope)}>
                <option value="motion">动作 / 时序 / 口型 / 运镜（保留关键帧）</option>
                <option value="reference">参考图本身错误（修复关键帧）</option>
                <option value="story">剧情或道具来由冲突（先改确认分镜）</option>
                <option value="technical">下载 / 超时 / 回收异常（核对已有任务）</option>
              </select>
            </label>
          )}
          <textarea value={rejectReason} onChange={(e) => setRejectReason(e.target.value)}
            rows={5} autoFocus placeholder={rejectingLabel === "视频"
              ? "例如：人物动作不符合分段节拍；镜头运动方向错误；末帧没有落到规定状态；不要出现字幕水印……"
              : "例如：左上 First 中人物脸型不一致；背景压缩墙结构错误；不要出现文字水印……"} />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" disabled={rejectBusy || !rejectReason.trim()} onClick={() => void reject()}>
              {rejectBusy ? "驳回中…" : "确认驳回"}
            </button>
            <button className="ghost" disabled={rejectBusy}
              onClick={() => { setRejectingAsset(null); setRejectReason(""); }}>取消</button>
          </div>
          <ErrorLine text={rejectError} />
        </div>
      )}
    </>
  );
}
