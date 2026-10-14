import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "./api.ts";
import { LatestRead } from "./latest-read.ts";

test("发行中心整组读取离页全部取消；即便传输忽略取消，旧响应也不能回写", async () => {
  const original = globalThis.fetch;
  const pending: Array<{ signal: AbortSignal; finish: (value: Response) => void }> = [];
  globalThis.fetch = (_url, init) => new Promise(resolve => pending.push({ signal: init!.signal!, finish: resolve }));
  const owner = new LatestRead(); let accepted = 0, errors = 0;
  try {
    const loading = owner.run(() => Promise.all([api.distributionChannels("old"), api.distributionCandidates("old", "kuaishou"),
      api.distributionTasks("old", "kuaishou")]), () => accepted++, () => errors++);
    assert.equal(pending.length, 3);
    owner.close(); assert.ok(pending.every(request => request.signal.aborted));
    pending.forEach(request => request.finish(Response.json({ channels: [], candidates: [], tasks: [] })));
    await loading;
    assert.equal(accepted, 0); assert.equal(errors, 0);
  } finally { owner.close(); globalThis.fetch = original; }
});

test("切换剧集/平台后旧请求的成功和失败都不会覆盖新页面，手动刷新也取最新", async () => {
  const old = new LatestRead(), current = new LatestRead();
  let finishOld!: (value: string) => void, failOld!: (error: Error) => void;
  let value = "", error = "";
  const accept = (next: string) => { value = next; };
  const reject = (reason: unknown) => { error = String(reason); };
  const pending = old.run(() => new Promise<string>(resolve => { finishOld = resolve; }), accept, reject);
  old.close();
  await current.run(() => Promise.resolve("新剧集"), accept, reject);
  finishOld("旧剧集"); await pending; assert.equal(value, "新剧集");
  const stale = current.run(() => new Promise<string>((_, reject) => { failOld = reject; }), accept, reject);
  await current.run(() => Promise.resolve("手动刷新最新版"), accept, reject);
  failOld(new Error("旧平台失败")); await stale;
  assert.equal(value, "手动刷新最新版"); assert.equal(error, "");
  current.close();
});

test("轮询停止会取消所属总装读取；React StrictMode 重新挂载可以正常读取", async () => {
  const owner = new LatestRead(), controller = new AbortController(); let finish!: (value: number) => void;
  let accepted = 0;
  const pending = owner.run(() => new Promise<number>(resolve => { finish = resolve; }), () => accepted++, () => assert.fail(), controller.signal);
  controller.abort(); finish(1); await pending; assert.equal(accepted, 0);
  owner.close(); owner.open();
  await owner.run(() => Promise.resolve(1), () => accepted++, () => assert.fail());
  assert.equal(accepted, 1); owner.close();
});

test("整组读取一个分支失败后中止其余未完成GET，不遗留无所属请求", async () => {
  const original = globalThis.fetch;
  const signals: AbortSignal[] = [];
  globalThis.fetch = (url, init) => {
    signals.push(init!.signal!);
    if (String(url).includes("candidates")) return Promise.resolve(Response.json({ error: { message: "temporary" } }, { status: 503 }));
    return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
  };
  const owner = new LatestRead(); let failed = 0;
  try {
    await owner.run(() => Promise.all([api.assemblyCandidates("group-fail"), api.assemblies("group-fail")]),
      () => assert.fail(), () => failed++);
    assert.equal(failed, 1); assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, true, "未完成且无其他订阅者的分支必须中止");
  } finally { owner.close(); globalThis.fetch = original; }
});
