/** Relations learned from read receipts let a shot/assembly edit invalidate its
 * project without invalidating unrelated providers or projects. Unknown owners
 * conservatively invalidate the dependent collections. */
export class ApiReadDependencies {
  private owners = new Map<string, { episodeId?: string; dramaId?: string }>();
  remember(value: unknown) {
    if (!value || typeof value !== "object") return;
    const result = value as Record<string, unknown>;
    const items: unknown[] = [result.shot, result.episode, result.assembly, result.drama];
    for (const key of ["shots", "episodes", "assemblies"]) if (Array.isArray(result[key])) items.push(...result[key]);
    for (const value of items) {
      const item = value as Record<string, unknown> | undefined;
      if (!item || typeof item.id !== "string") continue;
      const old = this.owners.get(item.id) ?? {};
      this.owners.set(item.id, { ...old,
        ...(typeof item.episodeId === "string" ? { episodeId: item.episodeId } : {}),
        ...(typeof item.dramaId === "string" ? { dramaId: item.dramaId } : {}) });
    }
  }
  affected(writePath: string): (readPath: string) => boolean {
    const parts = writePath.split("?")[0].split("/").filter(Boolean).slice(1);
    const [resource, id] = parts;
    if (resource === "profiles" || resource === "reference-host") return path => {
      const target = path.split("?")[0];
      return target.startsWith(`/api/${resource}`) || target === "/api/adapters"
        || /\/(?:reference-packing|references)$/.test(target) || target.startsWith("/api/runtime/");
    };
    if (!["dramas", "episodes", "shots", "assemblies", "jobs", "assets", "asset-items", "distribution", "browser-automation", "assembly-subtitles", "assembly-renders"].includes(resource)) return () => true;
    const owner = id ? this.owners.get(id) : undefined;
    const episodeId = resource === "episodes" ? id : owner?.episodeId;
    const dramaId = resource === "dramas" ? id : owner?.dramaId ?? (episodeId ? this.owners.get(episodeId)?.dramaId : undefined);
    return path => {
      const target = path.split("?")[0];
      const read = target.split("/").filter(Boolean).slice(1);
      const [readResource, readId] = read;
      if (["jobs", "pipeline-feed", "runtime", "assembly-renders", "assembly-subtitles", "distribution", "browser-automation", "costs"].includes(readResource)) return true;
      if (readResource === resource && (!id || !readId || readId === id)) return true;
      if (readResource === "dramas") return !readId || !dramaId || readId === dramaId;
      if (resource === "profiles" || resource === "reference-host") return false;
      if (readResource === "episodes") return !episodeId || readId === episodeId;
      if (readResource === "shots") {
        if (resource === "assemblies" && parts[2] === "character-labels") return false;
        const readOwner = readId ? this.owners.get(readId) : undefined;
        return !episodeId || !readOwner?.episodeId || readOwner.episodeId === episodeId;
      }
      if (readResource === "assemblies") {
        const readOwner = readId ? this.owners.get(readId) : undefined;
        if (resource === "assemblies") {
          if (!readId || readId === id) return true;
          // Character labels belong to the drama. Another open episode of the
          // same drama must not accept its pre-save label receipt.
          if (parts[2] === "character-labels" && read[2] === "character-labels")
            return !dramaId || !readOwner?.dramaId || readOwner.dramaId === dramaId;
          return false;
        }
        return !episodeId || !readOwner?.episodeId || readOwner.episodeId === episodeId;
      }
      if (["asset-items", "assets"].includes(readResource)) {
        if (resource === "assemblies") return false;
        const scope = new URL(path, "http://localhost").searchParams.get("dramaId");
        return !dramaId || !scope || scope === dramaId;
      }
      return false;
    };
  }
}
