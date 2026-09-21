export type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

export function isBackgroundAutomationEnabled(env: RuntimeEnvironment = process.env): boolean {
  return env.KERNEL_BACKGROUND_AUTOMATION_ENABLED !== "0";
}

export function isDistributionAutomationEnabled(env: RuntimeEnvironment = process.env): boolean {
  // External browser publishing is opt-in. An omitted variable must never make a
  // developer process compete with production browser profiles or publish work.
  return isBackgroundAutomationEnabled(env) && env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED === "1";
}

export function isJimengAutoTakeoverEnabled(env: RuntimeEnvironment = process.env): boolean {
  // Jimeng takeover controls a real browser and can submit paid generation.
  // Require an explicit enable flag in every environment.
  return isBackgroundAutomationEnabled(env) && env.KERNEL_JIMENG_AUTO_TAKEOVER === "1";
}

/**
 * 即梦页面和本机接管脚本回写结果时使用的内核地址。
 *
 * 默认始终走本机回环地址，端口跟随当前服务的 PORT；这样开发 8787 与生产
 * 8788 不会互相串写。需要经反向代理回调时可显式覆盖完整 origin。
 */
export function localKernelApiBaseUrl(env: RuntimeEnvironment = process.env): string {
  const configured = env.KERNEL_INTERNAL_API_BASE_URL?.trim();
  if (configured) {
    const parsed = new URL(configured);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("KERNEL_INTERNAL_API_BASE_URL 只支持 http/https 地址");
    }
    return parsed.origin;
  }

  const candidate = Number(env.PORT ?? 8787);
  const port = Number.isInteger(candidate) && candidate >= 1 && candidate <= 65_535 ? candidate : 8787;
  return `http://127.0.0.1:${port}`;
}
