import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256, codexTextQuiescenceProofMatches,
  codexTextTimeoutQuiescenceEligible, createCodexTextQuiescenceProbe, inspectCodexTextProcessInventory,
  readCodexTextProcessInventory, verifyCodexTextQuiescenceProof, type CodexTextQuiescenceProof } from "./codex-text-quiescence.ts";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Use the private test-runtime-isolation preload");
const temporary = realpathSync(tmpdir()), directory = mkdtempSync(join(temporary, "starforge-text-quiescence-"));
after(() => {
  assert.equal(dirname(directory), temporary); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-text-quiescence-")); rmSync(directory, { recursive: true, force: true });
});
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileHash = (value: string) => createHash("sha256").update(value).digest("hex");
const executable = join(directory, "codex.exe"), powershell = join(directory, "private-never-executed-pwsh.exe");
writeFileSync(executable, "private fixed managed binary"); writeFileSync(powershell, "private never executed fixture");
const binding = { jobId: "private-timeout-job", attempt: 1, executableKey: digest(executable) };
const timeout = () => ({ code: "CODEX_TIMEOUT", raw: { codexTextExecution: { version: 1, attemptCount: 1, attempts: [{
  attempt: 1, threadId: "private-thread-1", status: "aborted", terminalCode: null, executionCode: "UNKNOWN",
  reconnectCodes: ["UNKNOWN"], noOutput: true, streamSettled: true, assistantItems: 0, reasoningItems: 0,
  toolItems: 0, otherItems: 2, unknownEvents: 0, executableMode: "explicit", executableKey: binding.executableKey,
}] } } });
const inventory = (processes: unknown[] = []) => ({ version: 1, complete: true, processes });
const proof = (): CodexTextQuiescenceProof => ({ version: 1, ...binding, executableSha256: CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256,
  runtimeEnvironmentUnchanged: true, observedAt: new Date(10_000).toISOString(), inventoryDigest: digest([]) });

test("only the exact output-free, settled explicit timeout diagnostic is eligible for an OS check", () => {
  assert.equal(codexTextTimeoutQuiescenceEligible(timeout()), true);
  for (const [field, value] of [["assistantItems", 1], ["reasoningItems", 1], ["toolItems", 1], ["unknownEvents", 1],
    ["noOutput", false], ["streamSettled", false], ["status", "incomplete"], ["executableMode", "bundled"],
    ["terminalCode", "AUTHENTICATION"], ["executionCode", "HTTP_429"], ["threadId", 123], ["otherItems", -1]]) {
    const failure = timeout(); Object.assign(failure.raw.codexTextExecution.attempts[0]!, { [String(field)]: value });
    assert.equal(codexTextTimeoutQuiescenceEligible(failure), false, String(field));
  }
  const multiple = timeout(); multiple.raw.codexTextExecution.attemptCount = 2;
  assert.equal(codexTextTimeoutQuiescenceEligible(multiple), false);
  const wrongCode = timeout(); wrongCode.code = "CODEX_RUN_FAILED";
  assert.equal(codexTextTimeoutQuiescenceEligible(wrongCode), false);
});

test("proof binds job, attempt, explicit key and audited public binary without persisting environment identity", () => {
  const value = proof(); assert(codexTextQuiescenceProofMatches(value, binding));
  for (const change of [{ jobId: "other" }, { attempt: 2 }, { executableKey: "0".repeat(64) }])
    assert.equal(codexTextQuiescenceProofMatches(value, { ...binding, ...change }), false);
  assert.equal(codexTextQuiescenceProofMatches({ ...value, executableSha256: "0".repeat(64) }, binding), false);
  assert.equal(codexTextQuiescenceProofMatches({ ...value, runtimeEnvironmentUnchanged: false }, binding), false);
  assert(!JSON.stringify(value).includes("runtimeEnvironmentKey"));
  assert(verifyCodexTextQuiescenceProof(value, binding, { now: 15_000 }));
  assert(!verifyCodexTextQuiescenceProof(value, binding, { now: 15_001 }));
  assert(!verifyCodexTextQuiescenceProof(value, binding, { now: 9_999 }));
  assert(verifyCodexTextQuiescenceProof(value, binding, { now: 50_000, maxAgeMs: Infinity }));
});

