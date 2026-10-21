import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, test } from "node:test";
import { Codex, type ThreadEvent } from "@openai/codex-sdk";
import type { AdapterContext, WorkerRequest } from "./types.ts";
import { codexTextExecutionIdentity, type CodexTextAttempt } from "./codex-text-execution.ts";
import { codexRunError } from "./codex-output-schema.ts";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Use the private test-runtime-isolation preload");
const temporary = realpathSync(tmpdir()), directory = mkdtempSync(join(temporary, "starforge-codex-text-execution-"));
const environment = Object.fromEntries(["KERNEL_DATA_DIR", "CODEX_HOME", "KERNEL_CODEX_TEXT_EXECUTABLE", "KERNEL_CODEX_PROXY_URL"]
  .map(key => [key, process.env[key]]));
process.env.KERNEL_DATA_DIR = directory; process.env.CODEX_HOME = join(directory, "private-no-auth");
delete process.env.KERNEL_CODEX_TEXT_EXECUTABLE; delete process.env.KERNEL_CODEX_PROXY_URL;
const fixtureExecutable = join(directory, "private-never-executed.exe");
writeFileSync(fixtureExecutable, "private fake SDK executable, never spawned");
const { codexAgentAdapter } = await import("./adapters/codex-agent.ts");
const { db } = await import("../db.ts");
const originalStart = Codex.prototype.startThread, originalResume = Codex.prototype.resumeThread, originalFetch = globalThis.fetch;
afterEach(() => { Codex.prototype.startThread = originalStart; Codex.prototype.resumeThread = originalResume; globalThis.fetch = originalFetch; });
after(() => {
  db.close();
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert.equal(dirname(directory), temporary); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-codex-text-execution-")); rmSync(directory, { recursive: true, force: true });
});
const RATE = "exceeded retry limit, last status: 429 Too Many Requests";
let serial = 0;
const usage = { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 };
function context(): AdapterContext {
  return { jobId: `private-text-job-${++serial}`, jobAttempt: 1, profile: { id: "private-text", label: "private", capability: "text", adapter: "codex-agent",
    enabled: true, priority: 1, config: { model: "gpt-5.6-sol", reasoningEffort: "high", codexExecutable: fixtureExecutable },
    transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" }, features: {} },
    dataDir: directory, fetch: async () => assert.fail("No provider network in text execution regression"),
    signal: new AbortController().signal, log() {} };
}
const request = (): WorkerRequest => ({ prompt: "private unchanged task", options: {} });
function execute(ctx: AdapterContext, input: WorkerRequest) {
  if (ctx.jobId) db.prepare(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,attempt,created_at)
    VALUES (?,'text',?,?,'episode','private-unresolved-target',?,'running',?,?)`).run(
    ctx.jobId, ctx.profile.id, JSON.stringify(ctx.profile), JSON.stringify(input), ctx.jobAttempt ?? 1, new Date().toISOString());
  return codexAgentAdapter.run!(ctx, input);
}
type Step = (attempt: number) => AsyncGenerator<ThreadEvent>;
function sdk(step: Step) {
  let calls = 0; const models: unknown[] = [], inputs: unknown[] = [], signals: AbortSignal[] = [], configurations: unknown[] = [];
  globalThis.fetch = async () => assert.fail("Never contact a model in text execution regression");
  Codex.prototype.resumeThread = () => assert.fail("Never append the same task to an old thread");
  Codex.prototype.startThread = function(options) {
    configurations.push((this as unknown as { options: { config?: unknown } }).options.config);
    const attempt = ++calls; models.push(options?.model);
    return { runStreamed: async (input: unknown, options: { signal: AbortSignal }) => {
      inputs.push(input); signals.push(options.signal); return { events: step(attempt) };
    } } as ReturnType<typeof originalStart>;
  };
  return { calls: () => calls, models, inputs, signals, configurations };
}
async function* start(n: number): AsyncGenerator<ThreadEvent> {
  yield { type: "thread.started", thread_id: `private-thread-${n}` }; yield { type: "turn.started" };
}
async function* limited(n: number): AsyncGenerator<ThreadEvent> {
  yield* start(n); yield { type: "error", message: `Reconnecting... 1/5 (${RATE})` };
  yield { type: "turn.failed", error: { message: RATE } }; throw new Error("Codex Exec exited with code 1: ");
}
async function* success(n: number): AsyncGenerator<ThreadEvent> {
  yield* start(n); yield { type: "item.completed", item: { id: "answer", type: "agent_message", text: "private result" } };
  yield { type: "turn.completed", usage };
}
function history(result: Awaited<ReturnType<NonNullable<typeof codexAgentAdapter.run>>>) {
  const raw = result.ok ? result.meta : result.error.raw;
  const value = (raw as { codexTextExecution: { version: number; attemptCount: number; attempts: CodexTextAttempt[] } }).codexTextExecution;
  assert.equal(value.version, 1); assert.equal(value.attemptCount, value.attempts.length); return value.attempts;
}

test("ordinary job reconnects only a settled, output-free 429 on a fresh thread with the same input/model/deadline", async () => {
  const ctx = context(), input = request(); input.referenceImages = [{ role: "evidence", path: join(directory, "private.png") }];
  writeFileSync(input.referenceImages[0]!.path!, "private fixed reference pixels, never sent to a model");
  const mock = sdk(n => n === 1 ? limited(n) : success(n));
  const result = await execute(ctx, input); assert(result.ok); assert.equal(result.output.text, "private result");
  assert.equal(mock.calls(), 2); assert.deepEqual(mock.models, ["gpt-5.6-sol", "gpt-5.6-sol"]);
  assert.deepEqual(mock.inputs[0], mock.inputs[1]); assert(mock.signals.every(signal => signal === ctx.signal));
  const attempts = history(result); assert.deepEqual(attempts.map(item => item.threadId), ["private-thread-1", "private-thread-2"]);
  assert.equal(attempts[0]!.retryEligible, true); assert.equal(attempts[0]!.executionCode, "NATIVE_EXIT_FAILED");
  assert.equal(attempts[1]!.status, "succeeded"); assert(attempts.every(item => item.streamSettled));
  assert.deepEqual(mock.configurations, [{ service_tier: "default" }, { service_tier: "default" }]);
  assert.equal(result.meta?.codexServiceTier, "default");
  const raw = JSON.stringify(result.meta?.codexTextExecution); assert(!raw.includes(input.prompt)); assert(!raw.includes("private.png")); assert(!raw.includes(RATE));
});

test("three native executions are a hard bound and the final failure retains safe attempt evidence", async () => {
  const mock = sdk(limited), result = await execute(context(), request());
  assert(!result.ok); assert.equal(result.error.code, "CODEX_RUN_FAILED"); assert.equal(mock.calls(), 3);
  assert.equal(history(result).length, 3); assert(history(result).every(item => item.noOutput && item.rateLimited));
  assert.deepEqual(mock.configurations, Array.from({ length: 3 }, () => ({ service_tier: "default" })));
  assert.equal((result.error.raw as { codexServiceTier?: string }).codexServiceTier, "default");
  assert.match(result.error.message, /已达 3 次.*429/u);
});

for (const owner of ["durable", "pipeline", "technical-retry", "top-level-technical-retry", "malformed-owner", "malformed-retry"] as const) {
  test(`${owner} keeps exactly one native execution and cannot multiply its outer recovery budget`, async () => {
    const ctx = context(), input = request();
    if (owner === "durable") delete ctx.jobId;
    else if (owner === "pipeline") input.options!.pipelineOwner = { pipelineId: "private", runId: "private-run" };
    else if (owner === "technical-retry") input.options!.retryOfJobId = "old-job";
    else if (owner === "top-level-technical-retry") (input as WorkerRequest & { retryOfJobId: string }).retryOfJobId = "old-job";
    else if (owner === "malformed-owner") input.options!.pipelineOwner = null;
    else input.options!.retryOfJobId = undefined;
    const mock = sdk(limited), result = await execute(ctx, input); assert(!result.ok);
    assert.equal(mock.calls(), 1); assert.equal(history(result).length, 1);
    assert.deepEqual(mock.configurations, [{ service_tier: "default" }]);
  });
}

for (const outcome of ["success", "failure"] as const) {
  test(`real SDK CLI arguments force Standard over private priority configuration and preserve the ${outcome} receipt`, { timeout: 10_000 }, async t => {
    const ctx = context(), input = request(), originalProfile = JSON.stringify(ctx.profile), originalInput = JSON.stringify(input);
    // One owned execution also exercises the durable/pipeline text entry without
    // multiplying its existing outer recovery allowance.
    if (outcome === "failure") input.options!.pipelineOwner = { pipelineId: "private", runId: "private-run" };
    const submittedInput = JSON.stringify(input), privateHome = join(directory, `standard-tier-${++serial}`);
    mkdirSync(privateHome); const config = join(privateHome, "config.toml"), configBytes = 'service_tier="priority"\n';
    writeFileSync(config, configBytes); const oldHome = process.env.CODEX_HOME; process.env.CODEX_HOME = privateHome;
    const originalSpawn = childProcess.spawn, launches: Array<{ command: string; args: string[]; home: unknown }> = [];
    globalThis.fetch = async () => assert.fail("No model or provider network in service-tier regression");
    const fakeNative = `let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.once('end',()=>{`
      + `const events=[{type:'thread.started',thread_id:'private-standard-tier'},{type:'turn.started'},`
      + (outcome === "success" ? `{type:'item.completed',item:{id:'private-answer',type:'agent_message',text:input}},{type:'turn.completed',usage:${JSON.stringify(usage)}}`
        : `{type:'turn.failed',error:{message:${JSON.stringify(RATE)}}}`)
      + `];process.stdout.write(events.map(JSON.stringify).join('\\n')+'\\n');process.exitCode=${outcome === "success" ? 0 : 1};});`;
    const mocked = t.mock.method(childProcess, "spawn", ((command: string, args: readonly string[], options: childProcess.SpawnOptions) => {
      assert.equal(command, fixtureExecutable, "Only the private fake SDK executable is intercepted");
      launches.push({ command, args: [...args], home: options.env?.CODEX_HOME });
      return originalSpawn(process.execPath, ["--input-type=module", "-e", fakeNative], options);
    }) as typeof childProcess.spawn);
    syncBuiltinESMExports();
    try {
      const result = await execute(ctx, input); assert.equal(launches.length, 1);
      const args = launches[0]!.args;
      assert.equal(args[0], "exec"); assert.equal(args[1], "--experimental-json");
      const overrides = args.flatMap((arg, index) => arg === "--config" ? [args[index + 1]] : []);
      assert.deepEqual(overrides.filter(value => value?.startsWith("service_tier=")), ['service_tier="default"']);
      assert(!overrides.includes('service_tier="priority"'));
      assert.equal(args[args.indexOf("--model") + 1], "gpt-5.6-sol"); assert(overrides.includes('model_reasoning_effort="high"'));
      assert(overrides.includes('approval_policy="never"')); assert(overrides.includes('web_search="disabled"'));
      assert.equal(args[args.indexOf("--sandbox") + 1], "read-only"); assert.equal(launches[0]!.home, privateHome);
      if (outcome === "success") { assert(result.ok); assert.equal(result.output.text, input.prompt); assert.equal(result.meta?.codexServiceTier, "default"); }
      else { assert(!result.ok); assert.equal(result.error.code, "CODEX_RUN_FAILED");
        assert.equal((result.error.raw as { codexServiceTier?: string }).codexServiceTier, "default"); }
      assert.equal(history(result).length, 1); assert.equal(readFileSync(config, "utf8"), configBytes);
      assert.equal(JSON.stringify(ctx.profile), originalProfile); assert.equal(JSON.stringify(input), submittedInput);
      assert.equal(JSON.parse(originalInput).prompt, input.prompt);
    } finally {
      mocked.mock.restore(); syncBuiltinESMExports();
      if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
    }
  });
}

for (const item of [
  { id: "item", type: "agent_message", text: "" }, { id: "item", type: "reasoning", text: "" },
  { id: "item", type: "mcp_tool_call", server: "private", tool: "private", arguments: {}, status: "in_progress" },
  { id: "item", type: "todo_list", items: [] },
] as const) {
  test(`even an empty ${item.type} item forbids replay after a later 429`, async () => {
    const mock = sdk(async function* (n) { yield* start(n); yield { type: "item.started", item } as ThreadEvent;
      yield { type: "turn.failed", error: { message: RATE } }; });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.noOutput, false); assert.equal(history(result)[0]!.retryEligible, false);
  });
}

const HOST_WARNING = "Code Mode is unavailable because failed to spawn code-mode host C:\\Starforge\\shared\\runtimes\\codex-0.159.2\\codex-code-mode-host.exe: host executable was not found. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.";
const warningItem = (message = HOST_WARNING) => ({ id: "private-warning", type: "error", message } as const);

for (const [code, expected] of [["invalid_api_key", "AUTHENTICATION"], ["insufficient_quota", "QUOTA"],
  ["usage_limit_reached", "QUOTA"], ["account_deactivated", "QUOTA"]] as const) {
  test(`structured ${code} survives turn.failed and cannot become a generic 429 retry`, async () => {
    const mock = sdk(async function* (n) { yield* start(n);
      yield { type: "item.completed", item: warningItem() };
      yield { type: "turn.failed", error: { message: RATE, code, headers: { authorization: "private-auth-never-copy" },
        request: { prompt: "private-prompt-never-copy" } } } as ThreadEvent;
    });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(result.error.retryable, false); assert.equal(history(result)[0]!.terminalCode, expected);
    assert.equal(history(result)[0]!.retryEligible, false);
    assert(!JSON.stringify(result).includes("private-auth-never-copy"));
    assert(!JSON.stringify(result).includes("private-prompt-never-copy"));
  });
}

test("structured model/schema codes preserve the existing nonretryable configuration contract", async () => {
  for (const [code, expected] of [["model_not_found", "CODEX_MODEL_UNAVAILABLE"], ["invalid_json_schema", "CODEX_INVALID_OUTPUT_SCHEMA"]]) {
    const mock = sdk(async function* (n) { yield* start(n);
      yield { type: "turn.failed", error: { message: "Request rejected", code } } as ThreadEvent;
    });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(result.error.code, expected); assert.equal(result.error.retryable, false);
    assert.equal(history(result)[0]!.terminalCode, "CONFIGURATION");
  }
});

test("real SDK JSONL preserves the exact structured HTTP 429 while retaining the same settled retry proof", async t => {
  const codex = new Codex({ codexPathOverride: fixtureExecutable }) as unknown as { exec: { run: () => AsyncGenerator<string> } };
  const transport = Object.getPrototypeOf(codex.exec) as { run: () => AsyncGenerator<string> };
  let calls = 0, cleaned = false;
  t.mock.method(transport, "run", async function* () {
    if (calls) assert(cleaned);
    const n = ++calls;
    try {
      for await (const event of n === 1 ? start(n) : success(n)) yield JSON.stringify(event);
      if (n === 1) { yield JSON.stringify({ type: "turn.failed", error: { message: "Request rejected",
        codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } } } });
        throw new Error("Codex Exec exited with code 1: "); }
    } finally { cleaned = true; }
  });
  const result = await execute(context(), request()); assert(result.ok); assert.equal(calls, 2);
  assert.equal(history(result)[0]!.terminalCode, "HTTP_429"); assert.equal(history(result)[0]!.retryEligible, true);
});

for (const structure of [{ code: "unknown_private_code" }, { code: "constructor" }, { code: "__proto__" }, { status: "429" }, { status: 200 },
  { codex_error_info: { unknown: { http_status_code: 429 } } },
  { codex_error_info: { response_too_many_failed_attempts: { http_status_code: "429" } } }]) {
  test(`unknown structured rejection ${JSON.stringify(structure)} never borrows a message's 429 permission`, async () => {
    const mock = sdk(async function* (n) { yield* start(n);
      yield { type: "turn.failed", error: { message: RATE, ...structure } } as ThreadEvent;
    });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.terminalCode, "UNKNOWN"); assert.equal(history(result)[0]!.retryEligible, false);
  });
}

