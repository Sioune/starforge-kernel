import assert from "node:assert/strict";
import test from "node:test";
import { powershellExecutable, systemToolExecutable } from "./system-tools.ts";

test("system tools use centralized environment overrides", () => {
  const env = {
    KERNEL_POWERSHELL_PATH: "C:\\Tools\\pwsh.exe",
    KERNEL_FFMPEG_PATH: "C:\\Tools\\ffmpeg.exe",
    KERNEL_FFPROBE_PATH: "C:\\Tools\\ffprobe.exe",
    KERNEL_PYTHON_PATH: "C:\\Tools\\python.exe",
  };
  assert.equal(systemToolExecutable("powershell", env), env.KERNEL_POWERSHELL_PATH);
  assert.equal(systemToolExecutable("ffmpeg", env), env.KERNEL_FFMPEG_PATH);
  assert.equal(systemToolExecutable("ffprobe", env), env.KERNEL_FFPROBE_PATH);
  assert.equal(systemToolExecutable("python", env), env.KERNEL_PYTHON_PATH);
});

test("platform PowerShell override wins, then falls back to the global path", () => {
  const env = {
    KERNEL_POWERSHELL_PATH: "C:\\Tools\\global-pwsh.exe",
    KERNEL_JIMENG_POWERSHELL: "C:\\Tools\\jimeng-pwsh.exe",
  };
  assert.equal(powershellExecutable("KERNEL_JIMENG_POWERSHELL", env), env.KERNEL_JIMENG_POWERSHELL);
  assert.equal(powershellExecutable("KERNEL_DOUYIN_POWERSHELL", env), env.KERNEL_POWERSHELL_PATH);
});