test("all-system inventory rejects an orphan or unrelated job using the same physical executable", async () => {
  const physical = realpathSync(executable);
  const result = await inspectCodexTextProcessInventory(inventory([{ pid: 987654, name: "codex.exe", executablePath: executable }]), physical);
  assert.deepEqual(result, { ok: false, code: "NATIVE_EXECUTION_PRESENT" });
  assert.deepEqual(await inspectCodexTextProcessInventory(inventory([{ pid: 24, name: "CODEX.EXE", executablePath: powershell }]), physical,
    async () => physical), { ok: false, code: "NATIVE_EXECUTION_PRESENT" });
});

test("a different positively canonicalized executable is distinguished; raw paths never leave the proof", async () => {
  const result = await inspectCodexTextProcessInventory(inventory([{ pid: 99, name: "codex.exe", executablePath: powershell }]), executable);
  assert(result.ok); assert.match(result.inventoryDigest, /^[a-f0-9]{64}$/u);
  assert(!JSON.stringify(result).includes(directory));
});

test("missing, unreadable, malformed, partial and duplicate OS records all refuse absence", async () => {
  const row = { pid: 99, name: "codex.exe", executablePath: powershell };
  for (const value of [null, [], {}, { ...inventory(), complete: false }, inventory([null]), inventory([{ ...row, executablePath: null }]),
    inventory([{ ...row, executablePath: "relative.exe" }]), inventory([{ ...row, pid: 0 }]), inventory([row, row]), inventory([{ ...row, name: "unknown.exe" }])])
    assert.deepEqual(await inspectCodexTextProcessInventory(value, executable), { ok: false, code: "INVENTORY_UNKNOWN" });
  assert.deepEqual(await inspectCodexTextProcessInventory(inventory([row]), executable, async () => { throw new Error("private denied detail"); }),
    { ok: false, code: "INVENTORY_UNKNOWN" });
});

function fixture(overrides: Parameters<typeof createCodexTextQuiescenceProbe>[0] = {}) {
  writeFileSync(executable, "private fixed managed binary");
  const env: NodeJS.ProcessEnv = { KERNEL_CODEX_TEXT_EXECUTABLE: executable, KERNEL_POWERSHELL_PATH: powershell,
    PRIVATE_SECRET: "must-not-appear-in-proof", KERNEL_CODEX_PROXY_URL: "http://127.0.0.1:9999" };
  const run = createCodexTextQuiescenceProbe({ environment: () => env, platform: "win32",
    expectedExecutableSha256: fileHash("private fixed managed binary"), inventory: async () => inventory(), ...overrides });
  return { env, run };
}

test("bounded read-only probe proves private absence and returns no paths, proxy or environment hashes", async () => {
  const { run } = fixture(); const result = await run(binding); assert(result.ok);
  assert.equal(result.proof.runtimeEnvironmentUnchanged, true); assert.equal(result.proof.jobId, binding.jobId);
  const serialized = JSON.stringify(result);
  for (const secret of [directory, "PRIVATE_SECRET", "must-not-appear", "127.0.0.1", "runtimeEnvironmentKey"]) assert(!serialized.includes(secret));
});

test("production default never accepts a private substituted binary even at an identical configured path", async () => {
  const { env } = fixture();
  const run = createCodexTextQuiescenceProbe({ platform: "win32", environment: () => env, inventory: async () => assert.fail("No inventory on an unaudited binary") });
  assert.deepEqual(await run(binding), { ok: false, code: "RUNTIME_UNAVAILABLE" });
});

