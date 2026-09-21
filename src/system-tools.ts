import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { RuntimeEnvironment } from "./runtime.ts";

export type SystemTool = "powershell" | "ffmpeg" | "ffprobe" | "python";

const TOOL_ENV_KEYS: Record<SystemTool, string> = {
  powershell: "KERNEL_POWERSHELL_PATH",
  ffmpeg: "KERNEL_FFMPEG_PATH",
  ffprobe: "KERNEL_FFPROBE_PATH",
  python: "KERNEL_PYTHON_PATH",
};

const TOOL_DEFAULTS: Record<SystemTool, string> = {
  powershell: "pwsh.exe",
  ffmpeg: "ffmpeg",
  ffprobe: "ffprobe",
  python: process.platform === "win32" ? "python.exe" : "python3",
};

const TOOL_VERSION_ARGS: Record<SystemTool, string[]> = {
  powershell: ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"],
  ffmpeg: ["-version"],
  ffprobe: ["-version"],
  python: ["--version"],
};

/** Resolve every external executable through one environment-aware boundary. */
export function systemToolExecutable(
  tool: SystemTool,
  env: RuntimeEnvironment = process.env,
): string {
  return env[TOOL_ENV_KEYS[tool]]?.trim() || TOOL_DEFAULTS[tool];
}

/** Platform workers may override PowerShell individually, then fall back globally. */
export function powershellExecutable(
  specificEnvKey?: string,
  env: RuntimeEnvironment = process.env,
): string {
  return (specificEnvKey ? env[specificEnvKey]?.trim() : "")
    || systemToolExecutable("powershell", env);
}

export const FFMPEG_EXECUTABLE = systemToolExecutable("ffmpeg");
export const FFPROBE_EXECUTABLE = systemToolExecutable("ffprobe");
export const PYTHON_EXECUTABLE = systemToolExecutable("python");

export type SystemToolDiagnostic = {
  executable: string;
  configured: boolean;
  absolute: boolean;
  available: boolean;
  version?: string;
  error?: string;
};

export function inspectSystemTools(
  env: RuntimeEnvironment = process.env,
): Record<SystemTool, SystemToolDiagnostic> {
  return Object.fromEntries((Object.keys(TOOL_DEFAULTS) as SystemTool[]).map((tool) => {
    const executable = systemToolExecutable(tool, env);
    const result = spawnSync(executable, TOOL_VERSION_ARGS[tool], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    const output = String(result.stdout || result.stderr || "").trim().split(/\r?\n/, 1)[0];
    const diagnostic: SystemToolDiagnostic = {
      executable,
      configured: Boolean(env[TOOL_ENV_KEYS[tool]]?.trim()),
      absolute: isAbsolute(executable),
      available: !result.error && result.status === 0,
      ...(output ? { version: output.slice(0, 200) } : {}),
      ...(result.error ? { error: result.error.message } : result.status === 0
        ? {}
        : { error: `exit ${String(result.status)}: ${output || "no output"}` }),
    };
    return [tool, diagnostic];
  })) as Record<SystemTool, SystemToolDiagnostic>;
}
