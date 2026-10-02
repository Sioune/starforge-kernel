import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import type { TakeoverProcessIdentity, TakeoverReservation } from "./takeover-owner.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-parent-crash-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "1";
const { db, run } = await import("../db.ts");
const owner = await import("./takeover-owner.ts");
const api = await import("./adapters/jimeng-browser.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const fixture = fileURLToPath(new URL("./fixtures/takeover-parent-crash.mjs", import.meta.url));
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function waitDead(identity: TakeoverProcessIdentity) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const probe = await owner.probeTakeoverProcess(identity.pid);
    if (probe.state === "dead" || probe.state === "alive" && probe.identity.birth !== identity.birth) return;
    await delay(100);
  }
  assert.fail(`测试进程仍未退出：${identity.pid}`);
}

for (const phase of ["reserved", "spawned", "bound", "ready", "survivor"] as const) {
  test(`真实父进程在${phase}时退出，新内核仅按原提交任务恢复且B可推进`, { timeout: 45_000 }, async () => {
    owner.ensureTakeoverOwnerSchema(); run("DELETE FROM jimeng_takeover_attempts"); run("DELETE FROM jimeng_takeover_worker_health");
    const jobId = `job_crash_${phase}`;
    const pack = await api.jimengBrowserAdapter.submit!({
      profile: { id: "test-browser", label: "隔离任务包", capability: "video", adapter: "jimeng-browser", enabled: true,
        priority: 1, config: { model: "Seedance 2.5 (样片模式)" }, transfer: { dataClasses: ["prompt"], payloadShape: "multipart" }, features: {} },
      jobId, dataDir: directory, fetch: async () => { throw new Error("禁止外部请求"); }, signal: new AbortController().signal, log: () => {},
    }, { prompt: "隔离崩溃演练", referenceImages: [], options: { browserModel: "Seedance 2.5 (样片模式)", aspectRatio: "3:4", durationSeconds: 10 } });
    assert.ok(pack.ok); assert.ok(api.assignJimengWorkerSlot(jobId, "A"));
    api.updateJimengBrowserTask(jobId, { state: "awaiting_collection", automationCheckpoint: "submitted", submittedAt: "original-paid-submission" });
    const original = api.getJimengBrowserTask(jobId)!;
    let taskReads = 0, mutations = 0;
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.method !== "GET") { mutations++; res.statusCode = 405; res.end("{}"); return; }
      if (req.url === "/json/version") res.end(JSON.stringify({ Browser: "ISOLATED CDP FIXTURE" }));
      else if (req.url === `/api/browser-automation/jimeng/tasks/${jobId}`) {
        taskReads++; res.end(JSON.stringify({ task: api.getJimengBrowserTask(jobId) }));
      } else { res.statusCode = 404; res.end("{}"); }
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert.ok(address && typeof address === "object");
    const A = { slot: "A" as const, cdpPort: address.port, profileDir: "crash-fixture-a" };
    const B = { slot: "B" as const, cdpPort: address.port === 65535 ? 65534 : address.port + 1, profileDir: "crash-fixture-b" };
    const parent = spawn(process.execPath, [fixture, phase, jobId, `http://127.0.0.1:${address.port}`, String(address.port)], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...process.env, STARFORGE_TAKEOVER_TEST: "isolated" },
    });
    let errors = ""; parent.stderr?.on("data", data => { errors += String(data); });
    const parentExit = once(parent, "exit");
    let report: { reservation: TakeoverReservation; identities: TakeoverProcessIdentity[] } | undefined;
    let controllerSurvived = false;
    parent.on("message", message => { report = message as typeof report; });
    try {
      assert.equal((await parentExit)[0], 77, errors); assert.ok(report, errors);
      assert.equal((await owner.probeTakeoverProcess(parent.pid!)).state, "dead");
      assert.equal(owner.listJimengTakeoverOwners()[0]?.parent.pid, parent.pid);
      if (phase === "ready" || phase === "survivor") {
        const wrapperProbe = await owner.probeTakeoverProcess(report.identities[0]!.pid);
        assert.notEqual(wrapperProbe.state, "unknown");
        controllerSurvived = wrapperProbe.state === "alive";
        if (phase === "survivor") assert.equal(controllerSurvived, true, "本用例必须验证父进程死亡后仍活着的原执行者");
        if (controllerSurvived) {
          assert.equal(await owner.recoverJimengTakeoverOwners(), 0);
          const denied = await owner.reserveJimengTakeover(original, A);
          assert.equal(denied.ok, false); if (!denied.ok) assert.equal(denied.reason, "owner_alive");
        } else {
          // Windows may close the inherited stdout pipeline on parent exit.
          // This is safe only if the wrapper Job Object also removes every
          // controller descendant. Never infer death from the parent alone.
          for (const identity of report.identities) await waitDead(identity);
        }
        console.log(JSON.stringify({ phase, controllerSurvived, checkedDescendants: report.identities.length - 1 }));
      } else {
        for (const identity of report.identities) await waitDead(identity);
        assert.equal(taskReads, 0, "READY之前退出不得触碰网页任务API");
      }
      const other = await owner.reserveJimengTakeover({ ...original, id: `${jobId}_b`, workerSlot: "B" }, B);
      assert.ok(other.ok); assert.equal(other.reservation.action, "collect");
      owner.finishJimengTakeover(other.reservation, { exitCode: 0 });
      if (controllerSurvived) {
        const wrapper = report.identities[0]!;
        const probe = await owner.probeTakeoverProcess(wrapper.pid);
        assert.ok(probe.state === "alive" && probe.identity.birth === wrapper.birth);
        process.kill(wrapper.pid);
        for (const identity of report.identities) await waitDead(identity);
      }
      assert.equal(await owner.recoverJimengTakeoverOwners(), 1);
      const cooling = await owner.reserveJimengTakeover(original, A);
      assert.equal(cooling.ok, false); if (!cooling.ok) assert.equal(cooling.reason, "cooldown");
      const resumed = await owner.reserveJimengTakeover(original, A, { now: () => Date.now() + 31 * 60_000 });
      assert.ok(resumed.ok); assert.equal(resumed.reservation.action, "collect"); assert.equal(resumed.reservation.attempt, 2);
      assert.equal(owner.finishJimengTakeover(report.reservation, { exitCode: 0 }), false);
      assert.equal(owner.listJimengTakeoverOwners()[0]?.attemptId, resumed.reservation.attemptId);
      owner.finishJimengTakeover(resumed.reservation, { exitCode: 0 });
      assert.deepEqual(api.getJimengBrowserTask(jobId), original);
      assert.equal(mutations, 0);
      api.cancelJimengBrowserTask(jobId);
      const cancelled = await owner.reserveJimengTakeover(api.getJimengBrowserTask(jobId)!, A);
      assert.equal(cancelled.ok, false); if (!cancelled.ok) assert.equal(cancelled.reason, "ineligible");
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill(); await parentExit;
      for (const identity of report?.identities ?? []) {
        const probe = await owner.probeTakeoverProcess(identity.pid);
        if (probe.state === "alive" && probe.identity.birth === identity.birth) process.kill(identity.pid);
      }
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
