import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateRetryLedger } from "./retry-ledger.ts";

const attempt = (targetId: string, attempts: number, updatedAt = "2026-10-01T00:00:00Z") => ({ targetId, attempts, updatedAt });

test("新方案已清除本镜旧次数，整集和兄弟镜头的旧副本不能复活它", () => {
  const old = attempt("shot-a", 3), other = attempt("shot-b", 2);
  assert.deepEqual(aggregateRetryLedger({ a: old, b: other }, [
    { shotId: "shot-a", attempts: { b: other } },
    { shotId: "shot-b", attempts: { a: old, b: other } },
  ]), { b: other });
});

test("本镜新方案实际失败一次，只统计一次，不沿用整集旧方案三次", () => {
  const current = attempt("shot-a", 1);
  assert.deepEqual(aggregateRetryLedger({ a: attempt("shot-a", 3) }, [
    { shotId: "shot-a", attempts: { a: current } },
  ]), { a: current });
});

test("不丢失未迁移镜头、总装和共享资产记录；合并共享资产不因旧副本减少次数", () => {
  const asset = attempt("asset-shared", 4), assembly = attempt("assembly", 2), unmigrated = attempt("shot-c", 3);
  const parent = { asset, assembly, c: unmigrated };
  const child = { shotId: "shot-a", attempts: { asset: attempt("asset-shared", 1), next: attempt("asset-new", 2) } };
  assert.deepEqual(aggregateRetryLedger(parent, [child]), { ...parent, next: child.attempts.next });
  assert.equal(parent.asset, asset, "聚合不得修改输入快照");
});

test("共享资产相同次数选择最新错误，重复汇总幂等", () => {
  const older = attempt("asset", 2), latest = attempt("asset", 2, "2026-10-01T01:00:00Z");
  const children = [{ shotId: "a", attempts: { asset: older } }, { shotId: "b", attempts: { asset: latest } }];
  const result = aggregateRetryLedger(undefined, children);
  assert.deepEqual(result, { asset: latest });
  assert.deepEqual(aggregateRetryLedger(result, children), result);
});
