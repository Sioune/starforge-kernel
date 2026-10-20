import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { powershellExecutable } from "../system-tools.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-wrapper-test-"));
process.env.KERNEL_DATA_DIR = directory;
const { probeTakeoverProcess } = await import("./takeover-owner.ts");
const { db } = await import("../db.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const wrapper = fileURLToPath(new URL("../../scripts/jimeng-takeover-owned.ps1", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/takeover/start-takeover.ps1", import.meta.url));

async function harness(response: (read: number) => unknown, job = "job_fixture", deterministic = false,
  controllerMode: "Codex" | "DeepSeekCompatible" = "DeepSeekCompatible") {
  let reads = 0, cdp = 0;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/json/version") { cdp++; res.end(JSON.stringify({ Browser: "ISOLATED TEST, NO CHROME" })); }
    else if (req.url === `/api/browser-automation/jimeng/tasks/${job}`) res.end(JSON.stringify(response(++reads)));
    else { res.statusCode = 404; res.end("{}"); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address === "object");
  const child = spawn(powershellExecutable("KERNEL_JIMENG_POWERSHELL"), ["-NoProfile", "-NonInteractive", "-File", wrapper,
    "-AttemptId", "jta_fixture-1", "-TakeoverScript", fixture, "-JobId", job,
    ...(deterministic ? ["-DeterministicScript", fileURLToPath(new URL("./fixtures/takeover/chrome-takeover.mjs", import.meta.url))] : []),
    "-ControllerMode", controllerMode, "-KernelApi", `http://127.0.0.1:${address.port}`,
    "-CdpPort", String(address.port), "-WorkerSlot", "A", "-ProfileDir", "isolated-test-profile"],
  { windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, KERNEL_JIMENG_CODEX_PATH: join(directory, "missing-codex.exe"),
      STARFORGE_TAKEOVER_TEST: "isolated", STARFORGE_TEST_NODE: process.execPath, STARFORGE_TEST_DETERMINISTIC: deterministic ? '1' : '0' } });
  let output = "", errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  child.stdin.on("error", () => {});
  const exited = once(child, "exit");
  return { child, exited, ready: () => child.stdin.end("STARFORGE_JIMENG_READY:jta_fixture-1\n"),
    state: () => ({ reads, cdp, output, errors }),
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited; server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    } };
}
const active = (job = "job_fixture") => ({ task: { id: job, workerSlot: "A", state: "awaiting_browser", automation: { checkpoint: "task_created" } } });
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test("确定性 Codex 检查点无需模型确认：原准备、提交及回收均不依赖 Codex CLI", { timeout: 30_000 }, async () => {
  for (const action of ["prepare", "submit", "collect"] as const) {
    const h = await harness(() => ({ task: { ...active().task,
      ...(action === "submit" ? { state: "awaiting_confirmation" }
        : action === "collect" ? { submissionAttempt: { nonce: "existing-intent" } } : {}) } }),
      "job_fixture", true, "Codex");
    try {
      h.ready(); assert.equal((await h.exited)[0], 0, h.state().errors);
      assert.match(h.state().output, new RegExp(`"fixture":"${action}"`));
      assert.equal(h.state().reads, 3);
    } finally { await h.close(); }
  }
});

test("生产同款确定性入口：新任务prepare/submit，已有提交意图只能watch，不调用可写智能体", { timeout: 30000 }, async () => {
  for (const action of ['prepare', 'submit', 'collect'] as const) {
    const h = await harness(() => ({ task: { ...active().task,
      ...(action === 'submit' ? { state: 'awaiting_confirmation' } : action === 'collect' ? { submissionAttempt: { nonce: 'intent-before-click' } } : {}) } }), 'job_fixture', true);
    try { h.ready(); assert.equal((await h.exited)[0], 0, h.state().errors); assert.match(h.state().output, new RegExp(`"fixture":"${action}"`)); assert.equal(h.state().reads, 3); }
    finally { await h.close(); }
  }
});

test("真实wrapper未获READY就遇父管道关闭，不读API不启动控制器", { timeout: 20_000 }, async () => {
  const h = await harness(() => active());
  try { h.child.stdin.end(); assert.equal((await h.exited)[0], 71); assert.equal(h.state().reads, 0); assert.equal(h.state().cdp, 0); }
  finally { await h.close(); }
});

test("真实wrapper拒绝不存在/畸形任务以及错工作位，已取消不启动", { timeout: 30_000 }, async () => {
  for (const response of [{}, { task: { ...active().task, state: "unexpected" } }, { task: { ...active().task, id: "job_other" } },
    { task: { ...active().task, workerSlot: "" } }, { task: { ...active().task, workerSlot: "B" } },
    { task: { ...active().task, state: "awaiting_confirmation", confirmationDecision: "manual_required" } },
    { task: { ...active().task, state: "cancelled" } }]) {
    const h = await harness(() => response);
    try {
      h.ready(); await h.exited;
      assert.equal(h.state().cdp, 0, JSON.stringify(h.state()));
      assert.doesNotMatch(h.state().output, /"fixture"/);
    } finally { await h.close(); }
  }
});