for (const message of [HOST_WARNING, "An unknown nonfatal SDK warning"]) {
  test(`an SDK error item remains nonfatal when the same turn completes: ${message === HOST_WARNING ? "known host warning" : "unknown warning"}`, async () => {
    const mock = sdk(async function* (n) { yield* start(n); yield { type: "item.completed", item: warningItem(message) };
      yield { type: "item.completed", item: { id: "answer", type: "agent_message", text: "private result" } };
      yield { type: "turn.completed", usage };
    });
    const result = await execute(context(), request()); assert(result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.status, "succeeded"); assert.equal(history(result)[0]!.toolItems, 0);
    assert(!JSON.stringify(result.meta).includes("codex-code-mode-host.exe"));
  });
}

test("only the exact nonfatal missing-host warning is not work before a later settled output-free 429", async () => {
  const mock = sdk(async function* (n) {
    if (n > 1) { yield* success(n); return; }
    yield* start(n); yield { type: "item.started", item: warningItem() };
    yield { type: "item.completed", item: warningItem() };
    yield { type: "turn.failed", error: { message: RATE } }; throw new Error("Codex Exec exited with code 1: ");
  });
  const result = await execute(context(), request()); assert(result.ok); assert.equal(mock.calls(), 2);
  const first = history(result)[0]!; assert.equal(first.noOutput, true); assert.equal(first.otherItems, 1);
  assert.equal(first.toolItems, 0); assert.equal(first.retryEligible, true);
});

