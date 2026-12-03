import type { ThreadEvent, Usage } from "@openai/codex-sdk";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Only equality evidence in memory. Never return/store authentication bytes,
 * file paths or hashes in the public execution receipt. Missing optional files
 * are a stable fact; unreadable/changing/nonregular files cannot grant retry. */
export function codexTextExecutionIdentity(executable: unknown, env = process.env, defaultHome = homedir(), localImages: readonly string[] = []): string | null {
  if (typeof executable !== "string" || !isAbsolute(executable)) return null;
  if (localImages.some(path => !isAbsolute(path))) return null;
  const file = (path: string, required: boolean, maximum: number): unknown => {
    try { lstatSync(path); }
    catch (error) { if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return { missing: true, path }; throw error; }
    const actual = realpathSync(path), fd = openSync(path, "r");
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.size > maximum) throw new Error("Identity file is not a bounded regular file");
      const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
      let count = 0, bytes = 0;
      while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) { bytes += count; if (bytes > maximum) throw new Error("Identity file grew"); hash.update(buffer.subarray(0, count)); }
      const after = fstatSync(fd), state = (value: typeof before) => [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs];
      if (bytes !== before.size || JSON.stringify(state(before)) !== JSON.stringify(state(after))
        || JSON.stringify(state(statSync(path))) !== JSON.stringify(state(after)) || realpathSync(path) !== actual)
        throw new Error("Identity file changed while reading");
      return { actual, state: state(after), sha256: hash.digest("hex") };
    } finally { closeSync(fd); }
  };
  try {
    const home = resolve(env.CODEX_HOME?.trim() || join(defaultHome, ".codex"));
    let physicalHome: string;
    try { physicalHome = realpathSync(home); if (!statSync(home).isDirectory()) return null; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; physicalHome = home; }
    const facts = [physicalHome, file(join(home, "auth.json"), false, 16 * 1024 * 1024),
      file(join(home, "config.toml"), false, 8 * 1024 * 1024), file(executable, true, 512 * 1024 * 1024),
      ...localImages.map(path => file(path, true, 128 * 1024 * 1024))];
    return createHash("sha256").update(JSON.stringify(facts)).digest("hex");
  } catch { return null; }
}

export type CodexTextAttempt = {
  attempt: number; threadId: string | null; model: string | null;
  executableMode: "explicit" | "bundled"; executableKey: string;
  status: "succeeded" | "failed" | "aborted" | "incomplete";
  terminalCode: string | null; executionCode: string | null; reconnectCodes: string[];
  rateLimited: boolean; noOutput: boolean; assistantItems: number; reasoningItems: number;
  toolItems: number; otherItems: number; unknownEvents: number; streamSettled: boolean;
  retryEligible: boolean;
};

function textDiagnostic(nativeMessage: string): string {
  if (/^(?:Error:\s*)?Failed to parse item:/u.test(nativeMessage)) return "UNKNOWN";
  if (/^(?:Error:\s*)?Codex Exec exited with signal\b/u.test(nativeMessage)) return "INTERRUPTED";
  const message = nativeMessage;
  // 第三方 MCP 服务（例如 Canva）鉴权/传输失败，不等于 Codex 账号被拒绝：
  // 归为上游暂时不可用，允许按限额重试，而不是把整条流水线判死。
  if (/rmcp::transport|Transport channel closed|AuthRequired(AuthRequiredError)?/iu.test(message)) return "UPSTREAM_UNAVAILABLE";
  if (/failed to refresh available models|request timed out/iu.test(message)) return "UPSTREAM_UNAVAILABLE";
  if (/\b(?:HTTP|status(?:[ _-]?code)?)\s*[:=]?\s*(?:401|403)\b|unauthori[sz]ed|forbidden|authentication[ _-]?(?:failed|required)|not_authenticated|invalid[ _-]?(?:api[ _-]?)?key|invalid[ _-]?(?:auth[ _-]?)?token|access[ _-]?denied/iu.test(message)) return "AUTHENTICATION";
  if (/insufficient[ _-]?quota|quota[ _-]?(?:exceeded|exhausted)|usage_limit_reached|(?:usage|weekly|monthly)[ _-]?limit[ _-]?(?:reached|exceeded)|(?:hit|reached|exceeded)[^\n]{0,40}(?:usage|weekly|monthly)[ _-]?limit|billing[ _-]?(?:hard[ _-]?)?limit|credits?[ _-]?exhausted|account[ _-]?deactivated/iu.test(message)) return "QUOTA";
  if (/invalid_json_schema|unsupported_model|model_not_found|not supported when using Codex|CONFIGURATION_INVALID|CODEX_RUNTIME_UNAVAILABLE|context[ _-]?length|\b400\b/iu.test(message)) return "CONFIGURATION";
  if (/abort|cancelled|canceled|timed?[ _-]?out|timeout/iu.test(message)) return "INTERRUPTED";
  if (/^(?:Error:\s*)?Codex Exec exited with code (?!1:)[+-]?\d+:/u.test(nativeMessage)) return "UNKNOWN";
  if (/\b429\b|\btoo[\s_-]*many[\s_-]*requests\b/iu.test(message)) return "HTTP_429";
  if (/\b(?:500|502|503|504)\b/iu.test(message)) return "UPSTREAM_UNAVAILABLE";
  if (/^(?:Error:\s*)?Codex Exec exited with code 1:\s*$/iu.test(nativeMessage.trim())) return "NATIVE_EXIT_FAILED";
  return "UNKNOWN";
}

