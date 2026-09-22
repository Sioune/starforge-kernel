import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const source = readFileSync(join(root, "scripts", "douyin-publisher.mjs"), "utf8");

test("抖音提交后的只读核对窗口能覆盖作品入库延迟", () => {
  const match = source.match(/const deadline = Date\.now\(\) \+ \(afterSubmit \? (\d+)_(\d+) : (\d+)_(\d+)\);/u);
  assert.ok(match, "找不到抖音核对窗口配置");
  const afterSubmitMs = Number(`${match![1]}${match![2]}`);
  assert.ok(
    afterSubmitMs >= 300_000,
    `提交后只读核对窗口至少要有 5 分钟，当前只有 ${afterSubmitMs}ms；连续发布时作品入库会超过 2 分钟`,
  );
});

test("核对超时的提示给出可操作入口", () => {
  assert.match(source, /已在平台处理，核对状态/u, "超时提示必须告诉用户可以只读复核，而不是重新发布");
});
