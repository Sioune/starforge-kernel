import { useEffect, useMemo, useRef, useState } from "react";
import { mediaUrl } from "./media-source.ts";
import { startPolling } from "./polling.ts";
import { api, type Asset, type ManualVideoEdit, type ManualVideoSegment } from "./api.ts";

type DraftSegment = ManualVideoSegment & { key: string };
const seconds = (ms: number) => (ms / 1000).toFixed(3);
const toMs = (value: string) => Math.round(Number(value) * 1000);

export function ShotVideoClipEditor({ shotId, assets, onCreated }: {
  shotId: string;
  assets: Asset[];
  onCreated: () => void;
}) {
  const videos = useMemo(() => assets.filter((asset) => asset.kind === "video"), [assets]);
  const byId = useMemo(() => new Map(videos.map((asset) => [asset.id, asset])), [videos]);
  const [segments, setSegments] = useState<DraftSegment[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [sequencePreview, setSequencePreview] = useState(false);
  const [edits, setEdits] = useState<ManualVideoEdit[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const player = useRef<HTMLVideoElement>(null);
  const pendingId = useRef("");
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;

  useEffect(() => {
    setSegments([]);
    setActiveIndex(0);
    setError("");
    setNote("");
    pendingId.current = "";
    let cancelled = false;
    let refreshing = false;
    let previousStatuses: Map<string, ManualVideoEdit["status"]> | null = null;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const result = await api.manualVideoEdits(shotId);
        if (cancelled) return;
        setEdits(result.edits);
        const completed = result.edits.find((edit) => edit.status === "succeeded"
          && (edit.id === pendingId.current || ["queued", "running"].includes(previousStatuses?.get(edit.id) ?? "")));
        if (completed) {
          pendingId.current = "";
          setNote("精剪合成已归档为本镜新视频候选。请预览成片，再到下方候选卡手动点击“优选”。");
          onCreatedRef.current();
        }
        const failed = result.edits.find((edit) => edit.id === pendingId.current && edit.status === "failed");
        if (failed) {
          pendingId.current = "";
          setError(failed.errorText || "精剪任务失败");
        }
        previousStatuses = new Map(result.edits.map((edit) => [edit.id, edit.status]));
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        refreshing = false;
      }
    };
    const stop = startPolling(refresh, 2500);
    return () => { cancelled = true; stop(); };
  }, [shotId]);

  useEffect(() => {
    if (!segments.some((segment) => !byId.has(segment.assetId))) return;
    setSegments((current) => current.filter((segment) => byId.has(segment.assetId)));
    setActiveIndex(0);
    setSequencePreview(false);
    setNote("已从精剪草稿中移除被删除的视频，其余已裁剪片段保留。");
  }, [byId, segments]);

  const active = segments[activeIndex];
  const activeAsset = active ? byId.get(active.assetId) : undefined;
  const totalMs = segments.reduce((sum, segment) => sum + Math.max(0, segment.endMs - segment.startMs), 0);
  const taskActive = edits.some((edit) => edit.status === "queued" || edit.status === "running");
  const valid = segments.length > 0 && segments.length <= 12 && totalMs <= 120_000
    && segments.every((segment) => byId.has(segment.assetId)
      && Number.isInteger(segment.startMs) && Number.isInteger(segment.endMs)
      && segment.startMs >= 0 && segment.endMs - segment.startMs >= 200
      && segment.endMs <= (byId.get(segment.assetId)?.durationMs ?? Infinity) + 100);

  const update = (index: number, patch: Partial<DraftSegment>) => {
    setSegments((current) => current.map((segment, position) => position === index ? { ...segment, ...patch } : segment));
  };
  const add = (asset: Asset) => {
    if (segments.length >= 12) { setError("最多保留 12 段"); return; }
    setSegments((current) => [...current, {
      key: `${Date.now()}-${Math.random()}`,
      assetId: asset.id, startMs: 0, endMs: asset.durationMs && asset.durationMs > 0 ? asset.durationMs : 1000,
    }]);
    setActiveIndex(segments.length);
    setSequencePreview(false);
    setError("");
  };
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= segments.length) return;
    setSegments((current) => {
      const copy = [...current];
      [copy[index], copy[target]] = [copy[target]!, copy[index]!];
      return copy;
    });
    setActiveIndex(target);
  };
  const playCurrent = () => {
    if (!active || !player.current) return;
    setSequencePreview(false);
    player.current.currentTime = active.startMs / 1000;
    void player.current.play();
  };
  useEffect(() => {
    if (!sequencePreview || !active || !player.current) return;
    const media = player.current;
    const start = () => { media.currentTime = active.startMs / 1000; void media.play().catch(() => undefined); };
    if (media.readyState >= 1) start();
    else media.addEventListener("loadedmetadata", start, { once: true });
    return () => media.removeEventListener("loadedmetadata", start);
  }, [sequencePreview, activeIndex, active?.assetId]);

  const submit = async () => {
    if (!valid || taskActive || submitting) return;
    setSubmitting(true);
    setError("");
    setNote("");
    try {
      const result = await api.createManualVideoEdit(shotId, segments.map(({ assetId, startMs, endMs }) => ({ assetId, startMs, endMs })));
      pendingId.current = result.edit.id;
      setEdits((current) => [result.edit, ...current]);
      setNote("已提交本机精剪任务；原视频不变，完成后产生一个未优选的新候选。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="shot-video-edit">
      <div className="shot-video-edit__heading">
        <div><span className="shot-video-edit__kicker">MANUAL CUT</span><h3>片段精剪合成</h3>
          <p>只取同一分镜候选视频中的满意部分，可重复取用同一原片。按下方顺序无转场拼接，声音同步保留；不调用 AI、不自动优选。</p></div>
        <span className="shot-video-edit__total">{segments.length} 段 · {seconds(totalMs)} 秒</span>
      </div>
      {videos.length === 0 ? <p className="hint">本镜还没有可精剪的视频候选。</p> : <>
        <div className="shot-video-edit__sources">
          {videos.map((asset, index) => <button key={asset.id} className="ghost" type="button" onClick={() => add(asset)}>
            添加候选 {videos.length - index}{asset.selected ? " · 当前优选" : ""}{asset.durationMs ? ` · ${seconds(asset.durationMs)} 秒` : ""}
            {` · ${new Date(asset.createdAt).toLocaleString("zh-CN")}`}{asset.manualEditId ? " · 人工精剪" : ""}
          </button>)}
        </div>
        {segments.length > 0 && <div className="shot-video-edit__workspace">
          <div className="shot-video-edit__segments">
            {segments.map((segment, index) => <div key={segment.key} className={`shot-video-edit__segment${index === activeIndex ? " is-active" : ""}`}>
              <button type="button" className="shot-video-edit__segment-name" onClick={() => { setActiveIndex(index); setSequencePreview(false); }}>
                {index + 1}. 候选 {videos.length - videos.findIndex((asset) => asset.id === segment.assetId)}
                {` · ${segment.assetId.slice(-6)}`} · {seconds(segment.endMs - segment.startMs)} 秒
              </button>
              <label>起点 <input type="number" min="0" step="0.001" value={seconds(segment.startMs)}
                onChange={(event) => update(index, { startMs: toMs(event.target.value) })} /> 秒</label>
              <label>终点 <input type="number" min="0.2" step="0.001" value={seconds(segment.endMs)}
                onChange={(event) => update(index, { endMs: toMs(event.target.value) })} /> 秒</label>
              <div className="shot-video-edit__segment-actions">
                <button type="button" className="ghost" disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
                <button type="button" className="ghost" disabled={index === segments.length - 1} onClick={() => move(index, 1)}>↓</button>
                <button type="button" className="ghost" onClick={() => {
                  setSegments((current) => current.filter((_, position) => position !== index));
                  setActiveIndex(Math.max(0, Math.min(activeIndex, segments.length - 2)));
                  setSequencePreview(false);
                }}>移除</button>
              </div>
            </div>)}
          </div>
          <div className="shot-video-edit__preview">
            {activeAsset && <video ref={player} key={activeAsset.id} controls preload="metadata"
              src={mediaUrl(`/api/assets/${activeAsset.id}/file`)}
              onTimeUpdate={(event) => {
                if (!active || event.currentTarget.currentTime * 1000 < active.endMs - 50) return;
                event.currentTarget.pause();
                if (sequencePreview && activeIndex < segments.length - 1) setActiveIndex(activeIndex + 1);
                else setSequencePreview(false);
              }} />}
            <div className="shot-video-edit__preview-actions">
              <button type="button" className="ghost" disabled={!active} onClick={() => active && update(activeIndex, { startMs: Math.round((player.current?.currentTime ?? 0) * 1000) })}>以播放位置设起点</button>
              <button type="button" className="ghost" disabled={!active} onClick={() => active && update(activeIndex, { endMs: Math.round((player.current?.currentTime ?? 0) * 1000) })}>以播放位置设终点</button>
              <button type="button" className="ghost" disabled={!active} onClick={playCurrent}>试听该段</button>
              <button type="button" className="ghost" disabled={!valid} onClick={() => { setActiveIndex(0); setSequencePreview(true); }}>顺序试看</button>
            </div>
            <p className="hint">保留原画质，无损剪切拼接；不同画幅只补边。先播放定位，再抓取起止点；也可直接输入秒数。片段至少 0.2 秒，总长不超过 120 秒。</p>
          </div>
        </div>}
        <div className="shot-video-edit__footer">
          <button type="button" className="primary" disabled={!valid || taskActive || submitting} onClick={() => void submit()}>
            {submitting ? "提交中…" : taskActive ? "本镜精剪中…" : "合成新视频候选"}
          </button>
          {!valid && segments.length > 0 && <span className="hint">请检查区间、源视频时长和总时长。</span>}
        </div>
      </>}
      {note && <div className="ok-box">{note}</div>}
      {error && <div className="err-box">{error}</div>}
      {edits.length > 0 && <div className="shot-video-edit__history">
        {edits.slice(0, 5).map((edit) => <div key={edit.id}>
          <span>{new Date(edit.createdAt).toLocaleString("zh-CN")} · {edit.segments.length} 段 · {edit.status === "succeeded" ? "候选已生成" : edit.status === "failed" ? "失败" : edit.progressText || "等待中"}</span>
          {edit.status === "succeeded" && <a href={mediaUrl(`/api/assets/${edit.outputAssetId}/file`)} target="_blank" rel="noreferrer">预览成片</a>}
          {edit.status === "failed" && <span className="is-error">{edit.errorText}</span>}
        </div>)}
      </div>}
    </section>
  );
}
