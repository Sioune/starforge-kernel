import { useEffect, useId, useState } from "react";
import { ancientCharacterCard, ancientCharacterPhase, type AncientCharacterStyleId } from "../../src/shared/character-label-style.ts";

export function CharacterLabelCard({ styleId, name, subtitle, canvasWidth, canvasHeight, opacity = 1, reveal = 1 }: {
  styleId: AncientCharacterStyleId; name: string; subtitle: string; canvasWidth: number; canvasHeight: number; opacity?: number; reveal?: number;
}) {
  const layout = ancientCharacterCard(styleId, name, subtitle, canvasWidth, canvasHeight);
  const clipId = "character-card-" + useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  return <svg viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label={`${name}${subtitle ? " · " + subtitle : ""}`} className="ancient-character-card">
    <defs><clipPath id={clipId}><rect x="0" y="0" width={layout.width * reveal} height={layout.height} /></clipPath></defs>
    {layout.shapes.map((shape, index) => <polygon key={index} points={shape.points.map(point => point.join(",")).join(" ")}
      fill={shape.color} opacity={shape.opacity * opacity} clipPath={styleId === "ink-scroll" || shape.trim ? `url(#${clipId})` : undefined} />)}
    {layout.lines.map((line, index) => <text key={index} x={line.x} y={line.y} dominantBaseline="text-before-edge"
      fontFamily={`${line.font}, SimSun, serif`} fontSize={line.size} fontWeight={line.bold ? 700 : 400} fill={line.color} opacity={opacity}
      clipPath={styleId === "ink-scroll" ? `url(#${clipId})` : undefined}>{line.text}</text>)}
  </svg>;
}

/** Animate only the small overlay, rather than re-rendering the entire assembly editor every frame. */
export function LiveCharacterLabelCard({ video, timelineStartMs, sourceInMs, speed, timeMs, startMs, endMs, fadeMs, ...card }: {
  video: HTMLVideoElement | null; timelineStartMs: number; sourceInMs: number; speed: number; timeMs: number;
  startMs: number; endMs: number; fadeMs: number;
  styleId: AncientCharacterStyleId; name: string; subtitle: string; canvasWidth: number; canvasHeight: number;
}) {
  const [clock, setClock] = useState(timeMs);
  useEffect(() => { setClock(timeMs); }, [timeMs]);
  useEffect(() => {
    if (!video) return;
    let frame = 0, disposed = false;
    const update = () => {
      if (disposed) return;
      setClock(timelineStartMs + Math.max(0, video.currentTime * 1000 - sourceInMs) / speed);
      if (!video.paused && !video.ended) frame = requestAnimationFrame(update);
    };
    const start = () => { cancelAnimationFrame(frame); update(); };
    const pause = () => { cancelAnimationFrame(frame); update(); };
    video.addEventListener("play", start); video.addEventListener("pause", pause); video.addEventListener("seeked", start);
    start();
    return () => { disposed = true; cancelAnimationFrame(frame); video.removeEventListener("play", start); video.removeEventListener("pause", pause); video.removeEventListener("seeked", start); };
  }, [video, timelineStartMs, sourceInMs, speed]);
  const phase = ancientCharacterPhase(startMs, endMs, fadeMs, clock);
  return <CharacterLabelCard {...card} opacity={phase.opacity} reveal={phase.reveal} />;
}