for (const item of [warningItem(RATE), warningItem("An unknown nonfatal warning"),
  warningItem(HOST_WARNING.replace("C:\\Starforge\\shared\\runtimes\\codex-0.159.2\\", "relative/")),
  warningItem(HOST_WARNING.replace("codex-code-mode-host.exe", "another-host.exe")), warningItem(`${HOST_WARNING} HTTP 429`),
  { ...warningItem(), code: "insufficient_quota" }, { ...warningItem(), id: 123 }]) {
  test(`an unknown or altered error item never authorizes replay: ${JSON.stringify(item)}`, async () => {
    const mock = sdk(async function* (n) { yield* start(n); yield { type: "item.completed", item } as ThreadEvent;
      yield { type: "turn.failed", error: { message: RATE } };
    });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.noOutput, true); assert.equal(history(result)[0]!.toolItems, 0);
    assert.equal(history(result)[0]!.retryEligible, false);
    if ("code" in item) assert.equal(result.error.retryable, false);
  });
}

for (const message of ["HTTP 401 Unauthorized", "model_not_found", "invalid_json_schema", "429 insufficient_quota", "HTTP 503 unavailable", "unrecognized final failure"]) {
  test(`a final ${message} overrides earlier 429 reconnect notices and is never replayed`, async () => {
    const mock = sdk(async function* (n) { yield* start(n); yield { type: "error", message: `Reconnecting... 1/5 (${RATE})` };
      yield { type: "turn.failed", error: { message } }; });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.retryEligible, false);
    if (["model_not_found", "invalid_json_schema"].includes(message)) assert.equal(result.error.retryable, false);
    if (["HTTP 401 Unauthorized", "429 insufficient_quota"].includes(message)) assert.equal(result.error.retryable, false);
    assert(result.error.message.includes(message));
  });
}

