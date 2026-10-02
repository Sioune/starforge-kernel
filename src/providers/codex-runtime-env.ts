/** A service started by Task Scheduler does not inherit Windows browser proxy
 * settings. Scope an explicitly configured, verified proxy to Codex children. */
export function codexRuntimeEnv(env = process.env): Record<string, string> | undefined {
  const configured = env.KERNEL_CODEX_PROXY_URL?.trim();
  if (!configured) return undefined;
  let proxy: URL;
  try { proxy = new URL(configured); } catch { throw new Error("CODEX_PROXY_CONFIGURATION_INVALID: Codex 代理必须是完整 HTTP(S) URL"); }
  if (!["http:", "https:"].includes(proxy.protocol) || !proxy.hostname || proxy.pathname !== "/" || proxy.search || proxy.hash)
    throw new Error("CODEX_PROXY_CONFIGURATION_INVALID: Codex 代理必须是 HTTP(S) 代理地址");
  const child = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const local = ["localhost", "127.0.0.1", "::1"];
  const noProxy = [...new Set([...(env.NO_PROXY ?? env.no_proxy ?? "").split(",").map(value => value.trim()).filter(Boolean), ...local])].join(",");
  return { ...child, HTTP_PROXY: configured, HTTPS_PROXY: configured, http_proxy: configured, https_proxy: configured,
    NO_PROXY: noProxy, no_proxy: noProxy };
}

/** The PowerShell wrapper and its Codex descendants must share the same proxy
 * policy as SDK calls. Otherwise Windows repeatedly reprovisions the shared
 * offline sandbox between an empty port set and the configured proxy port. */
export function jimengControllerEnv(kind: "codex-agent" | "deepseek-compatible", env = process.env) {
  return kind === "codex-agent" ? codexRuntimeEnv(env) : undefined;
}