const structuredCodes: Readonly<Record<string, string>> = {
  authentication: "AUTHENTICATION", invalid_api_key: "AUTHENTICATION", invalid_auth_token: "AUTHENTICATION",
  invalid_token: "AUTHENTICATION", not_authenticated: "AUTHENTICATION", authentication_failed: "AUTHENTICATION",
  authentication_required: "AUTHENTICATION", unauthorized: "AUTHENTICATION", forbidden: "AUTHENTICATION", access_denied: "AUTHENTICATION",
  quota: "QUOTA", insufficient_quota: "QUOTA", quota_exceeded: "QUOTA", quota_exhausted: "QUOTA",
  usage_limit_reached: "QUOTA", usage_limit_exceeded: "QUOTA", weekly_limit_reached: "QUOTA", monthly_limit_reached: "QUOTA",
  billing_hard_limit_reached: "QUOTA", credits_exhausted: "QUOTA", account_deactivated: "QUOTA",
  configuration: "CONFIGURATION", configuration_invalid: "CONFIGURATION", codex_runtime_unavailable: "CONFIGURATION",
  invalid_json_schema: "CONFIGURATION", unsupported_model: "CONFIGURATION", model_not_found: "CONFIGURATION", context_length_exceeded: "CONFIGURATION",
  interrupted: "INTERRUPTED", aborted: "INTERRUPTED", cancelled: "INTERRUPTED", canceled: "INTERRUPTED", timeout: "INTERRUPTED",
  http_429: "HTTP_429", rate_limit_exceeded: "HTTP_429", too_many_requests: "HTTP_429",
  upstream_unavailable: "UPSTREAM_UNAVAILABLE", service_unavailable: "UPSTREAM_UNAVAILABLE", server_error: "UPSTREAM_UNAVAILABLE",
  native_exit_failed: "NATIVE_EXIT_FAILED", unknown: "UNKNOWN",
};
const objectRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Keep the complete native error until classification. Only explicitly known
 * code/status shapes may establish 429; unknown structured evidence blocks it.
 * Never stringify arbitrary objects (headers/request/auth may be attached). */
