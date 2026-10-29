import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Agent, fetch as undiciFetch } from "undici";
import {
  closePipelineHttpAgents,
  pipelineHttp,
  pipelineHttpDispatcherOptions,
  pipelineHttpTimedOut,
} from "./pipeline-http.ts";

after(() => closePipelineHttpAgents());

function listen(delayMs: number) {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, method: request.method, body: Buffer.concat(chunks).toString("utf8") }));
      }, delayMs);
    });
  });
  return new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server did not bind");
      resolve({
        url: `http://127.0.0.1:${address.port}/mount-assets/preview`,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

function walkSources(dir: string, files: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkSources(path, files);
    else if (/\.(?:ts|tsx|js|mjs|cjs)$/u.test(name)) files.push(path);
  }
  return files;
}

test("src 不再引用不可加载的内置 undici 说明符", () => {
  const specifier = ["node", "undici"].join(":");
  const hits = walkSources(join(import.meta.dirname, "..")).filter(path => readFileSync(path, "utf8").includes(specifier));
  assert.deepEqual(hits, []);
});

test("内置说明符无法加载，npm 包可以，Agent 超时覆盖默认 300 秒", async () => {
  const specifier = ["node", "undici"].join(":");
  await assert.rejects(() => import(specifier), (error: NodeJS.ErrnoException) => error.code === "ERR_UNKNOWN_BUILTIN_MODULE");
  const timeoutMs = 15 * 60 * 1000;
  assert.deepEqual(pipelineHttpDispatcherOptions(timeoutMs), { headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  assert.ok(timeoutMs > 300_000);
  const headers = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Headers Timeout Error"), { name: "HeadersTimeoutError", code: "UND_ERR_HEADERS_TIMEOUT" }),
  });
  const connect = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Connect Timeout Error"), { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }),
  });
  assert.equal(pipelineHttpTimedOut(headers), true);
  assert.equal(pipelineHttpTimedOut(connect), false);
  assert.equal(pipelineHttpTimedOut(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })), true);
});

test("替换后的 fetch 仍由流水线使用", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ ok: true, stub: true });
  };
  try {
    const response = await pipelineHttp("http://pipeline.invalid/api/episodes/1/mount-assets/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      timeoutMs: 5_000,
    });
    assert.equal(calls, 1);
    assert.deepEqual(await response.json(), { ok: true, stub: true });
  } finally {
    globalThis.fetch = original;
  }
});

test("包内 fetch 在 Agent 超时内读完 JSON，超时错误仍可识别", async () => {
  const server = await listen(50);
  try {
    const response = await pipelineHttp(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ plan: true }),
      timeoutMs: 5_000,
    });
    assert.deepEqual(await response.json(), { ok: true, method: "POST", body: JSON.stringify({ plan: true }) });
  } finally {
    await server.close();
  }

  const slow = await listen(2_000);
  const agent = new Agent(pipelineHttpDispatcherOptions(400));
  try {
    const started = Date.now();
    await assert.rejects(
      () => undiciFetch(slow.url, { dispatcher: agent }),
      (error: unknown) => pipelineHttpTimedOut(error) && Date.now() - started < 1_800,
    );
    await assert.rejects(
      () => pipelineHttp(slow.url, { method: "GET", timeoutMs: 400 }),
      (error: unknown) => pipelineHttpTimedOut(error),
    );
  } finally {
    await agent.close();
    await slow.close();
  }
});
