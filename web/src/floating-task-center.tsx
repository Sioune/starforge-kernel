import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent, type CSSProperties } from "react";

const STORAGE_KEY = "kernel.task-center.float.v1";
const HOLD_MS = 400, EDGE = 24, MARGIN = 8;
type Position = { x: number; y: number };
type Placement = { position: Position | null; docked: boolean };
function readPlacement(): Placement {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (saved && typeof saved.docked === "boolean" && (saved.position === null
      || saved.position && Number.isFinite(saved.position.x) && Number.isFinite(saved.position.y))) return saved;
  } catch { /* Private browsing or an old preference must not block task controls. */ }
  return { position: null, docked: false };
}
function clamp(position: Position, width: number, height: number): Position {
  return { x: Math.max(MARGIN, Math.min(position.x, innerWidth - width - MARGIN)),
    y: Math.max(MARGIN, Math.min(position.y, innerHeight - Math.min(height, innerHeight - 2 * MARGIN) - MARGIN)) };
}

/** Only presentation is persisted. Moving/hiding this panel never changes a task. */
export function FloatingTaskCenter({ children, attentionCount }: { children: ReactNode; attentionCount: number }) {
  const [placement, setPlacement] = useState(readPlacement);
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState(() => ({ width: innerWidth, height: innerHeight }));
  const [defaultTop, setDefaultTop] = useState(90);
  const container = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: number; start: Position; origin: Position; width: number; height: number;
    timer?: ReturnType<typeof setTimeout>; active: boolean; latest: Position; target: HTMLElement } | null>(null);
  const suppressClick = useRef(false);
  useLayoutEffect(() => {
    if (!placement.position && !placement.docked && container.current) {
      const top = container.current.getBoundingClientRect().top;
      if (top !== defaultTop) setDefaultTop(top);
    }
  });

  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(placement)); } catch { /* Still usable without persistence. */ } }, [placement]);
  useEffect(() => {
    const cancel = () => {
      const current = gesture.current;
      if (current?.timer) clearTimeout(current.timer);
      if (current?.active) suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 0);
      if (current?.target.hasPointerCapture(current.id)) current.target.releasePointerCapture(current.id);
      gesture.current = null; setDragging(false);
    };
    const resize = () => { cancel(); setViewport({ width: innerWidth, height: innerHeight }); };
    window.addEventListener("resize", resize); window.addEventListener("blur", cancel);
    return () => { cancel(); window.removeEventListener("resize", resize); window.removeEventListener("blur", cancel); };
  }, []);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element || !placement.position) return;
    const rect = element.getBoundingClientRect();
    const next = clamp(placement.position, placement.docked ? 44 : rect.width, placement.docked ? 96 : rect.height);
    if (next.x !== placement.position.x || next.y !== placement.position.y) setPlacement(old => ({ ...old, position: next }));
  }, [placement.position, placement.docked, viewport]);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || gesture.current || placement.docked
      || !(event.target instanceof Element) || !event.target.closest(".job-running-pill")) return;
    const rect = event.currentTarget.getBoundingClientRect();
    suppressClick.current = false;
    const current = { id: event.pointerId, start: { x: event.clientX, y: event.clientY },
      origin: { x: rect.left, y: rect.top }, width: rect.width, height: rect.height,
      active: false, latest: { x: rect.left, y: rect.top }, target: event.currentTarget, timer: undefined as ReturnType<typeof setTimeout> | undefined };
    current.timer = setTimeout(() => {
      if (gesture.current !== current) return;
      current.active = true; suppressClick.current = true;
      current.target.setPointerCapture(current.id); setDragging(true);
      setPlacement({ position: current.origin, docked: false });
    }, HOLD_MS);
    gesture.current = current;
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    const dx = event.clientX - current.start.x, dy = event.clientY - current.start.y;
    if (!current.active) {
      if (Math.hypot(dx, dy) > 10) { clearTimeout(current.timer); current.timer = undefined; suppressClick.current = true; }
      return;
    }
    event.preventDefault();
    current.latest = clamp({ x: current.origin.x + dx, y: current.origin.y + dy }, current.width, current.height);
    setPlacement({ position: current.latest, docked: false });
  };
  const end = (event: PointerEvent<HTMLDivElement>, cancelled = false) => {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    // A docked handle replaces the original pointer target, so the browser may
    // omit its synthetic click. Never suppress the user's next deliberate click.
    setTimeout(() => { suppressClick.current = false; }, 0);
    clearTimeout(current.timer); gesture.current = null;
    if (current.target.hasPointerCapture(current.id)) current.target.releasePointerCapture(current.id);
    if (current.active) {
      suppressClick.current = true;
      setPlacement({ position: cancelled ? current.origin : current.latest,
        docked: !cancelled && (event.clientX >= innerWidth - EDGE || current.latest.x + current.width >= innerWidth - MARGIN - 1) });
      setDragging(false);
    }
  };
  const dock = () => {
    const rect = container.current?.getBoundingClientRect();
    setPlacement(old => ({ position: old.position ?? (rect ? { x: rect.left, y: rect.top } : null), docked: true }));
  };
  const position = placement.position;
  return <div ref={container} className={`task-center-float${placement.docked ? " is-docked" : ""}${dragging ? " is-dragging" : ""}`}
    style={{ ...(position || placement.docked ? { position: "fixed", top: position?.y ?? 90,
      ...(placement.docked ? { right: 0, left: "auto" } : { left: position!.x, right: "auto" }) } : {}),
      "--task-center-available-height": `${Math.max(80, viewport.height - (position?.y ?? defaultTop) - MARGIN)}px` } as CSSProperties & { "--task-center-available-height": string }}
    onPointerDown={start} onPointerMove={move} onPointerUp={event => end(event)} onPointerCancel={event => end(event,true)}
    onPointerLeave={() => { const current=gesture.current; if(current&&!current.active){clearTimeout(current.timer);gesture.current=null;suppressClick.current=false;} }}
    onLostPointerCapture={event => { if (gesture.current?.active) end(event,true); }}
    onClickCapture={event => { if (suppressClick.current && event.detail !== 0) { suppressClick.current = false; event.preventDefault(); event.stopPropagation(); } }}
    onContextMenu={event => { if (gesture.current) event.preventDefault(); }}>
    {placement.docked ? <button type="button" className="task-center-restore" aria-label="展开后台任务中心"
      title="展开后台任务中心" onClick={() => setPlacement(old => ({ ...old, docked: false }))}>
      <span aria-hidden="true">‹</span><span>任务</span>{attentionCount > 0 && <span className="task-center-dock-count">{attentionCount}</span>}
    </button> : <>
      {children}
      <button type="button" className="task-center-dock" aria-label="向右收起后台任务中心" title="向右收起；标题栏长按可拖动" onClick={dock}>›</button>
    </>}
  </div>;
}
