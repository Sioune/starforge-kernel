import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { releaseSourceFingerprint, assertReleaseSourceUnchanged, isReleaseSourcePath } from "./release-source-fingerprint.mjs";

const directory = mkdtempSync(join(tmpdir(), "starforge-release-source-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}
function fixture(name) {
  const root = join(directory, name); mkdirSync(root);
  mkdirSync(join(root, "src")); writeFileSync(join(root, "src", "server.ts"), "original runtime");
  writeFileSync(join(root, ".gitignore"), "dist/\ndata/\nnode_modules/\n.env*\n");
  writeFileSync(join(root, "package.json"), '{"name":"fixture","type":"module"}');
  git(root, ["init", "-q"]); git(root, ["add", "."]);
  git(root, ["-c", "user.name=Release Fixture", "-c", "user.email=fixture@invalid.local", "commit", "-qm", "Fixture"]);
  return root;
}

test("Dirty source fingerprint identifies content, not mtime or git status alone", () => {
  const root = fixture("content"), before = releaseSourceFingerprint(root);
  writeFileSync(join(root, "src", "server.ts"), "original runtime");
  assert.deepEqual(assertReleaseSourceUnchanged(root, before), before);
  writeFileSync(join(root, "src", "server.ts"), "changed runtime");
  assert.throws(() => assertReleaseSourceUnchanged(root, before), /source changed/u);
});
test("New untracked code, renamed input and deleted tracked code cannot keep an old pass", () => {
  const root = fixture("file-set"), before = releaseSourceFingerprint(root);
  const added = join(root, "src", "new.ts"); writeFileSync(added, "new runtime");
  assert.throws(() => assertReleaseSourceUnchanged(root, before), /source changed/u);
  rmSync(added); assert.deepEqual(assertReleaseSourceUnchanged(root, before), before);
  rmSync(join(root, "src", "server.ts"));
  assert.throws(() => assertReleaseSourceUnchanged(root, before));
});
test("Evidence, generated bundles and environment secrets are not release code inputs", () => {
  const root = fixture("non-source"), before = releaseSourceFingerprint(root);
  for (const folder of ["docs", "diagnostics", "dist", "data"]) {
    mkdirSync(join(root, folder)); writeFileSync(join(root, folder, "record.txt"), "verification output");
  }
  writeFileSync(join(root, ".env.production"), "fixture-secret");
  assert.deepEqual(assertReleaseSourceUnchanged(root, before), before);
  assert.equal(isReleaseSourcePath("src/server.ts"), true);
  assert.equal(isReleaseSourcePath("tools/takeover/start.ps1"), true);
  assert.equal(isReleaseSourcePath("web/src/App.tsx"), true);
  assert.equal(isReleaseSourcePath(".env.production"), false);
  assert.equal(isReleaseSourcePath(".env.example"), true);
});
test("Package configuration and commit revision remain bound to the tested candidate", () => {
  const root = fixture("revision"), before = releaseSourceFingerprint(root);
  writeFileSync(join(root, "package.json"), '{"name":"fixture","type":"commonjs"}');
  assert.throws(() => assertReleaseSourceUnchanged(root, before), /source changed/u);
  writeFileSync(join(root, "package.json"), '{"name":"fixture","type":"module"}');
  assert.deepEqual(assertReleaseSourceUnchanged(root, before), before);
  git(root, ["-c", "user.name=Release Fixture", "-c", "user.email=fixture@invalid.local", "commit", "--allow-empty", "-qm", "New revision"]);
  assert.throws(() => assertReleaseSourceUnchanged(root, before), /source changed/u);
});
