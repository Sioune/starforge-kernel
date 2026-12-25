import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const folder = mkdtempSync(join(tmpdir(), "delivery-receipt-"));
process.env.KERNEL_DATA_DIR = folder;
const { db, get, run, toJson, nowIso } = await import("../db.ts");
const { assemblyRenderInputVersion } = await import("../assembly/render-input-version.ts");
const { assemblySubtitleRenderInputVersion } = await import("../assembly/subtitles.ts");
const { deliveryReceiptCurrent, distributionDeliveryReady } = await import("./distribution.ts");

after(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

test("发行只认当前流程已通过交付终检且未过期的字幕成片凭证", () => {
  let seq = 0;
  const fixture = () => {
    const n = ++seq, now = nowIso(), a = `asm_receipt${n}`, r = `rnd_receipt${n}`;
    const d = `dra_receipt${n}`, e = `eps_receipt${n}`, p = `pipe_receipt${n}`, trackId = `track_receipt${n}`;
    const edl = toJson({ version: 1, clips: [] }), edlHash = createHash("sha256").update(edl).digest("hex");
    const path = join(folder, `${r}.mp4`); writeFileSync(path, "fixture");
    run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)", d, "receipt", now, now);
    run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,?,?,?,?)", e, d, "E01", "receipt", 1, now, now);
    run("INSERT INTO assemblies(id,episode_id,title,edl_json,created_at,updated_at) VALUES(?,?,?,?,?,?)", a, e, "receipt", edl, now, now);
    run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,source_input_version,created_at) VALUES(?,?,'succeeded',?,?,?,?,?)",
      r, a, path, 5000, edlHash, assemblyRenderInputVersion(a), now);
    const cues = [{ id: "cue_a", kind: "dialogue", text: "测试", speaker: "甲乙", startMs: 0, endMs: 1500, shotId: "shot", shotCode: "SH001" }];
    run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,cues_json,style_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
      trackId, a, r, edlHash, toJson(cues), toJson({ fontSize: 31 }), now, now);
    run("UPDATE assembly_subtitle_tracks SET status='succeeded',output_path=?,source_input_version=? WHERE id=?",
      path, assemblySubtitleRenderInputVersion(a), trackId);
    const checkedAt = new Date(Date.now() + 1000).toISOString();
    const receiptState = { completionTarget: "subtitled-final", assemblyId: a, subtitleTrackId: trackId,
      deliveryQc: { checkedAt, masterReady: true, subtitleReady: true, subtitleStale: false } };
    return { a, e, p, trackId, receiptState };
  };

  const f = fixture();
  assert.equal(deliveryReceiptCurrent(f.a), false, "completed pipeline is required");
  run("INSERT INTO episode_pipelines(id,episode_id,status,stage,run_id,config_json,state_json,created_at,updated_at,finished_at) VALUES(?,?,'completed','completed','run_receipt','{}',?,?,?,?)",
    f.p, f.e, toJson(f.receiptState), nowIso(), nowIso(), nowIso());
  assert.equal(deliveryReceiptCurrent(f.a), true);
  const previous = process.env.KERNEL_DELIVERY_RECEIPT_REQUIRED;
  try {
    process.env.KERNEL_DELIVERY_RECEIPT_REQUIRED = "1";
    assert.equal(distributionDeliveryReady(f.a), true);
    run("UPDATE assembly_subtitle_tracks SET status='draft' WHERE id=?", f.trackId);
    assert.equal(deliveryReceiptCurrent(f.a), false, "a later subtitle invalidation makes the old receipt unusable");
    assert.equal(distributionDeliveryReady(f.a), false);
  } finally {
    if (previous === undefined) delete process.env.KERNEL_DELIVERY_RECEIPT_REQUIRED;
    else process.env.KERNEL_DELIVERY_RECEIPT_REQUIRED = previous;
  }
});