for (const partial of ["missing-thread", "missing-turn", "unknown-event", "unknown-error", "completed-turn"] as const) {
  test(`${partial} cannot establish a pure unsubmitted 429`, async () => {
    const mock = sdk(async function* (n) {
      if (partial !== "missing-thread") yield { type: "thread.started", thread_id: `private-thread-${n}` };
      if (partial !== "missing-turn") yield { type: "turn.started" };
      if (partial === "unknown-event") yield { type: "unrecognized.private.event" } as unknown as ThreadEvent;
      if (partial === "unknown-error") yield { type: "error", message: "unclassified transport failure" };
      if (partial === "completed-turn") yield { type: "turn.completed", usage };
      yield { type: "turn.failed", error: { message: RATE } };
    });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.retryEligible, false);
  });
}

test("no reconnect occurs until the native generator finishes cleanup", async () => {
  let release!: () => void, draining = false;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const mock = sdk(async function* (n) { if (n > 1) { assert(draining); yield* success(n); return; }
    try { yield* limited(n); } finally { draining = true; await cleanup; } });
  const pending = execute(context(), request());
  while (!draining) await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.calls(), 1); release(); const result = await pending; assert(result.ok); assert.equal(mock.calls(), 2);
});

for (const fault of ["parse", "signal", "exit-two"] as const) {
  test(`real SDK ${fault} failure containing 429 never proves native exit or grants a reconnect`, async t => {
    // Exercise the real SDK Thread JSONL parser/cleanup. Only its private native
    // transport is replaced; no executable, network or model is invoked.
    const codex = new Codex({ codexPathOverride: fixtureExecutable }) as unknown as { exec: { run: () => AsyncGenerator<string> } };
    const transport = Object.getPrototypeOf(codex.exec) as { run: () => AsyncGenerator<string> };
    let calls = 0, cleaned = false;
    t.mock.method(transport, "run", async function* () {
      calls++;
      try {
        yield JSON.stringify({ type: "thread.started", thread_id: "private-sdk-native" });
        yield JSON.stringify({ type: "turn.started" });
        if (fault === "parse") yield '{"broken":"HTTP 429"';
        else throw new Error(fault === "signal" ? "Codex Exec exited with signal SIGKILL: HTTP 429"
          : "Codex Exec exited with code 2: HTTP 429");
      } finally { cleaned = true; }
    });
    const result = await execute(context(), request()); assert(!result.ok);
    assert.equal(calls, 1); assert(cleaned); assert.equal(history(result)[0]!.retryEligible, false);
    assert.equal(history(result)[0]!.rateLimited, false); assert.equal(history(result)[0]!.streamSettled, true);
    assert.equal(history(result)[0]!.executionCode, fault === "signal" ? "INTERRUPTED" : "UNKNOWN");
  });
}

