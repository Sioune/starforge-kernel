import type { ProviderAdapter } from "../types.ts";
import { deepseekChatAdapter } from "./deepseek-chat.ts";
import { gptsApiImageAdapter } from "./gptsapi-image.ts";
import { imageOpenAiCompatibleAdapter } from "./image-openai-compatible.ts";
import { volcengineArkVideoAdapter } from "./volcengine-ark-video.ts";
import { mockImageAdapter, mockTextAdapter, mockVideoAdapter } from "./mock.ts";
import { codexAgentAdapter } from "./codex-agent.ts";
import { codexImageAgentAdapter } from "./codex-image-agent.ts";
import { antigravityAgentAdapter, antigravityImageAgentAdapter } from "./antigravity-agent.ts";
import { geminiAppImageAgentAdapter } from "./gemini-app-image-agent.ts";
import { jimengBrowserAdapter } from "./jimeng-browser.ts";
import { dreaminaCanvasCliAdapter } from "./dreamina-canvas-cli.ts";
import { viduVideoAdapter } from "./vidu-video.ts";

/**
 * 适配器注册表：只登记"怎么调"。
 * 新增一家供应商，若接入方式与已有适配器同形状（如又一个 OpenAI 兼容中转），
 * 只需在 profile 里加一条组合，不必动这里。
 */
const adapters: ProviderAdapter[] = [
  deepseekChatAdapter,
  codexAgentAdapter,
  codexImageAgentAdapter,
  antigravityAgentAdapter,
  antigravityImageAgentAdapter,
  geminiAppImageAgentAdapter,
  imageOpenAiCompatibleAdapter,
  gptsApiImageAdapter,
  volcengineArkVideoAdapter,
  viduVideoAdapter,
  jimengBrowserAdapter,
  dreaminaCanvasCliAdapter,
  mockTextAdapter,
  mockImageAdapter,
  mockVideoAdapter,
];

const byId = new Map(adapters.map((a) => [a.id, a]));

export function getAdapter(id: string): ProviderAdapter | undefined {
  return byId.get(id);
}

export function listAdapters(): ProviderAdapter[] {
  return [...adapters];
}

/** 校验一条组合与它的适配器是否自洽 */
export function validateProfile(
  profile: {
    adapter: string;
    capability: string;
    transfer: { dataClasses: string[]; payloadShape: string };
    secretRef?: string;
    config: Record<string, unknown>;
  },
  options: { secretConfigured?: boolean } = {},
): { ok: boolean; problems: string[] } {
  const adapter = byId.get(profile.adapter);
  if (!adapter) return { ok: false, problems: [`未知适配器 ${profile.adapter}`] };
  const problems = [...adapter.validate(profile as never)];
  if (adapter.capability !== profile.capability) {
    problems.push(`适配器 ${adapter.id} 属于 ${adapter.capability}，与组合声明 ${profile.capability} 不符`);
  }
  // 声明了 secretRef 但没有可用密钥时视为未配置。
  // 必须在选型阶段生效，否则会拿着空密钥去打真实供应商。
  // 密钥可以来自界面填写（存本地库）或环境变量，由调用方判定后传入。
  const secretConfigured =
    options.secretConfigured ??
    (profile.secretRef ? Boolean(process.env[profile.secretRef]?.trim()) : true);
  if (profile.secretRef && !secretConfigured) {
    problems.push(`密钥未配置（请在组合里填写密钥）`);
  }
  // 模板占位地址视为未配置，避免拿着示例地址去发真实请求
  for (const [key, value] of Object.entries(profile.config ?? {})) {
    if (typeof value === "string" && value.includes("REPLACE-ME")) {
      problems.push(`config.${key} 仍是占位值，请改成真实地址`);
    }
  }
  return { ok: problems.length === 0, problems };
}

export { adapters };
/** 取某适配器声明给界面用的配置项 */
export function adapterConfigFields(adapterId: string) {
  return byId.get(adapterId)?.configFields ?? [];
}
