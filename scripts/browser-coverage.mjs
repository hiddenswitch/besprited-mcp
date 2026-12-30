#!/usr/bin/env node
/**
 * Measures true Chromium V8 JS coverage for browser-executed Besprited scripts
 * (`dist/browser.js` and `dist/checkpoint.js`) using Playwright's CDP coverage API
 * against a live shared Besprited WASM editor workspace.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const { localBackend } = require("../dist/index.js");
const { createCheckpointUploader } = require("../dist/checkpoint.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

function resolveWebDir() {
  const candidates = [
    process.env.BESPRITED_DIR,
    path.resolve(pkgRoot, "../.r74/wasm-synced/build/web/bin"),
    path.resolve(pkgRoot, "../.r74/v072/build/web/bin"),
    path.join(pkgRoot, ".local-runtime/web"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "besprited.wasm"))) return dir;
  }
  throw new Error("Cannot find Besprited web bundle (set BESPRITED_DIR).");
}

function summarizeV8Entry(entry) {
  const source = entry.source || "";
  const totalBytes = source.length;
  // V8 ScriptCoverage ranges are nested: outer script range has count=1 while
  // unexecuted inner functions/blocks have count=0. Sort outer-before-inner and
  // overwrite so inner zero-count ranges accurately carve out uncovered code.
  const allRanges = [];
  for (const fn of entry.functions) {
    for (const range of fn.ranges) {
      allRanges.push(range);
    }
  }
  allRanges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const covered = new Uint8Array(totalBytes);
  for (const range of allRanges) {
    const start = Math.max(0, Math.min(totalBytes, range.startOffset));
    const end = Math.max(start, Math.min(totalBytes, range.endOffset));
    covered.fill(range.count > 0 ? 1 : 0, start, end);
  }
  let coveredBytes = 0;
  for (let i = 0; i < totalBytes; i++) coveredBytes += covered[i];

  const lines = source.split("\n");
  let offset = 0;
  let totalNonEmptyLines = 0;
  let coveredLines = 0;
  for (const line of lines) {
    const start = offset;
    const end = offset + line.length;
    offset = end + 1;
    if (!line.trim()) continue;
    totalNonEmptyLines++;
    for (let i = start; i < end; i++) {
      if (covered[i]) {
        coveredLines++;
        break;
      }
    }
  }
  return {
    url: entry.url,
    bytes: { covered: coveredBytes, total: totalBytes, pct: totalBytes ? (coveredBytes / totalBytes) * 100 : 0 },
    lines: {
      covered: coveredLines,
      total: totalNonEmptyLines,
      pct: totalNonEmptyLines ? (coveredLines / totalNonEmptyLines) * 100 : 0,
    },
  };
}

async function main() {
  const webDir = resolveWebDir();
  process.env.BESPRITED_DIR = webDir;
    const workerCandidate =
      fs.existsSync(path.resolve(pkgRoot, "../.r74/cpp-coverage/bin/besprited-document-server"))
        ? path.resolve(pkgRoot, "../.r74/cpp-coverage/bin/besprited-document-server")
        : path.join(pkgRoot, ".local-runtime/besprited-document-server");
    if (!process.env.BESPRITED_WORKER && fs.existsSync(workerCandidate)) {
      process.env.BESPRITED_WORKER = workerCandidate;
    }
  const rootCandidate = path.resolve(pkgRoot, "../Besprited");
  if (!process.env.BESPRITED_ROOT && fs.existsSync(path.join(rootCandidate, "server/managed.py"))) {
    process.env.BESPRITED_ROOT = rootCandidate;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-browser-cov-"));
  process.env.BESPRITED_STATE_DIR = path.join(tmpDir, "state");
  process.env.BESPRITED_IDLE_SECONDS = "6";

  const a = localBackend();
  const b = localBackend();
  let checkpointCalls = 0;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname === "/__checkpoint" && req.method === "POST") {
      checkpointCalls++;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ revision: checkpointCalls }));
      });
      return;
    }
    if (pathname === "/__poll" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.setHeader("Content-Type", "application/json");
        if (body.kind === "open") {
          res.end(JSON.stringify({ session: "browser-poll-1" }));
        } else if (body.kind === "poll") {
          res.end(JSON.stringify({ command: null }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
      return;
    }
    if (pathname === "/") {
      res.setHeader("Content-Type", "text/html");
      res.end(
        `<style>*{margin:0;border:none}iframe{width:100%;height:100%}</style>
         <script>
           var __mods = { "./document-transport": {} };
           var exports = __mods["./document-transport"];
           function require(id) {
             if (__mods[id]) return __mods[id];
             throw new Error("Unexpected require: " + id);
           }
         </script>
         <script src="/document-transport.js"></script>
         <script>exports = Object.assign({}, __mods["./document-transport"]);</script>
         <script src="/browser-iframe.js"></script>
         <script src="/checkpoint.js"></script>
         <iframe id="ws" src="/besprited.html?chrome=minimal"></iframe>
         <iframe id="single" style="display:none" src="/besprited.html?chrome=minimal"></iframe>
         <iframe id="inproc" style="display:none" src="/besprited.html?chrome=minimal"></iframe>`
      );
      return;
    }
    const map = {
      "/document-transport.js": { file: path.join(pkgRoot, "dist/document-transport.js"), ct: "application/javascript" },
      "/browser-iframe.js": { file: path.join(pkgRoot, "dist/browser-iframe.js"), ct: "application/javascript" },
      "/browser.js": { file: path.join(pkgRoot, "dist/browser.js"), ct: "application/javascript" },
      "/checkpoint.js": { file: path.join(pkgRoot, "dist/checkpoint.js"), ct: "application/javascript" },
      "/besprited.html": { file: path.join(webDir, "besprited.html"), ct: "text/html" },
      "/besprited.js": { file: path.join(webDir, "besprited.js"), ct: "application/javascript" },
      "/besprited.wasm": { file: path.join(webDir, "besprited.wasm"), ct: "application/wasm" },
      "/besprited.data": { file: path.join(webDir, "besprited.data"), ct: "application/octet-stream" },
    };
    const hit = map[pathname];
    if (!hit) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.setHeader("Content-Type", hit.ct);
    fs.createReadStream(hit.file).pipe(res);
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    await a.createFile(path.join(tmpDir, "Primary.aseprite"), 256, 192);
    await b.createFile(path.join(tmpDir, "Secondary.aseprite"), 256, 192);
    const gA = await a.connectWidget({});
    const gB = await b.connectWidget({});
    const epA = { url: gA.backend.replace("http", "ws") + gA.wsPath, document: gA.document, token: gA.token };
    const epB = { url: gB.backend.replace("http", "ws") + gB.wsPath, document: gB.document, token: gB.token };

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
      args: ["--use-angle=swiftshader", "--enable-webgl"],
    });
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (err) => console.error("[pageerror]", err));
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error("[console.error]", msg.text());
    });

    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await page.goto(origin);

    // Drive browser.js shared workspace: connect, pan/zoom, presence, encrypted drafts, open 2nd tab, chrome full/minimal, paint, save, remote MCP sync, revert, AND Replay mode!
    await page.evaluate(async (ep) => {
      window.saves = [];
      window.changes = [];
      window.replayStates = [];
      window.draftEvents = [];
      window.presenceEvents = [];
      window.frame = document.querySelector("#ws");
      window.ws = await exports.connectSharedWorkspaceIframe(window.frame, ep, {
        name: "Primary.aseprite",
        onDocumentSaved: (e) => window.saves.push(e),
        onActiveDocumentChange: (t) => window.changes.push(t.name),
        onReplayStateChange: (s) => window.replayStates.push(s.state),
        onDraft: (d, _discard, persisted, doc) => window.draftEvents.push({ id: d.id, persisted, doc }),
        onPresence: (peers, doc) => window.presenceEvents.push({ count: peers.length, doc }),
      });
      await window.ws.sendPresence({ layer: 0, frame: 0, cursor: [10, 12], tool: "pencil" });
      if (!window.ws.listPresence().some((p) => p.tool === "pencil")) {
        throw new Error("Expected live presence update in workspace");
      }
    }, epA);

    await page.mouse.move(550, 380);
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(150);
    await page.evaluate((ep) => window.ws.openDocumentTab(ep, { name: "Secondary.aseprite", activate: false }), epB);
    await page.evaluate(() => window.ws.setChrome("full"));
    await page.mouse.click(550, 380);
    await page.waitForFunction(() => window.ws.listDocumentTabs()[0].revision >= 1);
    await page.evaluate(() => window.ws.saveActiveDocument());
    await page.mouse.click(390, 42);
    await page.waitForFunction(() => window.changes.at(-1) === "Secondary.aseprite");
    await a.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      pixels: [{ x: 4, y: 4, rgba: [250, 40, 80, 255] }],
    });
    await page.waitForFunction(() => window.ws.listDocumentTabs()[0].revision >= 2);
    // When running against synced WASM, also verify live K (slice) script op replays cleanly in Chromium!
    if (webDir.includes("wasm-synced")) {
      await a.runLua({
        source: 'local sl = app.activeSprite:newSlice(Rectangle(2, 2, 16, 16)); sl.name = "WasmSlice"',
      });
      await page.waitForFunction(() => window.ws.listDocumentTabs()[0].revision >= 3);
    }
    await page.mouse.click(550, 380);
    await page.waitForFunction(() => window.ws.listDocumentTabs()[1].revision >= 1);
    await page.evaluate(() => window.ws.saveActiveDocument());
    await page.mouse.click(560, 380);
    await page.waitForFunction(() => window.ws.listDocumentTabs()[1].revision >= 2);
    await page.evaluate(() => window.ws.revertActiveDocumentToSaved());
    await page.evaluate(() => window.ws.setChrome("minimal"));

    // Exercise verified Replay engine (startReplay, pause, seek, step, setSpeed, play, stop)
    // AND besprited:replay-request postMessage protocol on Primary tab!
    await page.evaluate(async (docId) => {
      const handle = await window.ws.startReplay({ document: docId, fromRevision: 0, autoplay: false, speed: 2 });
      await handle.step(1);
      await handle.seek(0);
      await handle.setSpeed(4);
      await handle.play();
      await new Promise((r) => setTimeout(r, 150));
      await handle.pause();
      await handle.stop();

      // Drive besprited:replay-request from inside the iframe window so e.source === iframe.contentWindow!
      const iw = window.frame.contentWindow;
      const sendMsg = (payload) =>
        iw.Function("p", "o", "window.parent.postMessage(p, o)")(
          { type: "besprited:replay-request", document: docId, ...payload },
          location.origin
        );
      sendMsg({ action: "start", fromRevision: 0, autoplay: false, speed: 2 });
      sendMsg({ action: "step", delta: 1 });
      sendMsg({ action: "seek", revision: 0 });
      sendMsg({ action: "setSpeed", speed: 3 });
      sendMsg({ action: "play" });
      sendMsg({ action: "pause" });
      sendMsg({ action: "bogus" });
      sendMsg({ action: "stop" });
      await new Promise((r) => setTimeout(r, 250));
      window.ws.close();
    }, epA.document);

    // Exercise connectSharedIframe (single-tab shared iframe + IndexedDB draft store)
    await page.evaluate(async (ep) => {
      const iframe = document.querySelector("#single");
      iframe.style.display = "block";
      const shared = await exports.connectSharedIframe(iframe, ep, { name: "Single.aseprite" });
      await shared.executeOperation({ action: "capture" });
      await shared.executeOperation({ action: "save" });
      shared.close();
    }, epA);

    // Exercise connectDocumentIframe in "in-process" mode (covers connectBespritedIframe + connectDocumentIframe)
    const primaryBytes = Array.from(fs.readFileSync(path.join(tmpDir, "Primary.aseprite")));
    await page.evaluate(async (bytes) => {
      const iframe = document.querySelector("#inproc");
      iframe.style.display = "block";
      const initial = new Uint8Array(bytes).buffer;
      const conn = await exports.connectDocumentIframe(iframe, {
        transport: "in-process",
        options: { initial, operationTimeoutMs: 10_000 },
      });
      await conn.executeOperation({ action: "capture" });
      await conn.executeOperation({
        action: "paint",
        frame: 0,
        layer: 0,
        pixels: [{ x: 1, y: 1, rgba: [10, 20, 30, 255] }],
      });
      conn.editor.setRevision(1);
      try {
        await conn.executeOperation({ action: "capture", expectedRevision: 99 });
      } catch {
        // expected stale revision
      }
      try {
        await conn.executeOperation({ action: "capture", minimumRevision: 99 });
      } catch {
        // expected minimum revision unavailable
      }
      conn.close();
    }, primaryBytes);

    // Exercise connectPollingEditorSession fetch transport in real Chromium!
    await page.evaluate(async () => {
      const poller = exports.connectPollingEditorSession({
        endpoint: "/__poll",
        ref: { project: "p1", asset: "a1" },
        target: { executeOperation: async () => ({ png: "" }), setRevision() {} },
        activePollMs: 10,
        idlePollMs: 20,
      });
      await new Promise((r) => setTimeout(r, 60));
      poller.saved(1);
      poller.close();
    });

    // Also exercise checkpoint.js (both direct small upload and Worker large upload)
    const cpResults = await page.evaluate(async () => {
      const upload = exports.createCheckpointUploader();
      const small = await upload("m1", { kind: "checkpoint", bytes: new Uint8Array(128).buffer });
      const large = await upload("m1", { kind: "checkpoint", bytes: new Uint8Array(300_000).buffer });
      return [small.revision, large.revision];
    });
    assert.deepEqual(cpResults, [1, 2]);

    const entries = await page.coverage.stopJSCoverage();
    const targetEntries = entries.filter(
      (e) =>
        e.url.endsWith("/document-transport.js") ||
        e.url.endsWith("/browser-iframe.js") ||
        e.url.endsWith("/checkpoint.js")
    );
    const summaries = targetEntries.map(summarizeV8Entry);

    fs.mkdirSync(path.join(pkgRoot, "coverage"), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "coverage/browser-v8.json"), JSON.stringify(summaries, null, 2));

    console.log("=== Chromium V8 Browser Coverage ===");
    for (const s of summaries) {
      const name = path.basename(new URL(s.url).pathname);
      console.log(
        `${name.padEnd(22)} lines: ${s.lines.pct.toFixed(1)}% (${s.lines.covered}/${s.lines.total})  bytes: ${s.bytes.pct.toFixed(1)}% (${s.bytes.covered}/${s.bytes.total})`
      );
    }
    assert.ok(summaries.length === 3, "Expected coverage for document-transport.js, browser-iframe.js, and checkpoint.js");
  } finally {
    await browser?.close();
    await Promise.all([a.close(), b.close()]);
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
