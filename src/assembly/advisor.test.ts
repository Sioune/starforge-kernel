import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-director-advice-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db } = await import("../db.ts");
const { directorReorderTargetIndex } = await import("./advisor.ts");
after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("导演重排目标采用最终位置，beforeClipId 不因删除原片段而错位", () => {
  const ids = ["A", "B", "C"];
  assert.equal(directorReorderTargetIndex(ids, 0, { beforeClipId: "C" }), 1);
  assert.equal(directorReorderTargetIndex(ids, 2, { beforeClipId: "A" }), 0);
  assert.equal(directorReorderTargetIndex(ids, 0, { targetIndex: 1 }), 1);
  assert.equal(directorReorderTargetIndex(ids, 0, { beforeClipId: "missing" }), -1);
  assert.equal(directorReorderTargetIndex(ids, 0, {}), -1);
});
