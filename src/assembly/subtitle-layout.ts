import { db, fromJson, get, nowIso, run, toJson } from "../db.ts";

export function subtitleCanvasScale(height: number): number {
  return Math.max(.7, Math.min(1.5, height / 1112));
}

/** A canvas transition carries the user's proportions and the established defaults. */
export function resizeSubtitleStyle(style: Record<string, unknown>, oldHeight: number, newHeight: number) {
  const oldScale = subtitleCanvasScale(oldHeight), newScale = subtitleCanvasScale(newHeight);
  const next: Record<string, unknown> = { ...style, fitToCanvas: true };
  for (const [key, base] of [["fontSize", 46], ["outlineWidth", 3], ["marginBottom", 116]] as const) {
    const value = style[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const fallback = key === "outlineWidth" ? Math.max(2, Math.round(base * oldScale)) : Math.round(base * oldScale);
    next[key] = value === fallback
      ? key === "outlineWidth" ? Math.max(2, Math.round(base * newScale)) : Math.round(base * newScale)
      : key === "outlineWidth" ? Math.round(value * newScale / oldScale * 10) / 10 : Math.round(value * newScale / oldScale);
  }
  return next;
}

/** Only explicit canvas changes write styles; browsing old delivery keeps its receipt valid. */
export function resizeAssemblyCanvas(id: string, width: number, height: number) {
  const assembly = get<{ canvas_width: number; canvas_height: number }>("SELECT canvas_width,canvas_height FROM assemblies WHERE id=?", id);
  if (!assembly || (assembly.canvas_width === width && assembly.canvas_height === height)) return;
  db.exec("SAVEPOINT subtitle_canvas_resize");
  try {
    const track = get<{ id: string; style_json: string }>("SELECT id,style_json FROM assembly_subtitle_tracks WHERE assembly_id=?", id);
    if (track) run("UPDATE assembly_subtitle_tracks SET style_json=?,updated_at=? WHERE id=?",
      toJson(resizeSubtitleStyle(fromJson<Record<string, unknown>>(track.style_json, {}), assembly.canvas_height, height)), nowIso(), track.id);
    run("UPDATE assemblies SET canvas_width=?,canvas_height=? WHERE id=?", width, height, id);
    db.exec("RELEASE subtitle_canvas_resize");
  } catch (error) { db.exec("ROLLBACK TO subtitle_canvas_resize; RELEASE subtitle_canvas_resize"); throw error; }
}
