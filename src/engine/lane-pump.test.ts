import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createLanePump } from "./lane-pump.ts";

test("dispatch yields between lanes, bounds concurrency and ignores overlapping pumps", async () => {
  const pending: Array<() => void> = [];
  const calls: string[] = [];
  let yields = 0;
  const pump = createLanePump({ lanes: ["a", "b"], limit: () => 2,
    dispatch: lane => { calls.push(lane); return new Promise<void>(resolve => pending.push(resolve)); },
    yieldTurn: async () => { yields++; if (yields === 1) await pump(); },
    onError: (_, error) => { throw error; },
  });
  await pump();
  assert.deepEqual(calls, ["a", "b", "a", "b"]);
  assert.equal(yields, 4);
  await pump();
  assert.equal(calls.length, 4);
  pending.forEach(resolve => resolve());
  await new Promise<void>(resolve => setImmediate(resolve));
  await pump();
  assert.deepEqual(calls.slice(4), ["a", "b", "a", "b"]);
  pending.forEach(resolve => resolve());
});

test("event loop can process callbacks while many admissions occur", async () => {
  let calls = 0, observedAt = 0;
  const pump = createLanePump({ lanes: [0, 1, 2, 3], limit: () => 4,
    dispatch: async () => { calls++; const end = Date.now() + 3; while (Date.now() < end) {} },
    onError: (_, error) => { throw error; },
  });
  const completion = pump();
  setImmediate(() => { observedAt = calls; });
  await completion;
  assert.ok(observedAt > 0 && observedAt < 16);
  assert.equal(calls, 16);
});
