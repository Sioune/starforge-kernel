import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-status-read-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, toJson } = await import("../db.ts");
const { withAssemblyStatusReads, assemblyStatusMemo } = await import("./status-read-context.ts");
const { assemblyRenderInputVersion, mediaInputFileVersion } = await import("./render-input-version.ts");
const { getAssemblySubtitleTrack, assemblySubtitleFeatureInputVersion } = await import("./subtitles.ts");
const { assemblyUpscaleInfo } = await import("./upscale.ts");
const path = join(directory, "video.mp4");
const mutableFs = fs as unknown as { statSync: typeof fs.statSync };
writeFileSync(path, "fixture-source");
const stamp = new Date().toISOString();
db.prepare("INSERT INTO dramas(id,title,created_at,updated_at) VALUES('dra_status','状态',?,?)").run(stamp, stamp);
db.prepare("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES('eps_status','dra_status','E01','状态',1,?,?)").run(stamp, stamp);
db.prepare("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES('sht_status','eps_status','SH001','镜头',1,?,?)").run(stamp, stamp);
db.prepare("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,bytes,selected,created_at) VALUES('ast_status','dra_status','sht_status','video','video/mp4',?,14,1,?)").run(path, stamp);
db.prepare(`INSERT INTO assemblies(id,episode_id,title,delivery_mode,edl_json,include_bgm,include_recap,include_preview,created_at,updated_at)
  VALUES('asm_status','eps_status','状态','upscale',?,0,0,0,?,?)`).run(toJson({ clips: [{ shotId: "sht_status", assetId: "ast_status", startMs: 0, endMs: 1000 }] }), stamp, stamp);
db.prepare(`INSERT INTO assembly_subtitle_tracks(id,assembly_id,status,cues_json,created_at,updated_at)
  VALUES('str_status','asm_status','draft','[]',?,?)`).run(stamp, stamp);
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("combined status shares source file identities, while every new observation remains fresh", () => {
  const realStat = fs.statSync;
  let sourceReads = 0;
  mutableFs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
    if (String(args[0]) === path) sourceReads++;
    return realStat(...args);
  }) as typeof fs.statSync;
  syncBuiltinESMExports();
  try {
    const combined = withAssemblyStatusReads(() => ({ subtitles: getAssemblySubtitleTrack("asm_status"), upscale: assemblyUpscaleInfo("asm_status") }));
    assert.equal(sourceReads, 1, "one current source identity per synchronous observation");
    const separate = { subtitles: getAssemblySubtitleTrack("asm_status"), upscale: assemblyUpscaleInfo("asm_status") };
    assert.deepEqual(combined, separate);
    assert(sourceReads > 1, "independent reads must not reuse a prior file observation");
  } finally { mutableFs.statSync = realStat; syncBuiltinESMExports(); }
});

test("same-path replacement immediately invalidates versions in the next read and in execution guards", () => {
  const before = withAssemblyStatusReads(() => ({ master: assemblyRenderInputVersion("asm_status"), feature: assemblySubtitleFeatureInputVersion("asm_status") }));
  writeFileSync(path, "replacement-source-with-new-bytes");
  const after = withAssemblyStatusReads(() => ({ master: assemblyRenderInputVersion("asm_status"), feature: assemblySubtitleFeatureInputVersion("asm_status") }));
  assert.notEqual(after.master, before.master); assert.notEqual(after.feature, before.feature);
  assert.equal(assemblyRenderInputVersion("asm_status"), after.master);
});

test("SQL changes during an observation invalidate memoized input proofs", () => {
  withAssemblyStatusReads(() => {
    const before = assemblyRenderInputVersion("asm_status");
    db.prepare("UPDATE assemblies SET fps=fps+1 WHERE id='asm_status'").run();
    assert.notEqual(assemblyRenderInputVersion("asm_status"), before);
  });
});

test("an async descendant cannot retain expired file or version proofs", async () => {
  let before: ReturnType<typeof mediaInputFileVersion>;
  let resolve!: (value: ReturnType<typeof mediaInputFileVersion>) => void;
  const pending = new Promise<ReturnType<typeof mediaInputFileVersion>>(done => resolve = done);
  withAssemblyStatusReads(() => {
    before = mediaInputFileVersion(path);
    queueMicrotask(() => resolve(mediaInputFileVersion(path)));
  });
  writeFileSync(path, "a-further-new-source");
  assert.notDeepEqual(await pending, before!);
  assert.throws(() => withAssemblyStatusReads(() => Promise.resolve(1)), /must be synchronous/);
});

test("memo results do not allow caller mutations to corrupt another status reader", () => {
  withAssemblyStatusReads(() => {
    const first = assemblyStatusMemo("example", () => ({ nested: { ready: true } }));
    first.nested.ready = false;
    assert.equal(assemblyStatusMemo("example", () => ({ nested: { ready: false } })).nested.ready, true);
  });
});
