import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const checks = [
  {
    file: "src/server.ts",
    forbidden: [
      /http:\/\/\$\{hostname\}:\$\{port\}/,
      /process\.env\.KERNEL_[A-Z_]+_POWERSHELL\s*\?\?\s*["']pwsh\.exe["']/,
    ],
  },
  {
    file: "src/runtime.ts",
    forbidden: [
      /KERNEL_DISTRIBUTION_AUTOMATION_ENABLED\s*!==\s*["']0["']/,
      /KERNEL_JIMENG_AUTO_TAKEOVER\s*!==\s*["']0["']/,
    ],
  },
  ...["scripts/seed-assets.mjs", "scripts/tunnel.mjs"].map((file) => ({
    file,
    forbidden: [/127\.0\.0\.1:8787/],
  })),
  ...["kuaishou", "xiaohongshu", "douyin", "bilibili"].flatMap((platform) => [
    {
      file: `scripts/${platform}-publisher.mjs`,
      forbidden: [/kernelApi\s*=.*127\.0\.0\.1:8787/],
    },
    {
      file: `scripts/run-${platform}-task.ps1`,
      forbidden: [/\$KernelApi\s*=\s*["']http:\/\/127\.0\.0\.1:8787/],
    },
  ]),
];

const sourceFiles = [
  "src/api.ts",
  "src/assembly/advisor.ts",
  "src/assembly/assembly.ts",
  "src/assembly/subtitles.ts",
  "src/engine/runner.ts",
  "src/providers/adapters/codex-image-agent.ts",
  "src/providers/adapters/jimeng-browser.ts",
  "src/providers/adapters/mock.ts",
  "src/providers/adapters/vidu-video.ts",
  "src/providers/adapters/volcengine-ark-video.ts",
  "src/reference-host.ts",
  "src/shots/keyframe-image-qc.ts",
  "src/shots/reference-packer.ts",
  "src/shots/video-identity-qc.ts",
];
for (const file of sourceFiles) {
  checks.push({
    file,
    forbidden: [
      /spawn(?:Sync)?\(\s*["']ffmpeg["']/,
      /spawn(?:Sync)?\(\s*["']ffprobe["']/,
      /process\.env\.PYTHON\s*\?\?/,
    ],
  });
}

const failures = [];
for (const check of checks) {
  const source = readFileSync(resolve(root, check.file), "utf8");
  for (const forbidden of check.forbidden) {
    if (forbidden.test(source)) failures.push(`${check.file}: ${forbidden}`);
  }
}

if (failures.length > 0) {
  console.error("Environment boundary audit failed:\n" + failures.map((item) => `- ${item}`).join("\n"));
  process.exit(1);
}
console.log("Environment boundary audit passed.");