test("real SDK parser accepts a normal drained code-one 429 and preserves one fresh-thread success", async t => {
  const codex = new Codex({ codexPathOverride: fixtureExecutable }) as unknown as { exec: { run: () => AsyncGenerator<string> } };
  const transport = Object.getPrototypeOf(codex.exec) as { run: () => AsyncGenerator<string> };
  let calls = 0, cleaned = false;
  t.mock.method(transport, "run", async function* () {
    if (calls) assert(cleaned, "No second native transport before the first cleanup");
    const n = ++calls;
    try {
      for await (const event of n === 1 ? start(n) : success(n)) yield JSON.stringify(event);
      if (n === 1) { yield JSON.stringify({ type: "turn.failed", error: { message: RATE } }); throw new Error("Codex Exec exited with code 1: "); }
    } finally { cleaned = true; }
  });
  const result = await execute(context(), request()); assert(result.ok); assert.equal(calls, 2);
  assert.equal(history(result)[0]!.retryEligible, true); assert.equal(history(result)[1]!.status, "succeeded");
});

test("a numeric JSON thread id cannot be coerced into proof of the original thread", async () => {
  const mock = sdk(async function* () {
    yield { type: "thread.started", thread_id: 123 } as unknown as ThreadEvent;
    yield { type: "turn.started" }; yield { type: "turn.failed", error: { message: RATE } };
  });
  const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
  assert.equal(history(result)[0]!.threadId, null); assert.equal(history(result)[0]!.unknownEvents, 1);
});

