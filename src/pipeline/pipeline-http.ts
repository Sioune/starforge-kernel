/**
 * Local pipeline calls wait on this process for up to 15 minutes, but Node's
 * global fetch still uses undici's 300s headers and body timeouts. The built-in
 * undici module specifier is not loadable (ERR_UNKNOWN_BUILTIN_MODULE) even
 * when process.versions.undici is set. The installed undici package is.
 * Injected test fetches stay in front and do not receive a dispatcher.
 */

const agents = new Map<number, Promise<import("undici").Agent>>();

export function pipelineHttpDispatcherOptions(timeoutMs: number): { headersTimeout: number; bodyTimeout: number } {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new TypeError("pipeline HTTP timeout must be a positive number");
  const timeout = Math.floor(timeoutMs);
  return { headersTimeout: timeout, bodyTimeout: timeout };
}

function isNodeBuiltinFetch(fetchImpl: typeof fetch): boolean {
  try {
    return Function.prototype.toString.call(fetchImpl).includes("internal/deps/undici/undici");
  } catch {
    return false;
  }
}

async function dispatcherFor(timeoutMs: number): Promise<import("undici").Agent> {
  const { headersTimeout, bodyTimeout } = pipelineHttpDispatcherOptions(timeoutMs);
  let pending = agents.get(headersTimeout);
  if (!pending) {
    pending = import("undici").then(({ Agent }) => new Agent({ headersTimeout, bodyTimeout })).catch((error: unknown) => {
      agents.delete(headersTimeout);
      throw error;
    });
    agents.set(headersTimeout, pending);
  }
  return pending;
}

export async function closePipelineHttpAgents(): Promise<void> {
  const pending = [...agents.values()];
  agents.clear();
  const opened = await Promise.all(pending);
  await Promise.all(opened.map(agent => agent.close()));
}

export async function pipelineHttp(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; timeoutMs: number },
): Promise<Response> {
  const { headersTimeout } = pipelineHttpDispatcherOptions(init.timeoutMs);
  const request = {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(headersTimeout),
  };
  const fetchImpl = globalThis.fetch;
  if (!isNodeBuiltinFetch(fetchImpl)) return fetchImpl(url, request);
  const { fetch: undiciFetch } = await import("undici");
  return await undiciFetch(url, { ...request, dispatcher: await dispatcherFor(headersTimeout) }) as unknown as Response;
}

export function pipelineHttpTimedOut(error: unknown): boolean {
  if (error instanceof Error && /TimeoutError|AbortError/u.test(error.name)) return true;
  const seen = new Set<unknown>();
  let current: unknown = error instanceof Error ? error.cause : undefined;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const name = current instanceof Error ? current.name : "";
    if (name === "HeadersTimeoutError" || name === "BodyTimeoutError" || name === "TimeoutError" || name === "AbortError") return true;
    const code = (current as { code?: unknown }).code;
    if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