export function codexTextDiagnostic(error: unknown): string {
  const record = objectRecord(error), codes: string[] = [];
  const message = record ? typeof record.message === "string" ? record.message : "" : String(error ?? "");
  const native = textDiagnostic(message);
  if (/^(?:Error:\s*)?(?:Failed to parse item:|Codex Exec exited with signal\b)/u.test(message)) return native;
  if (record) {
    const code = (value: unknown) => typeof value === "string" && Object.hasOwn(structuredCodes, value.toLowerCase())
      ? structuredCodes[value.toLowerCase()]! : "UNKNOWN";
    const status = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
      ? textDiagnostic(`HTTP ${value}`) : "UNKNOWN";
    if ("code" in record) codes.push(code(record.code));
    if (typeof record.message !== "string") codes.push("UNKNOWN");
    for (const key of ["status", "statusCode"]) if (key in record) codes.push(status(record[key]));
    if ("codex_error_info" in record) {
      const info = objectRecord(record.codex_error_info), response = objectRecord(info?.response_too_many_failed_attempts);
      if (info && Object.keys(info).length === 1 && response && Object.keys(response).length === 1 && "http_status_code" in response)
        codes.push(status(response.http_status_code));
      else codes.push(typeof record.codex_error_info === "string" ? code(record.codex_error_info) : "UNKNOWN");
    }
    if (Object.keys(record).some(key => !["message", "code", "status", "statusCode", "codex_error_info", "id", "type"].includes(key))) codes.push("UNKNOWN");
  }
  for (const rejection of ["AUTHENTICATION", "QUOTA", "CONFIGURATION"]) if (native === rejection || codes.includes(rejection)) return rejection;
  if (codes.includes("UNKNOWN")) return "UNKNOWN";
  for (const blocker of ["INTERRUPTED", "UPSTREAM_UNAVAILABLE"]) if (native === blocker || codes.includes(blocker)) return blocker;
  if (codes.includes("HTTP_429")) return "HTTP_429";
  return native;
}

/** The adapter needs legacy message semantics, not the original native object.
 * Carry only a fixed classification (and recognized configuration token) into
 * its public error mapper; never propagate unknown native fields. */
function safeFailure(error: unknown): unknown {
  const record = objectRecord(error);
  if (!record) return error;
  const code = codexTextDiagnostic(error), message = typeof record.message === "string" ? record.message : "Codex 返回未识别的错误";
  const configuration = typeof record.code === "string" && ["invalid_json_schema", "model_not_found", "unsupported_model", "codex_runtime_unavailable"]
    .includes(record.code.toLowerCase()) ? record.code.toLowerCase() : undefined;
  const detail = configuration && !message.toLowerCase().includes(configuration) ? ` [${configuration}]` : "";
  return Object.assign(new Error(message + detail), { code: configuration === "codex_runtime_unavailable" ? "CODEX_RUNTIME_UNAVAILABLE" : code });
}

