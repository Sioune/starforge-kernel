/** Pure, fail-closed patch builder for the separately deployed browser automation project.
 * The release operator must back up that exact external script before applying this output.
 * Never writes files or calls the platform; unknown source versions are deliberately rejected. */
export function patchJimengSubmissionGuards(source: string): string {
  if (source.includes("STARFORGE_SUBMISSION_GUARD_V1")) return source;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  let text = source.replace(/\r\n/gu, "\n");
  const replaceOnce = (before: string, after: string) => {
    if (text.split(before).length !== 2) throw new Error("外部即梦脚本版本不匹配；停止自动打补丁，请人工核对，不得覆盖原脚本");
    text = text.replace(before, after);
  };
  replaceOnce("async function main() {", `// STARFORGE_SUBMISSION_GUARD_V1: committed platform work may only be inspected/collected.
function hasPersistedSubmission(task) {
  return Boolean(task.submittedAt || ["submitted", "awaiting_collection", "collecting_result", "completed"].includes(task.state)
    || ["submitted", "conversation_renamed", "result_watch_installed", "result_detected", "result_collected"].includes(task.automation?.checkpoint));
}
function assertUnsubmittedTask(task) {
  if (hasPersistedSubmission(task)) throw new Error("JIMENG_ALREADY_SUBMITTED: 原任务已有提交标记，只允许 watch/回收，禁止再次准备、上传或付费提交");
  if (["completed", "failed", "cancelled", "paused", "awaiting_manual"].includes(task.state)) throw new Error("JIMENG_TASK_NOT_ACTIVE: 原任务已终止或等待人工，禁止继续准备/提交");
}
async function main() {`);
  replaceOnce("  const task = await getTask(kernelApi, jobId);", `  const task = await getTask(kernelApi, jobId);
  if (!["inspect", "watch", "recover-submitted"].includes(command)) assertUnsubmittedTask(task);`);
  replaceOnce("      await submit.click();", `      // Re-read at the paid side-effect boundary; an older local task snapshot is not authority.
      assertUnsubmittedTask(await getTask(kernelApi, jobId));
      await submit.click();`);
  // The confirmation can be the actual paid effect. Re-check before it as well.
  replaceOnce("      if (await confirmation.count()) await confirmation.click();", `      if (await confirmation.count()) {
        assertUnsubmittedTask(await getTask(kernelApi, jobId));
        await confirmation.click();
      }`);
  return newline === "\r\n" ? text.replace(/\n/gu, "\r\n") : text;
}
