import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-process-owner-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, get } = await import("../db.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { tryAcquireProviderLease, releaseProviderLease, listProviderLeases, recoverDeadProviderLeases,
  refreshProviderOwnerIdentities, isProviderOwnerAlive } = await import("./provider-account-lease.ts");
const profile = upsertProfile({ id: "os-owner-test", label: "系统owner测试", capability: "text", adapter: "codex-agent",
  config: { accountConcurrency: 1 } });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("无关活进程复用 PID：首次未知保守保留，OS birth 就绪后回收旧租约，不按过期抢活执行", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { windowsHide: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const lease = tryAcquireProviderLease(profile, { ownerId: "old-owner", taskId: "old-paid-call" }); assert.ok(lease);
  try {
    run("INSERT INTO provider_process_owners(process_id,process_token,registered_at,os_birth) VALUES (?,?,?,?)",
      child.pid!, "dead-process-token", Date.now() - 60_000, "old-unrelated-process-birth");
    run("UPDATE provider_account_leases SET process_id=?,process_token=?,expires_at=0 WHERE id=?",
      child.pid!, "dead-process-token", lease.id);
    assert.equal(isProviderOwnerAlive(child.pid!, "dead-process-token"), true, "未知 OS identity 不允许抢占可能存活的执行");
    assert.equal(recoverDeadProviderLeases(), 0);
    await refreshProviderOwnerIdentities();
    assert.equal(isProviderOwnerAlive(child.pid!, "dead-process-token"), false, "系统 birth 与登记不符，kill(pid,0) 为真也不是原执行者");
    run("UPDATE provider_process_owners SET os_birth=NULL WHERE process_id=?", child.pid!);
    assert.equal(isProviderOwnerAlive(child.pid!, "dead-process-token"), false, "旧版没有精确birth也能用晚于注册的OS启动时间证明PID复用");
    assert.equal(recoverDeadProviderLeases(), 1);
    assert.equal(listProviderLeases().length, 0);
    assert.doesNotThrow(() => process.kill(child.pid!, 0), "识别旧owner不能杀掉复用PID的无关程序");
    const next = tryAcquireProviderLease(profile, { ownerId: "new-owner", taskId: "new-call" }); assert.ok(next); releaseProviderLease(next);
  } finally {
    run("DELETE FROM provider_account_leases WHERE id=?", lease.id);
    run("DELETE FROM provider_process_owners WHERE process_id=?", child.pid!);
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
});

test("当前运行实例持久化真实 OS birth，过期租约仍然属于活 adapter", async () => {
  await refreshProviderOwnerIdentities();
  const registered = get<{ os_birth: string | null }>("SELECT os_birth FROM provider_process_owners WHERE process_id=?", process.pid);
  assert.ok(registered?.os_birth);
  const lease = tryAcquireProviderLease(profile, { ownerId: "live-owner", taskId: "live-call" }); assert.ok(lease);
  run("UPDATE provider_account_leases SET expires_at=0 WHERE id=?", lease.id);
  assert.equal(recoverDeadProviderLeases(), 0);
  assert.equal(listProviderLeases().length, 1);
  releaseProviderLease(lease);
});
