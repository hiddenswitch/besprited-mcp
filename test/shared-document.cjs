// Run with a private WASM bundle and a matching native worker. No external sessions.
const fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  os = require("node:os");
const { execFileSync, spawn } = require("node:child_process");
const { randomBytes, createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");
const { createDocumentBackend } = require("../dist");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "document-test-"));
const bin = process.env.BESPRITED_DIR;
const bridge = fs.readFileSync(require.resolve("../dist/browser"), "utf8");
const server = http.createServer((req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  if (req.url === "/") {
    res.setHeader("Content-Type", "text/html");
    return res.end(
      '<style>*{margin:0}iframe{width:100vw;height:100vh;border:none}</style><script>var exports={};</script><script src="/bridge.js"></script><iframe src="/besprited.html"></iframe>',
    );
  }
  if (req.url === "/bridge.js") return res.end(bridge);
  if (!/^\/besprited\.(html|js|wasm|data)$/.test(req.url)) return res.writeHead(404).end();
  res.setHeader(
    "Content-Type",
    { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" }[
      path.extname(req.url)
    ] || "application/octet-stream",
  );
  fs.createReadStream(path.join(bin, req.url)).pipe(res);
});
async function test() {
  const file = path.join(root, "board.aseprite");
  const img = new PNG({ width: 128, height: 128 });
  for (let i = 0; i < img.data.length; i += 4) img.data.set([139, 24, 58, 255], i);
  fs.writeFileSync(file + ".png", PNG.sync.write(img));
  execFileSync(process.env.ASEPRITE || "aseprite", ["-b", file + ".png", "--save-as", file]);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const principals = {};
  const port = Number(process.env.TEST_DOCUMENT_PORT || 28792);
  const endpoints = ["alice", "bob", "agent"].map((name) => {
    const token = randomBytes(32).toString("hex");
    principals[createHash("sha256").update(token).digest("hex")] = {
      name,
      access: {
        board: ["read", "edit", "export"],
        kitchen: ["read", "edit", "export"],
        components: ["read", "edit", "export"],
      },
    };
    return { url: "ws://127.0.0.1:" + port, document: "board", token };
  });
  const cfg = path.join(root, "config.json");
  const kitchen = path.join(root, "Riviera Board.aseprite"),
    components = path.join(root, "Italian-components.aseprite");
  fs.copyFileSync(process.env.TEST_BOARD || file, kitchen);
  fs.copyFileSync(process.env.TEST_COMPONENTS || file, components);
  const appOrigin = "http://127.0.0.1:" + port;
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      documents: { board: file, kitchen, components },
      origins: [origin, appOrigin],
      principals,
      bundle: bin,
      bridge: require.resolve("../dist/browser"),
    }),
  );
  const child = spawn(
    "python3",
    [
      "-B",
      process.env.DOCUMENT_HOST,
      process.env.DOCUMENT_WORKER,
      cfg,
      path.join(root, "state"),
      "--port",
      String(port),
    ],
    { stdio: "inherit" },
  );
  let browser, backend;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM,
      headless: true,
      args: ["--use-angle=swiftshader", "--enable-webgl"],
    });
    const pages = [];
    for (const endpoint of endpoints.slice(0, 2)) {
      const page = await browser.newPage({ viewport: { width: 800, height: 650 } });
      pages.push(page);
      page.on("pageerror", (e) => console.error("browser error", e));
      page.on("console", (m) => {
        if (m.type() === "error" && !m.text().includes("404")) console.error(m.text());
      });
      await page.addInitScript(() => {
        const Original = window.WebSocket;
        window.WebSocket = class extends Original {
          constructor(...args) {
            super(...args);
            window.lastSocket = this;
          }
        };
      });
      await page.goto(origin);
      await page.evaluate(async (e) => {
        window.errors = [];
        window.session = await exports.connectDocumentIframe(document.querySelector("iframe"), {
          transport: "network",
          endpoint: e,
          onError: (err) => {
            console.error(err.message);
            errors.push(err.message);
          },
        });
        for (let i = 0; i < 80; i++) {
          try {
            await session.editor.executeOperation({ action: "list-layers" });
            return;
          } catch {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        throw Error("open failed");
      }, endpoint);
    }
    const local = await browser.newPage();
    await local.goto(origin);
    const bytes = fs.readFileSync(file).toString("base64");
    await local.evaluate(async (bytes) => {
      const session = await exports.connectDocumentIframe(document.querySelector("iframe"), {
        transport: "in-process",
        options: {
          initial: Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)).buffer,
          onSave: () => ({ revision: 1 }),
        },
      });
      for (let i = 0; i < 80; i++) {
        try {
          await session.executeOperation({ action: "list-layers" });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      const result = await session.executeOperation({
        action: "paint",
        layer: 0,
        frame: 0,
        pixels: [{ x: 1, y: 1, rgba: [0, 255, 0, 255] }],
      });
      if (result.revision !== 1) throw Error("Missing local acknowledgment");
      session.close();
    }, bytes);
    await local.close();
    await assert.rejects(
      createDocumentBackend({ ...endpoints[2], token: "x".repeat(40) }),
      /connection closed/i,
    );
    backend = await createDocumentBackend(endpoints[2]);
    const frame = await backend.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      pixels: [{ x: 1, y: 1, rgba: [0, 255, 0, 255] }],
    });
    assert.equal(frame.revision, 1);
    const check = async (rev) => {
      for (const page of pages) {
        await page.waitForFunction(
          (n) => session.editor.getRevision() === n || errors.length,
          rev,
          { timeout: 10000 },
        );
        assert.deepEqual(await page.evaluate(() => errors), []);
      }
    };
    await check(1);
    const sharedLayers = await pages[0].evaluate(() =>
      session.executeOperation({ action: "list-layers" }),
    );
    assert.equal(sharedLayers.revision, 1);
    assert.equal(sharedLayers.data.layerCount, 1);
    const crop = await backend.executeOperation({
      action: "inspect-document",
      query: { mode: "composite", x: 1, y: 1, width: 1, height: 1 },
    });
    assert.deepEqual([...Buffer.from(crop.rawBase64, "base64")], [0, 255, 0, 255]);
    const canvas = pages[0].frameLocator("iframe").locator("canvas");
    const screenshot = PNG.sync.read(await canvas.screenshot());
    let start = -1;
    for (let i = 0; i < screenshot.data.length; i += 4)
      if ((i / 4) % screenshot.width > 180 && screenshot.data.readUInt32BE(i) === 0x8b183aff) {
        start = i / 4;
        break;
      }
    assert.ok(start >= 0);
    const x = (start % screenshot.width) + 20,
      y = Math.floor(start / screenshot.width) + 40;
    await pages[0].bringToFront();
    await canvas.focus();
    await delay(150);
    await pages[0].mouse.move(x, y);
    await pages[0].mouse.down();
    await pages[0].mouse.move(x + 20, y, { steps: 12 });
    await pages[0].mouse.up();
    await check(2);
    const second = PNG.sync.read(
      await pages[1].frameLocator("iframe").locator("canvas").screenshot(),
    );
    assert.equal(second.data.readUInt32BE(4 * (second.width * y + x + 10)), 0xffffffff);
    await pages[0].keyboard.press("Control+z");
    await check(3);
    await pages[0].keyboard.press("Control+y");
    await check(4);
    await pages[1].evaluate(() => lastSocket.close());
    await backend.executeOperation({
      action: "paint",
      layer: 0,
      pixels: [{ x: 3, y: 4, rgba: [0, 255, 0, 255] }],
    });
    await check(5);
    const workshop = await browser.newPage({ viewport: { width: 1024, height: 720 } });
    workshop.on("pageerror", (e) => console.error("workshop", e));
    workshop.on("console", (m) => {
      if (m.type() === "error" && !m.text().includes("404")) console.error(m.text());
    });
    await workshop.goto(appOrigin);
    await workshop.fill("#key", endpoints[0].token);
    await workshop.click("form button");
    for (const doc of ["kitchen", "components", "kitchen"]) {
      if (doc !== "kitchen" || (await workshop.locator("iframe").count()) === 2)
        await workshop.click("[data-doc=" + doc + "]");
      await workshop.waitForFunction(() => !document.querySelector("#save").disabled, null, {
        timeout: 10000,
      });
      await workshop.click("#save");
      await workshop.waitForFunction(
        () => document.querySelector("output").textContent === "Saved revision 0",
        null,
        { timeout: 10000 },
      );
    }
    assert.equal(await workshop.locator("iframe").count(), 2);
    assert.equal(await workshop.locator("aside").textContent(), "");
    await browser.close();
    const saved = await backend.executeOperation({ action: "save" });
    assert.equal(saved.revision, 5);
    const rendered = PNG.sync.read(Buffer.from(saved.png, "base64"));
    assert.equal(rendered.data.readUInt32BE((128 + 1) * 4), 0x00ff00ff);
    console.log(
      "Two independent editors, real stroke, author undo/redo reconnect and browserless MCP save passed",
    );
  } finally {
    await backend?.close();
    await browser?.close();
    child.kill();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
