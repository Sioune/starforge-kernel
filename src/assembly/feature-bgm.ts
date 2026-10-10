import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { basename, extname, join, resolve, relative } from "node:path";
import { DATA_DIR, get, nowIso, projectAssetDir, run } from "../db.ts";
import { FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { withMediaWork } from "../runtime/media-work.ts";

export type BgmMode = "default" | "custom";
export const BGM_DIR = resolve(process.env.KERNEL_BGM_DIR ?? join(DATA_DIR, "assets", "bgm"));
// One-time startup initialization, not a directory check for every list item.
mkdirSync(BGM_DIR, { recursive: true });
const extensions = [".mp3", ".m4a", ".wav", ".aac", ".ogg", ".flac"];
type BgmRow = { id: string; episode_id: string; drama_id: string; ord: number;
  bgm_mode: string; bgm_custom_path: string | null; bgm_custom_name: string | null };
export class BgmError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 409) { super(message); this.code=code; this.status=status; }
}
function assemblyRow(id: string) {
  return get<BgmRow>(`SELECT a.id,a.episode_id,e.drama_id,e.ord,a.bgm_mode,a.bgm_custom_path,a.bgm_custom_name
    FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?`, id);
}
function customDir(row: BgmRow) {
  if (!/^asm_[A-Za-z0-9_-]+$/.test(row.id)) throw new BgmError("BGM_ASSEMBLY_INVALID", "非法总装编号");
  return join(projectAssetDir(row.drama_id), "bgm", row.id);
}
function validCustomPath(row: BgmRow) {
  if (!row.bgm_custom_path) return null;
  const path = resolve(row.bgm_custom_path), rel = relative(customDir(row), path);
  if (!rel || rel.startsWith("..") || resolve(customDir(row), rel) !== path || !extensions.includes(extname(path).toLowerCase())) return null;
  return path;
}
function isFile(path: string | null) {
  try { return Boolean(path && statSync(path).isFile()); } catch { return false; }
}
export function resolveFeatureBgm(episodeOrd: number): string | null {
  if (!existsSync(BGM_DIR)) return null;
  const wanted = episodeOrd % 2 === 0 ? "bgm2" : "bgm1";
  const files = readdirSync(BGM_DIR, { withFileTypes: true });
  for (const ext of extensions) {
    const hit = files.find(entry => entry.isFile() && entry.name.toLowerCase() === wanted + ext);
    if (hit) return join(BGM_DIR, hit.name);
  }
  return null;
}
export function assemblyBgmInfo(assemblyId: string) {
  const row = assemblyRow(assemblyId);
  if (!row) throw new BgmError("ASSEMBLY_NOT_FOUND", "总装不存在", 404);
  const customPath = validCustomPath(row), defaultPath = resolveFeatureBgm(row.ord);
  const mode: BgmMode = row.bgm_mode === "custom" ? "custom" : "default";
  const activePath = mode === "custom" ? customPath : defaultPath;
  return { mode, defaultDirectory: BGM_DIR, defaultFileName: defaultPath ? basename(defaultPath) : null,
    expectedDefaultName: row.ord % 2 === 0 ? "BGM2" : "BGM1",
    customFileName: row.bgm_custom_name, customAvailable: isFile(customPath),
    activeFileName: mode === "custom" ? row.bgm_custom_name : defaultPath ? basename(defaultPath) : null,
    available: isFile(activePath) };
}
export function assemblyBgmPath(assemblyId: string, mode?: BgmMode) {
  const row = assemblyRow(assemblyId);
  if (!row) throw new BgmError("ASSEMBLY_NOT_FOUND", "总装不存在", 404);
  const selected = mode ?? (row.bgm_mode === "custom" ? "custom" : "default");
  const path = selected === "custom" ? validCustomPath(row) : resolveFeatureBgm(row.ord);
  if (!isFile(path)) throw new BgmError("BGM_FILE_MISSING", selected === "custom"
    ? "自选 BGM 未上传或文件已丢失，请重新上传；不会擅自改用默认 BGM"
    : `默认 BGM 缺失，请将 ${row.ord % 2 === 0 ? "BGM2" : "BGM1"}.mp3（或 WAV/M4A/AAC/OGG/FLAC）放入 ${BGM_DIR}`);
  return path!;
}
export function assertBgmEditable(assemblyId: string) {
  if (get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running')", assemblyId)) {
    throw new BgmError("BGM_RENDER_IN_PROGRESS", "字幕成片正在排队或合成，请完成后再更改 BGM");
  }
}
async function probeAudio(path: string): Promise<void> {
  return withMediaWork("bgm-probe", path, path, async () => {
    let output: string;
    try {
      ({ stdout: output } = await captureObservedProcess(FFPROBE_EXECUTABLE,
        ["-v","error","-show_entries","stream=codec_type:stream_disposition=attached_pic:format=duration","-of","json",path],
        { timeoutMs: 15_000 }));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "PROCESS_CANCELLED" || code?.startsWith("MEDIA_WORK_")) throw error;
      if (code === "PROCESS_TIMEOUT" || code === "PROCESS_STALLED")
        throw new BgmError("BGM_PROBE_TIMEOUT", "音频读取超时，请检查文件", 422);
      if (code === "ENOENT" || code === "EACCES")
        throw new BgmError("BGM_PROBE_FAILED", "无法启动音频校验，请检查 FFprobe 配置", 422);
      throw new BgmError("BGM_AUDIO_INVALID", "文件不是有效的纯音频 BGM，请上传可播放的音频文件", 422);
    }
    try {
      const info = JSON.parse(output), duration = Number(info.format?.duration);
      if (!info.streams?.some((s: {codec_type:string}) => s.codec_type === "audio") ||
        info.streams?.some((s: {codec_type:string;disposition?:{attached_pic?:number}}) => s.codec_type === "video" && !s.disposition?.attached_pic) || !Number.isFinite(duration) || duration <= 0) throw new Error();
    } catch { throw new BgmError("BGM_AUDIO_INVALID", "文件不是有效的纯音频 BGM，请上传可播放的音频文件", 422); }
  });
}
export async function uploadAssemblyBgm(assemblyId: string, file: File) {
  const row = assemblyRow(assemblyId);
  if (!row) throw new BgmError("ASSEMBLY_NOT_FOUND","总装不存在",404);
  assertBgmEditable(assemblyId);
  const ext = extname(file.name).toLowerCase();
  if (!extensions.includes(ext)) throw new BgmError("BGM_FORMAT_UNSUPPORTED","支持 MP3、WAV、M4A、AAC、OGG、FLAC",415);
  if (file.size === 0 || file.size > 100 * 1024 * 1024) throw new BgmError("BGM_SIZE_INVALID","BGM 不能为空，且不能超过 100MB",413);
  const bytes = Buffer.from(await file.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const dir = customDir(row), path = join(dir, digest + ext);
  await mkdir(dir, { recursive: true });
  let created = false, validated = false;
  try { await writeFile(path, bytes, { flag: "wx" }); created = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  try {
    await probeAudio(path);
    validated = true;
    assertBgmEditable(assemblyId);
    if (!assemblyRow(assemblyId)) throw new BgmError("ASSEMBLY_NOT_FOUND","总装已被删除",404);
    const {assemblyBgmSettings,rememberUpscaleSoundtrackEdit}=await import("./upscale-soundtrack.ts");
    assertBgmEditable(assemblyId);
    const before=assemblyBgmSettings(assemblyId);
    run("UPDATE assemblies SET bgm_mode='custom',bgm_custom_path=?,bgm_custom_name=?,include_bgm=1,updated_at=? WHERE id=?",
      path, basename(file.name).replace(/[\x00-\x1f]/g,"").slice(0,200), nowIso(), assemblyId);
    rememberUpscaleSoundtrackEdit(assemblyId,before);
  } catch(error) {
    // A concurrent identical upload may already use valid content. Only discard invalid new content.
    if (created && !validated) await unlink(path).catch(() => undefined);
    throw error;
  }
  return assemblyBgmInfo(assemblyId);
}
