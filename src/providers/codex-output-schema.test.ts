import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { codexOutputSchemaIssues, codexRunError, isCodexRateLimitError } from "./codex-output-schema.ts";
import { codexTextRuntimeOptions, codexImageRuntimeOptions } from "./codex-text-runtime.ts";
import { Codex } from "@openai/codex-sdk";
import type { AdapterContext } from "./types.ts";

test("adapter rejects invalid schema before starting Codex and preserves valid structured requests", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "starforge-codex-schema-"));
  process.env.KERNEL_DATA_DIR = directory;
  const { codexAgentAdapter } = await import("./adapters/codex-agent.ts");
  t.after(async () => { (await import("../db.ts")).db.close(); rmSync(directory, { recursive: true, force: true }); });
  let sentSchema: unknown;
  const start = t.mock.method(Codex.prototype, "startThread", () => ({ id: "test-thread", run: async (_input: unknown, options: { outputSchema?: unknown }) => {
    sentSchema = options.outputSchema;
    return { finalResponse: '{"corrections":[]}', usage: null };
  } }));
  const context: AdapterContext = { profile: { id: "test", label: "test", capability: "text", adapter: "codex-agent",
    enabled: true, priority: 1, config: {}, transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" }, features: {} },
    dataDir: "unused", fetch, signal: new AbortController().signal, log() {} };
  const schema = { type: "object", additionalProperties: false, required: [] as string[],
    properties: { corrections: { type: "array", items: { type: "string" } } } };
  const rejected = await codexAgentAdapter.run!(context, { prompt: "test", options: { codexOutputSchema: schema } });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.error.code, "CODEX_INVALID_OUTPUT_SCHEMA");
    assert.equal(rejected.error.retryable, false);
  }
  assert.equal(start.mock.callCount(), 0);
  schema.required.push("corrections");
  const accepted = await codexAgentAdapter.run!(context, { prompt: "test", options: { codexOutputSchema: schema } });
  assert.equal(accepted.ok, true);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(sentSchema, schema);
});

test("strict schema catches missing corrections without changing the request", () => {
  const schema = { type: "object", additionalProperties: false, required: ["decision"],
    properties: { decision: { type: "string" }, corrections: { type: "array", items: { type: "string" } } } };
  const original = JSON.stringify(schema);
  assert.deepEqual(codexOutputSchemaIssues(schema), ["$: required 缺少 corrections"]);
  assert.equal(JSON.stringify(schema), original);
  schema.required.push("corrections");
  assert.deepEqual(codexOutputSchemaIssues(schema), []);
});

test("strict schema walks nested arrays, unions and definitions; nullable fields stay required", () => {
  const broken = { type: "object", properties: { note: { type: ["string", "null"] } } };
  for (const schema of [{ type: "array", items: broken }, { anyOf: [broken] }, { $defs: { nested: broken } }]) {
    const issues = codexOutputSchemaIssues(schema);
    assert.equal(issues.length, 2);
    assert.ok(issues.some(issue => issue.includes("required")));
    assert.ok(issues.some(issue => issue.includes("additionalProperties")));
  }
  assert.deepEqual(codexOutputSchemaIssues({ ...broken, required: ["note"], additionalProperties: false }), []);
});

test("invalid schema is non-retryable; timeouts and transient execution errors retain their policy", () => {
  const failure = codexRunError(new Error('{ "code": "invalid_json_schema", "status": 400 }'), false);
  assert.equal(failure.code, "CODEX_INVALID_OUTPUT_SCHEMA");
  assert.equal(failure.retryable, false);
  assert.equal(codexRunError("offline", false).retryable, true);
  assert.equal(codexRunError("aborted", true).code, "CODEX_TIMEOUT");
});

test("model/runtime incompatibility is configuration failure, not a content or transient failure", () => {
  const failure = codexRunError("The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.", false);
  assert.equal(failure.code, "CODEX_MODEL_UNAVAILABLE");
  assert.equal(failure.retryable, false);
  assert.match(failure.message, /不消耗内容修复次数/);
  assert.equal(codexRunError('HTTP 503 service unavailable', false).retryable, true);
});

