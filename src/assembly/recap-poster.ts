import { existsSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { all, get } from "../db.ts";
import { DISTRIBUTION_POSTERS_DIR, distributionPoster } from "../distribution/posters.ts";

const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Recaps may never use a shared poster matched only by E01/E02. Ambiguous ownership fails closed. */
export function findRecapPoster(episodeId: string) {
  const source = get<{id:string;drama_id:string;code:string;title:string;drama_title:string}>(
    "SELECT e.id,e.drama_id,e.code,e.title,d.title AS drama_title FROM episodes e JOIN dramas d ON d.id=e.drama_id WHERE e.id=?", episodeId);
  if (!source) return null;
  const dramas = all<{id:string;title:string}>("SELECT id,title FROM dramas");
  const code = source.code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const codePattern = new RegExp(`(^|[_\\-\\s])${code}([_\\-\\s.]|$)`, "i");
  const siblings = all<{id:string;title:string}>("SELECT id,title FROM episodes WHERE drama_id=? AND lower(code)=lower(?)", source.drama_id, source.code);
  const roots = [join(DISTRIBUTION_POSTERS_DIR, source.drama_id), DISTRIBUTION_POSTERS_DIR];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const candidates = readdirSync(root, {withFileTypes:true}).filter(entry => {
      if (!entry.isFile() || ![".png",".jpg",".jpeg"].includes(extname(entry.name).toLowerCase()) || !codePattern.test(entry.name)) return false;
      const prefix = key(entry.name.split(/[_\-]/u)[0]);
      const matches = dramas.filter(drama => key(drama.title).startsWith(prefix));
      const token = codePattern.exec(entry.name)!;
      const titlePart = key(entry.name.slice(token.index + token[0].length, -extname(entry.name).length)
        .replace(/[_\-](?:3x4|3×4|4x3|4×3|16x9|16×9)$/i, ""));
      const exactEpisodeTitle = titlePart === key(source.title) && Boolean(titlePart);
      if (siblings.length > 1 && (!exactEpisodeTitle || siblings.filter(e => key(e.title) === titlePart).length !== 1)) return false;
      if (root !== DISTRIBUTION_POSTERS_DIR) {
        // The folder is explicit ownership, but a filename explicitly naming another project is contradictory.
        return !matches.length || matches.every(drama => drama.id === source.drama_id);
      }
      return prefix.length >= 4 && matches.length === 1 && matches[0].id === source.drama_id &&
        exactEpisodeTitle;
    }).map(entry => distributionPoster(join(root,entry.name))!).filter(poster => poster.exists && poster.valid)
      .sort((a,b) => a.fileName.localeCompare(b.fileName,"zh-CN"));
    if (candidates.length) return candidates[0];
  }
  return null;
}
