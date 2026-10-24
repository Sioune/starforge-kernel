import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startNodeAgentCli } from "./client.ts";

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (invokedDirectly()) {
  startNodeAgentCli().then((code) => {
    process.exitCode = code;
  }, () => {
    process.exitCode = 1;
  });
}
