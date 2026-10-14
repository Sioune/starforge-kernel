import process from "node:process";
import { ensureApiProcessPriority } from "../src/runtime/api-process-priority.ts";

process.env.NODE_ENV ??= "production";
process.env.KERNEL_SERVE_WEB ??= "1";
ensureApiProcessPriority();

await import("../src/server.ts");
