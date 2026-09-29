/** Visual observations are facts about one candidate panel, not deductions from its prompt. */
export const PROP_STATES = ["worn", "held", "visible", "in-container", "released", "airborne", "falling", "on-ground", "absent"] as const;
export type PropState = typeof PROP_STATES[number];
export const PROP_STATE_LABELS: Record<PropState, string> = {
  worn: "佩戴", held: "持有", visible: "可见", "in-container": "容器内", released: "刚释放",
  airborne: "空中", falling: "下落中", "on-ground": "已落地", absent: "离开画面",
};
export const PROP_PANELS = ["first", "transition-1", "transition-2", "last"] as const;
export type PropPanel = typeof PROP_PANELS[number];
export type PropVisualObservation = {
  propName: string; state: PropState; holder: string; panel: PropPanel; note: string;
};
export type PropVisualEvidence = {
  version: "prop-visual-evidence-v1"; assetId: string; assetSha256: string;
  inputSignature: string; observations: PropVisualObservation[];
};

/** Unknown entities, uncertain observations and contradictory panel states provide no authority. */
export function confirmedPropObservations(value: unknown, knownNames: string[]): PropVisualObservation[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set(knownNames);
  const byPanel = new Map<string, PropVisualObservation[]>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || raw.confidence !== "clear") continue;
    const propName = typeof raw.propName === "string" ? raw.propName.trim() : "";
    const holder = typeof raw.holder === "string" ? raw.holder.trim() : "";
    const note = typeof raw.note === "string" ? raw.note.trim() : "";
    if (!allowed.has(propName) || !PROP_STATES.includes(raw.state) || !PROP_PANELS.includes(raw.panel)
      || !note || note.length > 2000 || (["worn", "held"].includes(raw.state) && !holder)) continue;
    const entry = { propName, state: raw.state as PropState, holder, panel: raw.panel as PropPanel, note };
    const key = `${propName}:${raw.panel}`;
    byPanel.set(key, [...(byPanel.get(key) ?? []), entry]);
  }
  return [...byPanel.values()].flatMap((entries) => {
    const signatures = new Set(entries.map((entry) => `${entry.state}:${entry.holder}`));
    return signatures.size === 1 ? [entries[0]!] : [];
  });
}