for (const reconnect of [false, true]) {
  test(`normal EOF after only ${reconnect ? "reconnect notice" : "error 429"} is not a failed-turn receipt`, async () => {
    const mock = sdk(async function* (n) { yield* start(n);
      yield { type: "error", message: reconnect ? `Reconnecting... 1/5 (${RATE})` : RATE };
    });
    const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result)[0]!.terminalCode, null); assert.equal(history(result)[0]!.executionCode, null);
    assert.equal(history(result)[0]!.retryEligible, false);
  });
}

for (const change of ["auth.json", "config.toml", "executable"] as const) {
  test(`same-path ${change} changes between executions disable only the additional reconnect`, async () => {
    const home = join(directory, `identity-change-${++serial}`); mkdirSync(home);
    writeFileSync(join(home, "auth.json"), '{"private":"original-account"}');
    writeFileSync(join(home, "config.toml"), 'private="original-config"');
    const oldHome = process.env.CODEX_HOME; process.env.CODEX_HOME = home;
    const mock = sdk(async function* (n) { try { yield* limited(n); } finally {
      writeFileSync(change === "executable" ? fixtureExecutable : join(home, change), "private changed identity");
    } });
    try { const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
      assert.equal(history(result).length, 1); assert(!JSON.stringify(result.error.raw).includes("original-account"));
    } finally { process.env.CODEX_HOME = oldHome; writeFileSync(fixtureExecutable, "private fake SDK executable, never spawned"); }
  });
}

test("missing auth/config are stable, default homedir is explicit, and unresolvable/nonregular identity cannot grant retry", async () => {
  const home = join(directory, `identity-missing-${++serial}`); mkdirSync(home);
  const missing = codexTextExecutionIdentity(fixtureExecutable, { CODEX_HOME: home }); assert(missing);
  assert.equal(codexTextExecutionIdentity(fixtureExecutable, { CODEX_HOME: home }), missing);
  const parent = join(directory, `default-home-${++serial}`); mkdirSync(join(parent, ".codex"), { recursive: true });
  assert.equal(codexTextExecutionIdentity(fixtureExecutable, {}, parent),
    codexTextExecutionIdentity(fixtureExecutable, { CODEX_HOME: join(parent, ".codex") }));
  writeFileSync(join(home, "auth.json"), "private newly created account");
  assert.notEqual(codexTextExecutionIdentity(fixtureExecutable, { CODEX_HOME: home }), missing);
  assert.equal(codexTextExecutionIdentity(undefined, { CODEX_HOME: home }), null);
  assert.equal(codexTextExecutionIdentity(join(home, "missing.exe"), { CODEX_HOME: home }), null);
  const invalidHome = join(directory, `identity-unreadable-${++serial}`); mkdirSync(join(invalidHome, "auth.json"), { recursive: true });
  assert.equal(codexTextExecutionIdentity(fixtureExecutable, { CODEX_HOME: invalidHome }), null);
  const oldHome = process.env.CODEX_HOME; process.env.CODEX_HOME = invalidHome;
  const mock = sdk(limited);
  try { const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1); }
  finally { process.env.CODEX_HOME = oldHome; }
});

