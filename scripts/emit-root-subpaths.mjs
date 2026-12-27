import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const subpaths = [
  "operations",
  "inspection",
  "browser",
  "document-transport",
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

// Emit a dual-mode dist/browser.js that delegates to Node CJS modules in Node.js
// (preserving per-module coverage and stack traces) while acting as a standalone
// classic <script> bundle in browsers with no bundler or require() shim needed.
const stripSourceMap = (code) => code.replace(/\n?\/\/# sourceMappingURL=.*$/m, "");
const dtJs = stripSourceMap(readFileSync(path.join(root, "dist/document-transport.js"), "utf8"));
const biJs = stripSourceMap(readFileSync(path.join(root, "dist/browser-iframe.js"), "utf8"));
const dualBrowserJs = `"use strict";
if (typeof module === "object" && module && typeof require === "function") {
  Object.assign(exports, require("./document-transport.js"), require("./browser-iframe.js"));
} else {
  (function (target) {
    var __dt = {};
    (function (exports) {
${dtJs}
    })(__dt);
    var __bi = {};
    (function (exports, require) {
${biJs}
    })(__bi, function (id) {
      if (id === "./document-transport") return __dt;
      throw new Error("Unsupported browser module require: " + id);
    });
    Object.assign(target, __dt, __bi);
  })(typeof exports !== "undefined" ? exports : (globalThis.bespritedBrowser = {}));
}
`;
writeFileSync(path.join(root, "dist/browser.js"), dualBrowserJs);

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
