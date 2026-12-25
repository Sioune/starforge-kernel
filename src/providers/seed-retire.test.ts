import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const folder = mkdtempSync(join(tmpdir(), "provider-retire-"));
process.env.KERNEL_DATA_DIR = folder;
process.env.KERNEL_JIMENG_BROWSER_RETIRED = "1";
const { seedProfilesIfEmpty } = await import("./seed.ts");
const { listProfiles } = await import("./registry.ts");
const { db } = await import("../db.ts");

after(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

test("退休开关只停用旧即梦浏览器组合，保留 CLI 通道和审计记录", () => {
  seedProfilesIfEmpty();
  const profiles = listProfiles();
  assert.equal(profiles.find(profile => profile.id === "video-jimeng-browser")?.enabled, false);
  assert.equal(profiles.find(profile => profile.id === "video-jimeng-cli")?.enabled, true);
  assert.ok(profiles.some(profile => profile.adapter === "jimeng-browser"));
});