function knownNonfatalHostWarning(item: Record<string, unknown>): boolean {
  if (Object.keys(item).some(key => !["id", "type", "message"].includes(key)) || typeof item.message !== "string"
    || typeof item.id !== "string" || !/^[\w-]{1,200}$/u.test(item.id)) return false;
  const prefix = "Code Mode is unavailable because failed to spawn code-mode host ";
  const suffix = ": host executable was not found. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.";
  if (!item.message.startsWith(prefix) || !item.message.endsWith(suffix)) return false;
  const executable = item.message.slice(prefix.length, -suffix.length);
  return executable.length <= 1024 && /^[A-Za-z]:[\\/](?:[^<>:"|?*\u0000-\u001f\\/]+[\\/])*codex-code-mode-host\.exe$/iu.test(executable);
}

export const codexTextReconnectNotice = (message: string): boolean =>
  /^Reconnecting\.{0,3}\s*\d+\/\d+\s*\(/iu.test(message.trim());

/** Drain the native SDK generator even after turn.failed. Breaking at that event
 * would close/kill its process before the final exit/stderr has been observed. */
export async function collectCodexTextExecution(events: AsyncIterable<ThreadEvent>, identity: Pick<CodexTextAttempt,
  "attempt" | "model" | "executableMode" | "executableKey">, signal: AbortSignal) {
  const diagnostic: CodexTextAttempt = { ...identity, threadId: null, status: "incomplete", terminalCode: null,
    executionCode: null, reconnectCodes: [], rateLimited: false, noOutput: true, assistantItems: 0,
    reasoningItems: 0, toolItems: 0, otherItems: 0, unknownEvents: 0, streamSettled: false, retryEligible: false };
  const seenItems = new Set<string>(), blockingDiagnostics = new Set<string>();
  let response = "", usage: Usage | null = null, completed = false, failed = false, startedTurns = 0, nativeExitObserved = false;
  let nativeFailedWithRateLimit = false;
  let terminalError: unknown, streamError: unknown, executionError: unknown, itemRejection: unknown;
  const observeError = (error: unknown) => {
    const code = codexTextDiagnostic(error);
    if (!["HTTP_429", "NATIVE_EXIT_FAILED"].includes(code)) blockingDiagnostics.add(code);
    return code;
  };
  try {
    for await (const event of events) {
      if (event.type === "thread.started") {
        if (typeof event.thread_id !== "string" || !/^[\w-]{1,200}$/u.test(event.thread_id) || diagnostic.threadId) diagnostic.unknownEvents++;
        else diagnostic.threadId = event.thread_id;
      } else if (event.type === "turn.started") {
        if (++startedTurns !== 1) diagnostic.unknownEvents++;
      } else if (event.type === "turn.completed") {
        completed = true; usage = event.usage;
      } else if (event.type === "turn.failed") {
        failed = true; terminalError = event.error; diagnostic.terminalCode = observeError(terminalError);
      } else if (event.type === "error") {
        const code = observeError(event.message);
        if (codexTextReconnectNotice(event.message)) {
          if (!diagnostic.reconnectCodes.includes(code)) diagnostic.reconnectCodes.push(code);
        } else { streamError = event.message; }
      } else if (["item.started", "item.updated", "item.completed"].includes(event.type) && "item" in event) {
        const item = event.item, key = `${item.type}:${item.id}`;
        // SDK ErrorItem is explicitly nonfatal. Count it for diagnosis, but it
        // is not assistant output, reasoning or a tool execution. Unknown error
        // items still forbid replay; only this exact local warning is exempt.
        if (item.type === "error") {
          if (!seenItems.has(key)) { seenItems.add(key); diagnostic.otherItems++; }
          if (!knownNonfatalHostWarning(item)) {
            blockingDiagnostics.add("ERROR_ITEM");
            if (["AUTHENTICATION", "QUOTA", "CONFIGURATION"].includes(observeError(item))) itemRejection = item;
          }
          continue;
        }
        diagnostic.noOutput = false;
        if (!seenItems.has(key)) {
          seenItems.add(key);
          if (item.type === "agent_message") diagnostic.assistantItems++;
          else if (item.type === "reasoning") diagnostic.reasoningItems++;
          else if (["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(item.type)) diagnostic.toolItems++;
          else diagnostic.otherItems++;
        }
        if (event.type === "item.completed" && item.type === "agent_message") response = item.text;
      } else diagnostic.unknownEvents++;
    }
    // The pinned SDK reaches normal completion only after awaiting exitPromise.
    nativeExitObserved = true;
  } catch (error) {
    executionError = error; diagnostic.executionCode = observeError(error);
    // This pinned SDK exception is produced only AFTER await exitPromise. A JSON
    // parse/iterator error instead kills in finally without awaiting native exit;
    // a 429 substring in that error is never permission to overlap another CLI.
    nativeExitObserved = /^(?:Error:\s*)?Codex Exec exited with code 1:/u.test(String(error));
    nativeFailedWithRateLimit = nativeExitObserved && diagnostic.executionCode === "HTTP_429";
    if (!nativeExitObserved) blockingDiagnostics.add("UNPROVEN_EXECUTION_EXIT");
  }
  // This means iterator cleanup only; retry additionally requires native exit.
  diagnostic.streamSettled = true;
  // An explicit final authentication/configuration rejection cannot be hidden
  // by an earlier turn/reconnect 429 (including a later nonzero CLI exit).
  const rejection = [completed && !failed && streamError === undefined && executionError === undefined ? undefined : itemRejection,
    terminalError, streamError, executionError].filter(value => value !== undefined
    && ["AUTHENTICATION", "QUOTA", "CONFIGURATION"].includes(codexTextDiagnostic(value))).at(-1);
  const error = rejection ?? terminalError ?? streamError ?? executionError;
  const finalCode = error === undefined ? null : codexTextDiagnostic(error);
  diagnostic.rateLimited = finalCode === "HTTP_429" && blockingDiagnostics.size === 0;
  diagnostic.status = signal.aborted ? "aborted" : completed && !failed && error === undefined ? "succeeded"
    : error !== undefined || failed ? "failed" : "incomplete";
  diagnostic.retryEligible = diagnostic.status === "failed" && !!diagnostic.threadId && !completed
    && nativeExitObserved && (failed || nativeFailedWithRateLimit) && startedTurns === 1
    && diagnostic.noOutput && diagnostic.unknownEvents === 0 && diagnostic.rateLimited;
  return { diagnostic, response, usage, error: safeFailure(error) };
}
