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

/** Deliberately returns only fixed diagnostic codes, never native stderr or prompt text. */
export function codexTextDiagnostic(error: unknown): string {
  const nativeMessage = String(error ?? "");
  if (/^(?:Error:\s*)?Failed to parse item:/u.test(nativeMessage)) return "UNKNOWN";
  if (/^(?:Error:\s*)?Codex Exec exited with signal\b/u.test(nativeMessage)) return "INTERRUPTED";
  const record = error && typeof error === "object" ? error as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown } : {};
  const message = [nativeMessage, record.code, record.message,
    ...[record.status, record.statusCode].filter(value => typeof value === "number").map(value => `HTTP ${value}`)]
    .filter(value => typeof value === "string").join(" ");
  if (/\b(?:HTTP|status(?:[ _-]?code)?)\s*[:=]?\s*(?:401|403)\b|unauthori[sz]ed|forbidden|authentication[ _-]?(?:failed|required)|not_authenticated|invalid[ _-]?(?:api[ _-]?)?key|invalid[ _-]?(?:auth[ _-]?)?token|access[ _-]?denied/iu.test(message)) return "AUTHENTICATION";
  if (/insufficient[ _-]?quota|quota[ _-]?(?:exceeded|exhausted)|usage_limit_reached|(?:usage|weekly|monthly)[ _-]?limit[ _-]?(?:reached|exceeded)|(?:hit|reached|exceeded)[^\n]{0,40}(?:usage|weekly|monthly)[ _-]?limit|billing[ _-]?(?:hard[ _-]?)?limit|credits?[ _-]?exhausted|account[ _-]?deactivated/iu.test(message)) return "QUOTA";
  if (/invalid_json_schema|unsupported_model|model_not_found|not supported when using Codex|CONFIGURATION_INVALID|CODEX_RUNTIME_UNAVAILABLE|context[ _-]?length|\b400\b/iu.test(message)) return "CONFIGURATION";
  if (/abort|cancelled|canceled|timed?[ _-]?out|timeout/iu.test(message)) return "INTERRUPTED";
  if (/^(?:Error:\s*)?Codex Exec exited with code (?!1:)[+-]?\d+:/u.test(nativeMessage)) return "UNKNOWN";
  if (/\b429\b|\btoo[\s_-]*many[\s_-]*requests\b/iu.test(message)) return "HTTP_429";
  if (/\b(?:500|502|503|504)\b/iu.test(message)) return "UPSTREAM_UNAVAILABLE";
  if (/^(?:Error:\s*)?Codex Exec exited with code 1:\s*$/iu.test(String(error ?? "").trim())) return "NATIVE_EXIT_FAILED";
  return "UNKNOWN";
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
  let terminalError: unknown, streamError: unknown, executionError: unknown;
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
        failed = true; terminalError = event.error.message; diagnostic.terminalCode = observeError(terminalError);
      } else if (event.type === "error") {
        const code = observeError(event.message);
        if (codexTextReconnectNotice(event.message)) {
          if (!diagnostic.reconnectCodes.includes(code)) diagnostic.reconnectCodes.push(code);
        } else { streamError = event.message; }
      } else if (["item.started", "item.updated", "item.completed"].includes(event.type) && "item" in event) {
        const item = event.item, key = `${item.type}:${item.id}`;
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
  const rejection = [terminalError, streamError, executionError].filter(value => value !== undefined
    && ["AUTHENTICATION", "QUOTA", "CONFIGURATION"].includes(codexTextDiagnostic(value))).at(-1);
  const error = rejection ?? terminalError ?? streamError ?? executionError;
  const finalCode = error === undefined ? null : codexTextDiagnostic(error);
  diagnostic.rateLimited = finalCode === "HTTP_429" && blockingDiagnostics.size === 0;
  diagnostic.status = signal.aborted ? "aborted" : completed && !failed && error === undefined ? "succeeded"
    : error !== undefined || failed ? "failed" : "incomplete";
  diagnostic.retryEligible = diagnostic.status === "failed" && !!diagnostic.threadId && !completed
    && nativeExitObserved && (failed || nativeFailedWithRateLimit) && startedTurns === 1
    && diagnostic.noOutput && diagnostic.unknownEvents === 0 && diagnostic.rateLimited;
  return { diagnostic, response, usage, error };
}
