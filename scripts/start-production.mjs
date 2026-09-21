import process from "node:process";

process.env.NODE_ENV ??= "production";
process.env.KERNEL_SERVE_WEB ??= "1";

await import("../src/server.ts");
