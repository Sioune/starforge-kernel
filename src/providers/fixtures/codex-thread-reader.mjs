import { createInterface } from "node:readline";
import { readFileSync, appendFileSync } from "node:fs";
const [fixturePath, logPath] = process.argv.slice(2);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const thread = fixture?.result?.thread ?? {};
const turns = Array.isArray(thread.turns) ? thread.turns : [];
const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  appendFileSync(logPath, `${request.method}\n`);
  if (request.method === "initialize") write({ id: request.id, result: { userAgent: "isolated-test" } });
  else if (request.method === "initialized") return;
  else if (request.method === "thread/read") {
    if (fixture.hang) return;
    if (fixture.error) { write({ id: request.id, error: fixture.error }); return; }
    // 新协议：thread/read 只返回元数据，轮次由 thread/turns/list 分页返回。
    const { turns: _turns, ...meta } = thread;
    write({ id: request.id, result: { thread: meta } });
  } else if (request.method === "thread/turns/list") {
    if (fixture.hang) return;
    // turns/list 内联 items；没有 items 的轮次由 thread/items/list 补齐。
    write({ id: request.id, result: { data: turns.map(({ items: _items, ...turn }) => turn) } });
  } else if (request.method === "thread/items/list") {
    if (fixture.hang) return;
    const items = Array.isArray(turns[0]?.items) ? turns[0].items : [];
    write({ id: request.id, result: { data: items.map(item => ({ turnId: turns[0]?.id ?? "turn", item })) } });
  } else throw new Error("READ_ONLY_PROTOCOL_VIOLATION");
});
