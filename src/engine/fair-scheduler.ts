export type FairCandidate = {
  id: string; group: string; dramaId: string | null; priority: number;
  prioritizedAt: string | null; createdAt: string;
  /** Once admitted to the shared account FIFO, preserve that place until dispatch/withdrawal. */
  leaseSequence?: number;
};

/** One account/lane is one scheduling pool. Pinned tasks get a bounded boost, not permanent exclusion. */
export class FairScheduler {
  private clock = 0;
  private served = new Map<string, Map<string, number>>();
  private priorityBurst = new Map<string, number>();
  private pollNext = new Map<string, boolean>();

  heads<T extends FairCandidate>(candidates: T[]): T[] {
    const groups = new Map<string, T[]>();
    for (const candidate of candidates) {
      const rows = groups.get(candidate.group) ?? [];
      rows.push(candidate); groups.set(candidate.group, rows);
    }
    return [...groups].map(([group, rows]) => {
      const admitted = rows.filter((row) => row.leaseSequence !== undefined)
        .sort((a, b) => a.leaseSequence! - b.leaseSequence!);
      if (admitted.length) return admitted[0];
      const pinned = rows.filter((row) => row.priority > 0);
      const normal = rows.filter((row) => row.priority <= 0);
      const boosted = pinned.length > 0 && (!normal.length || (this.priorityBurst.get(group) ?? 0) < 2);
      const eligible = boosted ? pinned : normal.length ? normal : rows;
      const recency = this.served.get(group);
      return eligible.sort((a, b) =>
        (recency?.get(a.dramaId ?? "unscoped") ?? 0) - (recency?.get(b.dramaId ?? "unscoped") ?? 0)
        || b.priority - a.priority
        || (a.priority > 0 ? (b.prioritizedAt ?? "").localeCompare(a.prioritizedAt ?? "") : 0)
        || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    }).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  dispatched(candidate: FairCandidate): void {
    const recency = this.served.get(candidate.group) ?? new Map<string, number>();
    recency.set(candidate.dramaId ?? "unscoped", ++this.clock); this.served.set(candidate.group, recency);
    this.priorityBurst.set(candidate.group, candidate.priority > 0 ? (this.priorityBurst.get(candidate.group) ?? 0) + 1 : 0);
  }

  prefersPoll(lane: string): boolean { return this.pollNext.get(lane) ?? false; }
  noteKind(lane: string, kind: "queued" | "poll"): void { this.pollNext.set(lane, kind === "queued"); }
}