for (const condition of ["changed", "missing"] as const) {
  test(`a ${condition} exact reference image cannot be reopened as different input on an extra execution`, async () => {
    const path = join(directory, `private-reference-${++serial}.png`), input = request();
    if (condition === "changed") writeFileSync(path, "private original image pixels");
    input.referenceImages = [{ role: "evidence", path }];
    const mock = sdk(async function* (n) { try { yield* limited(n); } finally {
      if (condition === "changed") writeFileSync(path, "private changed image pixels");
    } });
    const result = await execute(context(), input); assert(!result.ok); assert.equal(mock.calls(), 1);
    assert.equal(history(result).length, 1);
  });
}

test("a later native authentication failure cannot be hidden by a previous terminal 429", async () => {
  const mock = sdk(async function* (n) { yield* start(n); yield { type: "turn.failed", error: { message: RATE } };
    throw new Error("HTTP 401 invalid_api_key"); });
  const result = await execute(context(), request()); assert(!result.ok); assert.equal(mock.calls(), 1);
  assert.equal(result.error.code, "CODEX_RUN_FAILED"); assert.equal(result.error.retryable, false);
  assert.match(result.error.message, /401 invalid_api_key/u); assert.equal(history(result)[0]!.executionCode, "AUTHENTICATION");
});

test("explicit structured account rejections are terminal, while plain 429/unknown and timeout keep their existing policy", () => {
  for (const error of [{ code: "invalid_api_key" }, { code: "usage_limit_reached" }, { code: "insufficient_quota" },
    { code: "account_deactivated" }, { status: 403 }, "billing_hard_limit_reached"]) {
    const classified = codexRunError(error, false); assert.equal(classified.code, "CODEX_RUN_FAILED"); assert.equal(classified.retryable, false);
  }
  for (const error of [RATE, "unknown provider failure", "rate limit", "billing endpoint unavailable"]) assert.equal(codexRunError(error, false).retryable, true);
  assert.equal(codexRunError("HTTP 429 Unauthorized", true).code, "CODEX_TIMEOUT");
});

test("a nonexistent or mismatched running job never authorizes additional native executions", async () => {
  const ctx = context(), mock = sdk(limited);
  const result = await codexAgentAdapter.run!(ctx, request()); assert(!result.ok); assert.equal(mock.calls(), 1);
});

test("an unspecified CLI default model cannot authorize a fresh execution with an unproven model", async () => {
  const ctx = context(); delete ctx.profile.config.model;
  const mock = sdk(limited), result = await execute(ctx, request()); assert(!result.ok); assert.equal(mock.calls(), 1);
  assert.equal(history(result)[0]!.model, null);
});

test("a real resumed runner attempt never multiplies native execution budget again", async () => {
  const ctx = context(); ctx.jobAttempt = 2;
  const mock = sdk(limited), result = await execute(ctx, request()); assert(!result.ok); assert.equal(mock.calls(), 1);
  const actual = db.prepare("SELECT status,attempt,input_json FROM jobs WHERE id=?").get(ctx.jobId!)!;
  assert.equal(actual.status, "running"); assert.equal(actual.attempt, 2); assert.equal(actual.input_json, JSON.stringify(request()));
  assert.equal(history(result).length, 1);
});

for (const change of ["cancel", "attempt", "stored-input", "stored-profile", "stored-target", "delete"] as const) {
  test(`fresh running job fence prevents a reconnect after ${change}`, async () => {
    const ctx = context(), input = request();
    const mock = sdk(async function* (n) { try { yield* limited(n); } finally {
      if (change === "cancel") db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(ctx.jobId!);
      else if (change === "attempt") db.prepare("UPDATE jobs SET attempt=attempt+1 WHERE id=?").run(ctx.jobId!);
      else if (change === "stored-input") db.prepare("UPDATE jobs SET input_json=? WHERE id=?").run(JSON.stringify({ prompt: "new task" }), ctx.jobId!);
      else if (change === "stored-profile") db.prepare("UPDATE jobs SET profile_snapshot_json=? WHERE id=?").run(JSON.stringify({ ...ctx.profile, config: { model: "different-model" } }), ctx.jobId!);
      else if (change === "stored-target") db.prepare("UPDATE jobs SET target_id='another-target' WHERE id=?").run(ctx.jobId!);
      else db.prepare("DELETE FROM jobs WHERE id=?").run(ctx.jobId!);
    } });
    const result = await execute(ctx, input); assert(!result.ok); assert.equal(mock.calls(), 1);
  });
}

