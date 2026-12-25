import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const subpaths = [
  "operations",
  "inspection",
  "browser",
  "session",
  "install",
  "watchdog",
  "playwright",
  "mcp",
  "local",
  "document-backend",
  "server",
  "next",
  "telemetry",
  "lua",
  "import-layer",
  "preview",
  "ink-audit",
];

for (const name of subpaths) {
  writeFileSync(
    path.join(root, `${name}.js`),
    `"use strict";\nmodule.exports = require("./dist/${name}.js");\n`
  );
  writeFileSync(
    path.join(root, `${name}.d.ts`),
    `export * from "./dist/${name}";\n`
  );
}
