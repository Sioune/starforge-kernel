export type ProjectWriteToken = { dramaId: string; generation: number; sequence: number; key: string };

/** Fences explicit writes only. Project reads never create a write token. */
export class ProjectWriteFence {
  private dramaId = "";
  private generation = 0;
  private sequence = 0;
  private versions = new Map<string, number>();
  private pending = new Map<string, number>();
  activate(dramaId: string) {
    if (this.dramaId === dramaId) return false;
    this.dramaId = dramaId;
    this.generation++;
    this.versions.clear();
    this.pending.clear();
    return true;
  }
  close() { this.dramaId = ""; this.generation++; this.versions.clear(); this.pending.clear(); }
  busy() { return this.pending.size > 0; }
  begin(dramaId: string, key: string): ProjectWriteToken | undefined {
    if (!dramaId || dramaId !== this.dramaId || this.pending.has("*") || (key === "*" && this.busy())) return;
    const sequence = ++this.sequence;
    this.versions.set(key, sequence);
    this.pending.set(key, sequence);
    return { dramaId, generation: this.generation, sequence, key };
  }
  current(token: ProjectWriteToken) {
    return token.dramaId === this.dramaId && token.generation === this.generation
      && token.sequence === this.versions.get(token.key);
  }
  finish(token: ProjectWriteToken) {
    if (!this.current(token)) return false;
    this.pending.delete(token.key);
    return true;
  }
}
