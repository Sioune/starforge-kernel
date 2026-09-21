import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const serverSource = readFileSync(resolve(root, "src/api.ts"), "utf8");
const clientSource = readFileSync(resolve(root, "web/src/api.ts"), "utf8");

const serverRoutes = [...serverSource.matchAll(/api\.(?:get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)]
  .map((match) => `/api${match[1]}`);
const clientRoutes = [...clientSource.matchAll(/([`"])(\/api(?:\/[^`"]*)?)\1/g)]
  .map((match) => match[2]
    .replace(/\$\{[^}]+\}/g, ":value")
    .replace(/(?<!\/):value/g, "")
    .split("?", 1)[0])
  .filter((path) => !path.includes("${"));

function routeMatches(clientPath, serverPath) {
  const client = clientPath.split("/").filter(Boolean);
  const server = serverPath.split("/").filter(Boolean);
  return client.length === server.length && client.every((segment, index) => (
    segment.startsWith(":") || server[index].startsWith(":") || segment === server[index]
  ));
}

const missing = [...new Set(clientRoutes)]
  .filter((clientPath) => !serverRoutes.some((serverPath) => routeMatches(clientPath, serverPath)))
  .sort();

if (missing.length > 0) {
  console.error("Frontend/API contract audit failed; no server route matches:\n" + missing.map((path) => `- ${path}`).join("\n"));
  process.exit(1);
}
console.log(`Frontend/API contract audit passed (${new Set(clientRoutes).size} client paths, ${serverRoutes.length} server routes).`);
