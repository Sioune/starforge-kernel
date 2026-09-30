type QcReportShape = {
  ok: boolean;
  generatedAt: string;
  totalDurationMs: number;
  clipCount: number;
  missingShots: unknown[];
  issues: unknown[];
};

/** An empty persisted object means QC has not run for the current edit. */
export function hasAssemblyQcReport<T extends QcReportShape>(report: T | null | undefined): report is T {
  return Boolean(report && typeof report.ok === "boolean" && typeof report.generatedAt === "string"
    && Number.isFinite(report.totalDurationMs) && Number.isFinite(report.clipCount)
    && Array.isArray(report.missingShots) && Array.isArray(report.issues));
}