for (const change of ["abort", "input", "profile", "environment"] as const) {
  test(`${change} during native settling blocks the next execution`, async () => {
    const ctx = context(), input = request(), controller = new AbortController(); ctx.signal = controller.signal;
    const oldHome = process.env.CODEX_HOME;
    const mock = sdk(async function* (n) { try { yield* limited(n); } finally {
      if (change === "abort") controller.abort();
      else if (change === "input") input.prompt += " changed";
      else if (change === "profile") ctx.profile.config.model = "different-model";
      else process.env.CODEX_HOME = join(directory, "another-private-account");
    } });
    try { const result = await execute(ctx, input); assert(!result.ok); assert.equal(mock.calls(), 1);
      if (change === "abort") assert.equal(result.error.code, "CODEX_TIMEOUT");
    } finally { process.env.CODEX_HOME = oldHome; }
  });
}

test("real queued text job retains its job identity and single runner attempt across the bounded native reconnect", async () => {
  const { createDrama, createEpisode } = await import("../domain.ts"), { upsertProfile } = await import("./registry.ts");
  const { createJob, getJobExecution, tick } = await import("../engine/runner.ts");
  const { listProviderLeases } = await import("../engine/provider-account-lease.ts");
  const drama = createDrama({ title: "private text execution", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, title: "private episode" });
  const profile = upsertProfile({ id: "private-runner-text", label: "private", capability: "text", adapter: "codex-agent",
    config: { model: "gpt-5.6-sol", codexExecutable: fixtureExecutable, accountConcurrencyKey: "private-text-execution", accountConcurrency: 1 } });
  const made = createJob({ targetType: "episode", targetId: episode.id, capability: "text", profileId: profile.id, request: request() }); assert(made.ok);
  const mock = sdk(n => n === 1 ? limited(n) : success(n)); const result = await tick();
  assert(result.did); assert.equal(result.jobId, made.job.id); assert.equal(result.status, "succeeded"); assert.equal(mock.calls(), 2);
  const actual = getJobExecution(made.job.id)!; assert.equal(actual.job.attempt, 1); assert.equal(actual.request.prompt, request().prompt);
  assert.equal(listProviderLeases().length, 0);
});

test("a real runner persists structured quota refusal as retryable=false with only the bounded diagnostic receipt", async () => {
  const { createDrama, createEpisode } = await import("../domain.ts"), { upsertProfile } = await import("./registry.ts");
  const { createJob, getJobExecution, tick } = await import("../engine/runner.ts");
  const { listProviderLeases } = await import("../engine/provider-account-lease.ts");
  const drama = createDrama({ title: "private explicit quota refusal", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, title: "private episode" });
  const profile = upsertProfile({ id: "private-quota-text", label: "private", capability: "text", adapter: "codex-agent",
    config: { model: "gpt-5.6-sol", codexExecutable: fixtureExecutable, accountConcurrencyKey: "private-quota-refusal", accountConcurrency: 1 } });
  const made = createJob({ targetType: "episode", targetId: episode.id, capability: "text", profileId: profile.id, request: request() }); assert(made.ok);
  const mock = sdk(async function* (n) { yield* start(n);
    yield { type: "turn.failed", error: { message: RATE, code: "insufficient_quota",
      headers: { authorization: "private-runner-auth-never-copy" }, request: { prompt: "private-runner-prompt-never-copy" } } } as ThreadEvent;
  });
  const result = await tick(); assert(result.did); assert.equal(result.jobId, made.job.id); assert.equal(result.status, "failed");
  assert.equal(mock.calls(), 1);
  const actual = getJobExecution(made.job.id)!;
  assert.equal(actual.job.attempt, 1); assert.equal(actual.job.error?.retryable, false);
  assert.equal(actual.job.error?.raw?.codexTextExecution.attempts[0]?.terminalCode, "QUOTA");
  assert(!JSON.stringify(actual.job.error).includes("private-runner-auth-never-copy"));
  assert(!JSON.stringify(actual.job.error).includes("private-runner-prompt-never-copy"));
  assert.equal(listProviderLeases().length, 0);
});
