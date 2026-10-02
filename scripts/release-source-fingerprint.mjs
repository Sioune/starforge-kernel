import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

// Saved evidence and build products may change during verification. Runtime,
// frontend, test and tool inputs may not. Environment secrets are not captured.
export function isReleaseSourcePath(path) {
  if (/^(?:docs|diagnostics|logs|artifacts|dist|data|node_modules|\.git)(?:\/|$)/u.test(path)) return false;
  if (/(?:^|\/)\.env(?:\.|$)/u.test(path) && !/\.example$/u.test(path)) return false;
  return /^(?:src|web|scripts|tools|runtime|config)(?:\/|$)/u.test(path)
    || !path.includes("/");
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`Cannot identify release sources: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

export function releaseSourceFingerprint(root) {
  const revision = git(root, ["rev-parse", "HEAD"]).trim();
  const paths = [...new Set(git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0").filter(Boolean).filter(isReleaseSourcePath))].sort();
  const fingerprint = createHash("sha256");
  for (const path of paths) {
    const fullPath = join(root, path), stat = lstatSync(fullPath);
    const content = stat.isSymbolicLink() ? Buffer.from(readlinkSync(fullPath), "utf8") : readFileSync(fullPath);
    // Hash each path, type and content digest separately, avoiding ambiguous joins.
    fingerprint.update(JSON.stringify([path, stat.isSymbolicLink() ? "symlink" : "file",
      createHash("sha256").update(content).digest("hex")]));
    fingerprint.update("\n");
  }
  return { algorithm: "sha256", revision, digest: fingerprint.digest("hex"), files: paths.length };
}

export function assertReleaseSourceUnchanged(root, expected) {
  const actual = releaseSourceFingerprint(root);
  if (actual.revision !== expected.revision || actual.digest !== expected.digest || actual.files !== expected.files)
    throw new Error("Release source changed during verification. No successful manifest will be written; freeze the candidate and rerun verification.");
  return actual;
}