test("真实wrapper已有提交证据只watch；最终读取取消则不watch", { timeout: 30_000 }, async () => {
  for (const cancelled of [false, true]) {
    const h = await harness(read => ({ task: { ...active().task, state: cancelled && read > 2 ? "cancelled" : "filling",
      submittedAt: "2026-10-02T00:00:00Z" } }));
    try {
      h.ready(); assert.equal((await h.exited)[0], 0, h.state().errors);
      assert.equal(h.state().reads, 3);
      assert.doesNotMatch(h.state().output, /"fixture":"prepare"/);
      if (cancelled) assert.doesNotMatch(h.state().output, /"fixture":"collect"/);
      else assert.match(h.state().output, /"fixture":"collect"/);
    } finally { await h.close(); }
  }
});

test("真实wrapper死亡回收控制器及孙进程，不影响外部独立进程", { timeout: 30_000 }, async () => {
  const outside = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "ignore" });
  const outsideExit = once(outside, "exit");
  const h = await harness(() => active("job_tree"), "job_tree");
  const identities: { pid: number; birth: string }[] = [];
  try {
    h.ready();
    let tree: { pid: number; childPid: number } | undefined;
    for (let attempt = 0; attempt < 100 && !tree; attempt++) {
      const line = h.state().output.split(/\r?\n/u).find(line => line.includes('"fixture":"tree"'));
      if (line) tree = JSON.parse(line);
      else { assert.equal(h.child.exitCode, null, h.state().errors); await delay(50); }
    }
    assert.ok(tree, JSON.stringify(h.state()));
    for (const pid of [tree.pid, tree.childPid]) {
      const probe = await probeTakeoverProcess(pid); assert.equal(probe.state, "alive");
      if (probe.state === "alive") identities.push(probe.identity);
    }
    h.child.kill(); await h.exited;
    for (const identity of identities) {
      let probe = await probeTakeoverProcess(identity.pid);
      for (let attempt = 0; attempt < 5 && probe.state !== "dead"; attempt++) { await delay(100); probe = await probeTakeoverProcess(identity.pid); }
      assert.equal(probe.state, "dead", `controller descendant ${identity.pid} survived`);
    }
    assert.ok(outside.pid); assert.equal((await probeTakeoverProcess(outside.pid)).state, "alive");
    assert.equal(h.state().reads, 2); assert.equal(h.state().cdp, 1);
  } finally {
    await h.close();
    for (const identity of identities) {
      const probe = await probeTakeoverProcess(identity.pid);
      if (probe.state === "alive" && probe.identity.birth === identity.birth) process.kill(identity.pid);
    }
    outside.kill(); await outsideExit;
  }
});

test("启动期间取消或返回错任务不启动控制器；新增提交证据自动转原片回收", { timeout: 30_000 }, async () => {
  for (const change of ["cancelled", "wrong-id", "submitted", "missing"] as const) {
    const h = await harness(read => read === 1 ? active() : change === "missing" ? {} : ({ task: { ...active().task,
      ...(change === "cancelled" ? { state: "cancelled" } : change === "wrong-id" ? { id: "job_other" } : { submittedAt: "already" }) } }));
    try {
      h.ready(); const [code] = await h.exited;
      assert.doesNotMatch(h.state().output, /"fixture":"prepare"/);
      if (change === "submitted") { assert.equal(code, 0, h.state().errors); assert.match(h.state().output, /"fixture":"collect"/); }
      else assert.doesNotMatch(h.state().output, /"fixture":"collect"/);
      if (change === "wrong-id" || change === "missing") assert.notEqual(code, 0);
    } finally { await h.close(); }
  }
});

test("已提交任务在最终回收前丢失证据、返回空值或换工作位，一律不执行watch", { timeout: 30_000 }, async () => {
  for (const change of ["missing", "unsubmitted", "wrong-slot"] as const) {
    const submitted = { task: { ...active().task, submittedAt: "already" } };
    const h = await harness(read => read < 3 ? submitted : change === "missing" ? {} : change === "unsubmitted" ? active() :
      { task: { ...submitted.task, workerSlot: "B" } });
    try { h.ready(); assert.notEqual((await h.exited)[0], 0); assert.doesNotMatch(h.state().output, /"fixture"/); }
    finally { await h.close(); }
  }
});

test("启动期间原提交证据消失不退回prepare；有效未提交任务仍可正常启动", { timeout: 20_000 }, async () => {
  for (const lost of [true, false]) {
    const h = await harness(read => lost && read === 1 ? { task: { ...active().task, submittedAt: "already" } } : active());
    try {
      h.ready(); const [code] = await h.exited;
      if (lost) { assert.notEqual(code, 0); assert.doesNotMatch(h.state().output, /"fixture"/); }
      else { assert.equal(code, 0, h.state().errors); assert.match(h.state().output, /"fixture":"prepare"/); }
    } finally { await h.close(); }
  }
});
