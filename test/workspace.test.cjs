const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path");
const { chromium } = require("playwright-core");
const { localBackend } = require("../dist");
test(
  "one native iframe, viewer camera, two live documents, save and discard",
  { timeout: 65000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "workspace-"));
    console.log(dir);
    process.env.BESPRITED_STATE_DIR = path.join(dir, "state");
    process.env.BESPRITED_IDLE_SECONDS = "6";
    const a = localBackend(),
      b = localBackend();
    t.after(() => Promise.all([a.close(), b.close()]));
    const make = async (backend, name) => {
      await backend.createFile(path.join(dir, name + ".aseprite"), 256, 192);
      const grant = await backend.connectWidget({});
      return {
        url: grant.backend.replace("http", "ws") + grant.wsPath,
        document: grant.document,
        token: grant.token,
      };
    };
    const left = await make(a, "Board"),
      right = await make(b, "Components");
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
      args: ["--use-angle=swiftshader", "--enable-webgl"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    page.setDefaultTimeout(6500);
    const sockets = [];
    page.on("websocket", (s) => sockets.push(s));
    const server = require("node:http").createServer((req, res) => {
      const file = new URL(req.url, "http://localhost").pathname;
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      if (file === "/") {
        res.setHeader("Content-Type", "text/html");
        return res.end(
          '<style>*{margin:0;border:none}iframe{width:100%;height:100%}</style><script>var exports={};</script><script src="/bridge.js"></script><iframe src="/besprited.html?chrome=minimal"></iframe>',
        );
      }
      if (
        ![
          "/bridge.js",
          "/besprited.html",
          "/besprited.js",
          "/besprited.wasm",
          "/besprited.data",
        ].includes(file)
      ) {
        res.writeHead(404);
        return res.end();
      }
      res.setHeader(
        "Content-Type",
        file.endsWith(".js")
          ? "application/javascript"
          : file.endsWith(".html")
            ? "text/html"
            : file.endsWith(".wasm")
              ? "application/wasm"
              : "application/octet-stream",
      );
      fs.createReadStream(
        file === "/bridge.js"
          ? path.resolve(__dirname, "../dist/browser.js")
          : path.join(process.env.BESPRITED_DIR, file),
      ).pipe(res);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.evaluate(async (ep) => {
      window.saves = [];
      window.changes = [];
      window.errors = [];
      window.frame = document.querySelector("iframe");
      window.ws = await exports.connectSharedWorkspaceIframe(frame, ep, {
        name: "Board.aseprite",
        onError: (e) => {
          errors.push(e.message);
          console.error(e.message);
        },
        onDocumentSaved: (e) => saves.push(e),
        onActiveDocumentChange: (t) => changes.push(t.name),
      });
      window.wasm = frame.contentWindow.Module;
    }, left);
    const shot = async (name) => {
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(dir, name + ".png") });
    };
    const image = (name) =>
      require("pngjs").PNG.sync.read(fs.readFileSync(path.join(dir, name + ".png")));
    const bounds = (name) => {
      const p = image(name);
      const xs = [];
      for (let x = 100; x < 1000; x++) {
        const rgb = p.data.readUInt32BE((380 * p.width + x) * 4);
        if (rgb === 0x808080ff || rgb === 0xc0c0c0ff) xs.push(x);
      }
      return [xs[0], xs.at(-1)];
    };
    await shot("minimal");
    await page.mouse.move(550, 380);
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(160);
    await page.mouse.down();
    await page.mouse.move(580, 402, { steps: 9 });
    await page.mouse.up();
    await shot("pan");
    assert.equal((await a.getStatus()).revision, 0);
    const width = (name) => bounds(name)[1] - bounds(name)[0] + 1;
    assert.equal(width("minimal"), 256);
    assert.equal(width("pan"), 512);
    await page.evaluate(
      (ep) => ws.openDocumentTab(ep, { name: "Components.aseprite", activate: false }),
      right,
    );
    await page.evaluate(() => ws.setChrome("full"));
    await shot("full");
    await page.mouse.click(550, 380);
    await page.waitForFunction(() => ws.listDocumentTabs()[0].revision === 1);
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => saves.length === 1);
    assert.equal((await a.getStatus()).saved, 1);
    await page.mouse.click(390, 42);
    await page.waitForFunction(() => changes.at(-1) === "Components.aseprite");
    await shot("second");
    // The hidden tab receives the MCP change while the second native document remains selected.
    await a.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      pixels: [{ x: 10, y: 10, rgba: [251, 33, 44, 255] }],
    });
    await page.waitForFunction(() => ws.listDocumentTabs()[0].revision === 2);
    await page.mouse.click(550, 380);
    await page.waitForFunction(() => ws.listDocumentTabs()[1].revision === 1);
    await page.evaluate(() => ws.saveActiveDocument());
    assert.equal((await b.getStatus()).saved, 1);
    const capture = async () => (await b.executeOperation({ action: "capture", frame: 0 })).png;
    const before = await capture();
    await page.mouse.click(560, 380);
    await page.waitForFunction(() => ws.listDocumentTabs()[1].revision === 2);
    assert.notEqual(await capture(), before);
    await page.evaluate(() => ws.revertActiveDocumentToSaved());
    assert.equal(await capture(), before);
    assert.equal((await b.getStatus()).saved, 1);
    await shot("cancel");
    assert.equal((await b.getStatus()).revision, 3);
    await page.mouse.click(80, 12);
    await page.waitForFunction(() => changes.at(-1) === "Board.aseprite");
    await shot("returned");
    assert.deepEqual(bounds("pan"), bounds("returned"));
    assert.ok(image("returned").data.includes(Buffer.from([251, 33, 44, 255])));
    assert.equal(sockets.length, 2);
    assert.ok(sockets.every((s) => !s.isClosed()));
    assert.deepEqual(await page.evaluate(() => saves.map((s) => [s.name, s.revision, s.saved])), [
      ["Board.aseprite", 1, 1],
      ["Components.aseprite", 1, 1],
    ]);
    await page.evaluate(async () => {
      await ws.setChrome("full");
      await ws.setChrome("minimal");
    });
    await shot("again");
    assert.deepEqual(bounds("pan"), bounds("again"));
    assert.deepEqual(
      await page.evaluate(() => [
        saves.map((s) => s.trigger),
        changes,
        errors,
        document.querySelectorAll("iframe").length,
        frame.contentWindow.Module === wasm,
      ]),
      [
        ["editor", "host"],
        ["Board.aseprite", "Components.aseprite", "Board.aseprite"],
        [],
        1,
        true,
      ],
    );
    await page.evaluate(() => ws.close());
  },
);
