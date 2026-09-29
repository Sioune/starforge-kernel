// Explicit test preload: no test, API import, or child fixture may use the live
// dev/prod machine-wide media ledger. Each test file gets its own shared fixture.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const root = mkdtempSync(join(tmpdir(), "starforge-test-machine-budget-"));
process.env.KERNEL_MEDIA_RESOURCE_DB = join(root, "resources.sqlite");
await import("../src/runtime/machine-media-resources.ts");
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