test("current 429 has a bounded persisted deadline and Chinese diagnosis; old reconnects do not override terminal authentication/configuration", () => {
  const started = Date.now();
  for (const message of ["HTTP 429 Too Many Requests", "TooManyRequests: quota temporarily exhausted"]) {
    const failure = codexRunError(new Error(message), false);
    assert.equal(failure.code, "CODEX_RATE_LIMITED"); assert.equal(failure.retryable, true);
    assert.match(failure.message, /上游限流/);
    assert("rateLimit" in failure && failure.rateLimit);
    assert(Date.parse(failure.rateLimit.nextCheckAt) >= started + 60_000);
    assert(Date.parse(failure.rateLimit.nextCheckAt) <= Date.now() + 60_000);
    assert(isCodexRateLimitError(failure));
    assert(isCodexRateLimitError({ code: "CODEX_RUN_FAILED", message }));
  }
  for (const terminal of ["Unauthorized: login required", "HTTP 403 forbidden", "model_not_found", "invalid_json_schema"]) {
    const message = `Reconnecting... 1/5 (429 Too Many Requests)\n${terminal}`;
    assert.equal(isCodexRateLimitError({ code: "CODEX_RUN_FAILED", message }), false);
    assert.notEqual(codexRunError(message, false).code, "CODEX_RATE_LIMITED");
  }
  assert.equal(isCodexRateLimitError(undefined), false);
  assert.equal(isCodexRateLimitError({ code: "INVOKE_FAILED", message: "429" }), false);
  assert.equal(isCodexRateLimitError({ code: "CODEX_RUN_FAILED", message: "Unknown error 1429" }), false);
  assert.equal(codexRunError("prior 429 Too Many Requests; signal aborted", true).code, "CODEX_TIMEOUT");
});

test("runtime path is explicit and cannot silently fall back when invalid", () => {
  assert.deepEqual(codexTextRuntimeOptions({}, {}), {});
  assert.deepEqual(codexTextRuntimeOptions({}, { KERNEL_CODEX_TEXT_EXECUTABLE: process.execPath }), { codexPathOverride: process.execPath });
  assert.deepEqual(codexTextRuntimeOptions({ codexExecutable: process.execPath }, { KERNEL_CODEX_TEXT_EXECUTABLE: 'missing' }), { codexPathOverride: process.execPath });
  for (const path of ['relative.exe', join(tmpdir(), 'starforge-missing-codex-executable.exe')]) {
    assert.throws(() => codexTextRuntimeOptions({ codexExecutable: path }, { KERNEL_CODEX_TEXT_EXECUTABLE: process.execPath }),
      (error: unknown) => {
        const failure = codexRunError(error, false);
        assert.equal(failure.code, 'CODEX_RUNTIME_UNAVAILABLE');
        // Persisted Jobs keep the message, not the Error object's code property.
        assert.equal(codexRunError(failure.message, false).code, 'CODEX_RUNTIME_UNAVAILABLE');
        assert.equal(codexRunError(failure.message, false).retryable, false);
        return true;
      });
  }
});

test("image runtime is explicitly configured, never inherited from a text-only override", () => {
  assert.deepEqual(codexImageRuntimeOptions({}, { KERNEL_CODEX_TEXT_EXECUTABLE: process.execPath }), {});
  assert.deepEqual(codexImageRuntimeOptions({}, { KERNEL_CODEX_IMAGE_EXECUTABLE: process.execPath }), { codexPathOverride: process.execPath });
  assert.throws(() => codexImageRuntimeOptions({}, { KERNEL_CODEX_IMAGE_EXECUTABLE: 'relative.exe', KERNEL_CODEX_TEXT_EXECUTABLE: process.execPath }),
    (error: unknown) => codexRunError(error, false).code === 'CODEX_RUNTIME_UNAVAILABLE');
});

// Validate every literal object-schema declaration, including non-exported
// schemas. Mock model responses alone cannot catch rejected request formats.
test("all source object schemas declare every property in required", () => {
  const failures: string[] = [];
  let inspected = 0;
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!path.endsWith(".ts") || path.endsWith(".test.ts")) continue;
      const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isObjectLiteralExpression(node)) {
          const fields = new Map(node.properties.filter(ts.isPropertyAssignment).map(p => [p.name.getText(source).replace(/^["']|["']$/g, ""), p.initializer]));
          const type = fields.get("type"), properties = fields.get("properties"), required = fields.get("required");
          if (type && ts.isStringLiteral(type) && type.text === "object" && properties && ts.isObjectLiteralExpression(properties)) {
            inspected++;
            const keys = properties.properties.filter(ts.isPropertyAssignment).map(p => p.name.getText(source).replace(/^["']|["']$/g, ""));
            const names = required && ts.isArrayLiteralExpression(required)
              ? required.elements.filter(ts.isStringLiteral).map(p => p.text) : [];
            const missing = keys.filter(key => !names.includes(key));
            if (missing.length) failures.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} missing ${missing.join(", ")}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  };
  walk(join(import.meta.dirname, ".."));
  assert.ok(inspected > 20, `only ${inspected} schemas inspected`);
  assert.deepEqual(failures, []);
});
