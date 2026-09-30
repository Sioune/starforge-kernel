import { createInterface } from "node:readline";
import { readFileSync, appendFileSync } from "node:fs";
const [fixturePath, logPath] = process.argv.slice(2);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  appendFileSync(logPath, `${request.method}\n`);
  if (request.method === "initialize") process.stdout.write(`${JSON.stringify({ id: request.id, result: { userAgent: "isolated-test" } })}\n`);
  else if (request.method === "initialized") return;
  else if (request.method === "thread/read") {
    if (fixture.hang) return;
    process.stdout.write(`${JSON.stringify({ id: request.id, ...fixture })}\n`);
  } else throw new Error("READ_ONLY_PROTOCOL_VIOLATION");
});
