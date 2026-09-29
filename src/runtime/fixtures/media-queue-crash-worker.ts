// Real business queue executor, restricted to the isolated integration-test DB.
if (!process.env.KERNEL_DATA_DIR?.includes("starforge-media-queue-"))
  throw new Error("queue crash fixture requires isolated test data");
process.on("message", message => { if (message === "crash") process.exit(77); });
const { tickAssemblyRender } = await import("../../assembly/assembly.ts");
const { tickAssemblySubtitleRender } = await import("../../assembly/subtitles.ts");
const { tickRecapRender } = await import("../../assembly/recap.ts");
const { tickManualVideoEdits } = await import("../../shots/manual-video-edit.ts");
const ticks: Record<string, () => Promise<unknown>> = { "assembly-render": tickAssemblyRender,
  "subtitle-render": tickAssemblySubtitleRender, "recap-render": tickRecapRender, "manual-video-edit": tickManualVideoEdits };
const tick = ticks[process.argv[2]];
if (!tick) throw new Error("invalid queue kind");
await tick();
process.exit(0);
