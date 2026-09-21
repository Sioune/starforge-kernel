import assert from "node:assert/strict";
import test from "node:test";
import {
  isBackgroundAutomationEnabled,
  isDistributionAutomationEnabled,
  isJimengAutoTakeoverEnabled,
  localKernelApiBaseUrl,
} from "./runtime.ts";

test("runtime flags preserve defaults and respect safety gates", () => {
  assert.equal(isBackgroundAutomationEnabled({}), true);
  assert.equal(isDistributionAutomationEnabled({}), false);
  assert.equal(isJimengAutoTakeoverEnabled({}), false);

  const auditMode = {
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
    KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "1",
    KERNEL_JIMENG_AUTO_TAKEOVER: "1",
  };
  assert.equal(isBackgroundAutomationEnabled(auditMode), false);
  assert.equal(isDistributionAutomationEnabled(auditMode), false);
  assert.equal(isJimengAutoTakeoverEnabled(auditMode), false);

  const generationOnly = {
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "1",
    KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0",
    KERNEL_JIMENG_AUTO_TAKEOVER: "1",
  };
  assert.equal(isBackgroundAutomationEnabled(generationOnly), true);
  assert.equal(isDistributionAutomationEnabled(generationOnly), false);
  assert.equal(isJimengAutoTakeoverEnabled(generationOnly), true);
});

test("local callback base follows the active service port", () => {
  assert.equal(localKernelApiBaseUrl({}), "http://127.0.0.1:8787");
  assert.equal(localKernelApiBaseUrl({ PORT: "8788" }), "http://127.0.0.1:8788");
  assert.equal(localKernelApiBaseUrl({ PORT: "invalid" }), "http://127.0.0.1:8787");
  assert.equal(
    localKernelApiBaseUrl({ PORT: "8788", KERNEL_INTERNAL_API_BASE_URL: "https://kernel.example.test/path/" }),
    "https://kernel.example.test",
  );
});