test("configured runtime path must match the original explicit executableKey; no bundled or PATH fallback", async () => {
  const { env, run } = fixture();
  assert.deepEqual(await run({ ...binding, executableKey: digest("sdk-bundled") }), { ok: false, code: "RUNTIME_UNAVAILABLE" });
  delete env.KERNEL_POWERSHELL_PATH;
  assert.deepEqual(await run(binding), { ok: false, code: "RUNTIME_UNAVAILABLE" });
  assert.deepEqual(await run({ ...binding, attempt: 0 }), { ok: false, code: "INELIGIBLE" });
});

test("an identically hashed binary under another executable basename cannot escape the fixed codex.exe inventory", async () => {
  const renamed = join(directory, "renamed-managed-text.exe"); writeFileSync(renamed, "private fixed managed binary");
  const { env, run } = fixture({ inventory: async () => assert.fail("Renamed binaries must refuse before OS enumeration") });
  env.KERNEL_CODEX_TEXT_EXECUTABLE = renamed;
  assert.deepEqual(await run({ ...binding, executableKey: digest(renamed) }), { ok: false, code: "RUNTIME_UNAVAILABLE" });
});

test("byte replacement during OS enumeration cannot grant a stale runtime proof", async () => {
  const { run } = fixture({ inventory: async () => { writeFileSync(executable, "different replacement runtime"); return inventory(); } });
  assert.deepEqual(await run(binding), { ok: false, code: "RUNTIME_CHANGED" });
});

test("proxy, executable or other inherited runtime environment drift refuses proof without exposing values", async () => {
  for (const field of ["KERNEL_CODEX_PROXY_URL", "KERNEL_CODEX_TEXT_EXECUTABLE", "CODEX_HOME", "PRIVATE_SECRET"]) {
    const value = fixture({ inventory: async () => { value.env[field] = "changed-private-value"; return inventory(); } });
    assert.deepEqual(await value.run(binding), { ok: false, code: "RUNTIME_CHANGED" }, field);
  }
});

test("OS inventory failure and stale capture refuse without pretending the account or native process is idle", async () => {
  const failed = fixture({ inventory: async () => { throw new Error("secret native stderr"); } });
  assert.deepEqual(await failed.run(binding), { ok: false, code: "INVENTORY_UNKNOWN" });
  let clock = 10_000;
  const stale = fixture({ now: () => clock, inventory: async () => { clock += 5_001; return inventory(); } });
  assert.deepEqual(await stale.run(binding), { ok: false, code: "PROOF_EXPIRED" });
});

test("real private native process appears in the actual all-system CIM reader and prevents its own absence proof",
  { skip: process.platform !== "win32", timeout: 20_000 }, async () => {
    const native = join(directory, "codex.exe"); copyFileSync(process.execPath, native);
    const child = spawn(native, ["--input-type=module", "-e", "process.stdout.write('PRIVATE_READY\\n');setInterval(()=>{},1000)"],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error("Private native process did not start")), 5_000);
        child.once("error", reject); child.stdout.once("data", bytes => {
          clearTimeout(deadline); assert.equal(String(bytes).trim(), "PRIVATE_READY"); resolve();
        });
      });
      const result = await readCodexTextProcessInventory(process.env.KERNEL_POWERSHELL_PATH || "pwsh.exe", process.env);
      const rows = (result as { complete: boolean; processes: Array<{ pid: number; name: string; executablePath: string }> }).processes;
      const own = rows.filter(row => row.pid === child.pid); assert.equal(own.length, 1);
      assert.equal(typeof own[0]!.executablePath, "string", "CIM must positively identify our private executable");
      assert.equal(own[0]!.name.toLowerCase(), "codex.exe");
      assert.equal(realpathSync(own[0]!.executablePath), realpathSync(native));
      // Inspect only our own real row: this test neither relies on production
      // being idle nor claims anything about another application's processes.
      assert.deepEqual(await inspectCodexTextProcessInventory(inventory(own), native), { ok: false, code: "NATIVE_EXECUTION_PRESENT" });
    } finally {
      if (child.exitCode === null) child.kill(); // Only this exact private child, never a tree or another PID.
      await exited;
    }
  });
