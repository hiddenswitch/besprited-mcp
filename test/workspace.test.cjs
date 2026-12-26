const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path");
const { chromium } = require("playwright-core");
const { localBackend } = require("../dist");

async function serveWorkspace(t, scale = "") {
  const query = scale ? `&uiScale=${encodeURIComponent(scale)}` : "";
  const server = require("node:http").createServer((req, res) => {
    const file = new URL(req.url, "http://localhost").pathname;
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    if (file === "/") {
      res.setHeader("Content-Type", "text/html");
      return res.end(
        `<style>*{margin:0;border:none}iframe{width:100%;height:100%}</style><script>var exports={};</script><script src="/bridge.js"></script><iframe src="/besprited.html?chrome=minimal${query}"></iframe>`,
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
  return server;
}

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
    const make = async (backend, name, w = 256, h = 192) => {
      await backend.createFile(path.join(dir, name + ".aseprite"), w, h);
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
    const server = await serveWorkspace(t);
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.evaluate(async (ep) => {
      window.saves = [];
      window.changes = [];
      window.states = [];
      window.errors = [];
      window.frame = document.querySelector("iframe");
      window.ws = await exports.connectSharedWorkspaceIframe(frame, ep, {
        name: "Board.aseprite",
        onError: (e) => {
          errors.push(e.message);
          console.error(e.message);
        },
        onReplayStateChange: (state) => states.push(state),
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
    const c = localBackend();
    t.after(() => c.close());
    const small = await make(c, "Icon", 32, 32);
    await page.evaluate(
      (ep) => ws.openDocumentTab(ep, { name: "Icon.aseprite", activate: true }),
      small,
    );
    await shot("small");
    assert.equal(width("small"), 32 * 8);
    await page.evaluate(() => ws.setChrome("full"));
    await shot("smallFull");
    assert.equal(width("smallFull"), 32 * 8);
    const mcp = new (require("../dist").BespritedMcpServer)({ backend: c });
    const tool = async (name, args = {}) => {
      const { result } = await mcp.handlePayload({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name: "besprited_" + name, arguments: args, _meta: { returnOtelSpans: true } },
      });
      return result;
    };
    const draw = await tool("lua", {
      expectedRevision: 0,
      source: `local s=app.activeSprite
        app.transaction(function()
          local group=s:newGroup()
          local layer=s:newLayer(group)
          local im=Image(8,8)
          for p in im:pixels() do p(Color(23,223,141)) end
          s:newCel(layer,1,im,Point(10,10))
          s:newFrame()
          s:newTag(1,2).name="Walk"
          s:setPalette(Palette(16))
          s.palettes[1]:setColor(3,Color(23,223,141))
        end)
        print("private-log",_VERSION)
        s:saveAs(s.filename)`,
    });
    assert.equal(draw.isError, false, draw.content[0].text);
    assert.equal(draw.structuredContent.saved, 1);
    assert.ok(
      draw.structuredContent.stdout === "private-log\tLuau" ||
        draw.structuredContent.stdout === "private-log\tLua 5.4",
      draw.structuredContent.stdout,
    );
    assert.equal(draw.structuredContent.changedPixels, 64);
    const spans = draw._meta.otelSpans;
    assert.ok(!JSON.stringify(spans).includes("private-log"));
    for (const name of ["mcp.lua", "document.lua", "worker.S1"])
      assert.ok(
        spans.some((s) => s.name === "besprited." + name),
        name,
      );
    assert.ok(
      spans.some((s) => s.name === "besprited.worker.luau" || s.name === "besprited.worker.lua-state"),
      "worker.luau or worker.lua-state",
    );
    const images = (res) =>
      res.content
        .filter((c) => c.type === "image")
        .map((c) => require("pngjs").PNG.sync.read(Buffer.from(c.data, "base64")));
    const [composite, diff] = images(draw);
    assert.equal(composite.width, 256);
    assert.equal(diff.height, 256);
    const offset = (80 * 256 + 80) * 4;
    assert.equal(composite.data.readUInt32BE(offset), 0x17df8dff);
    assert.equal(diff.data.readUInt32BE(offset), 0xff00dcff);
    assert.equal(diff.data.readUInt32BE(offset - 4), 0);
    const visible = async (rev, present) => {
      await page.waitForFunction((n) => ws.listDocumentTabs()[2].revision === n, rev);
      await shot("step" + rev);
      assert.equal(image("step" + rev).data.includes(Buffer.from([23, 223, 141, 255])), present);
    };
    await visible(1, true);
    assert.equal(
      (await tool("lua", { expectedRevision: 0, source: "app.activeImage:clear()" })).isError,
      true,
    );
    const undo = await tool("undo");
    assert.equal(undo.isError, false, undo.content.at(-1).text);
    assert.equal(images(undo)[1].width, 256);
    await visible(2, false);
    await tool("redo");
    await visible(3, true);
    await page.evaluate(() => ws.setChrome("minimal"));
    const step = await tool("lua", {
      expectedRevision: 3,
      source: `local c=app.activeSprite.layers[2].layers[1]:cel(1)
      c.image:drawPixel(1,1,Color(233,7,13))`,
    });
    assert.equal(step.isError, false, step.content[0].text);
    assert.deepEqual(step.structuredContent.bounds, { x: 11, y: 11, width: 1, height: 1 });
    await visible(4, true);
    assert.ok(image("step4").data.includes(Buffer.from([233, 7, 13, 255])));
    assert.deepEqual(await page.evaluate(() => errors), []);
    await page.evaluate(async (document) => {
      window.replay = await ws.startReplay({
        document,
        fromRevision: 0,
        toRevision: "head",
        speed: 1,
        autoplay: false,
      });
    }, small.document);
    const pixel = async (name, color, expected) => {
      await shot(name);
      assert.equal(image(name).data.includes(Buffer.from(color)), expected, name);
    };
    const green = [23, 223, 141, 255],
      red = [233, 7, 13, 255],
      blue = [7, 113, 249, 255];
    await pixel("zero", green, false);
    assert.equal(width("zero"), 256);
    await page.evaluate(() => replay.step(1));
    await pixel("one", green, true);
    await page.evaluate(() => replay.step());
    await pixel("two", green, false);
    await page.evaluate(() => replay.step(-1));
    await pixel("back", green, true);
    await page.evaluate(() => replay.seek(4));
    await pixel("four", red, true);
    await page.evaluate(() => replay.seek(1));
    await pixel("rewind", red, false);
    await assert.rejects(
      page.evaluate(() => ws.saveActiveDocument()),
      /Stop replay/,
    );
    await assert.rejects(
      page.evaluate(() => ws.revertActiveDocumentToSaved()),
      /Stop replay/,
    );
    await assert.rejects(
      page.evaluate(() => replay.seek(5)),
      /outside/,
    );
    const live = await tool("lua", {
      expectedRevision: 4,
      source: "app.activeSprite.layers[2].layers[1]:cel(1).image:drawPixel(2,2,Color(7,113,249))",
    });
    assert.equal(live.isError, false, live.content[0].text);
    await page.waitForFunction(() => states.at(-1).liveRevision === 5);
    await pixel("still", blue, false);
    await page.evaluate(async () => {
      await replay.setSpeed(0.1);
      await replay.play();
      await replay.pause();
      await replay.setSpeed(4);
      await replay.play();
    });
    await page.waitForFunction(
      () => states.at(-1).revision === 4 && states.at(-1).state === "paused",
    );
    await pixel("end", red, true);
    await page.evaluate(() => replay.stop());
    await pixel("live", blue, true);
    assert.equal((await c.getStatus()).revision, 5);
    assert.equal((await c.getStatus()).saved, 3);
    await page.evaluate((document) => {
      window.responses = [];
      addEventListener("message", (e) => {
        if (
          e.source === frame.contentWindow &&
          e.origin === location.origin &&
          e.data?.type === "besprited:replay-state"
        )
          responses.push(e.data);
      });
      window.sendReplay = (action, fields = {}) =>
        frame.contentWindow.postMessage(
          { type: "besprited:replay", document, action, ...fields },
          location.origin,
        );
      sendReplay("start", { autoplay: false, fromRevision: 1, toRevision: 4 });
    }, small.document);
    await page.waitForFunction(
      () => states.at(-1).revision === 1 && states.at(-1).state === "paused",
    );
    await page.evaluate(() => sendReplay("seek", { revision: 4 }));
    await page.waitForFunction(
      () => states.at(-1).revision === 4 && states.at(-1).state === "paused",
    );
    await pixel("message", red, true);
    await page.evaluate(() => sendReplay("stop"));
    await page.waitForFunction(() => states.at(-1).state === "live");
    await page.waitForFunction(() => responses.at(-1)?.state === "live");
    await pixel("restored", blue, true);
    assert.equal(await page.evaluate(() => wasm === frame.contentWindow.Module), true);
    assert.equal(sockets.length, 3);
    assert.ok(sockets.every((s) => !s.isClosed()));
    assert.deepEqual(await page.evaluate(() => errors), []);
    // Cross a native batch boundary and rewind twice without showing live HEAD.
    const d = localBackend();
    t.after(() => d.close());
    const raster = await make(d, "Raster", 32, 32);
    const transport = require("../dist").openDocumentTransport(
      raster,
      () => {},
      () => {},
      true,
    );
    try {
      await transport.ready;
      for (let n = 0; n < 66; n++) {
        await transport.request(
          {
            action: "paint",
            native: false,
            frame: 0,
            pixels: [[0, n % 32, Math.floor(n / 32), 0xfffa3117]],
          },
          n,
        );
      }
      await transport.request({ action: "save", expectedRevision: 66 }, 66);
    } finally {
      transport.close();
    }
    await page.evaluate(async (ep) => {
      await ws.openDocumentTab(ep, { name: "Raster.aseprite", activate: true });
      await ws.setChrome("full");
      window.replay = await ws.startReplay({ autoplay: false });
      await replay.seek(66);
    }, raster);
    await shot("batch66");
    await page.evaluate(() => replay.seek(1));
    await shot("batch1");
    await page.evaluate(() => replay.seek(0));
    await shot("batch0");
    const count = (name) => {
      const data = image(name).data;
      let n = 0;
      for (let i = 0; i < data.length; i += 4) if (data.readUInt32BE(i) === 0x1731faff) n++;
      return n;
    };
    assert.deepEqual([count("batch0"), count("batch1"), count("batch66")], [0, 64, 66 * 64]);
    await page.evaluate((ep) => ws.activateDocumentTab(ep.document), small);
    assert.equal(await page.evaluate(() => states.at(-1).state), "live");
    await pixel("other", blue, true);
    assert.equal((await d.getStatus()).revision, 66);
    await page.evaluate(() => replay.stop());
    await page.evaluate(() => ws.close());
  },
);

test(
  "Lua protects earlier writers, bounds review images and terminates runaway code",
  { timeout: 30000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "lua-"));
    process.env.BESPRITED_STATE_DIR = path.join(dir, "state");
    const a = localBackend(),
      b = localBackend(),
      name = path.join(dir, "test.aseprite");
    t.after(() => Promise.all([a.close(), b.close()]));
    await a.createFile(name, 320, 260);
    await b.openFile(name);
    await a.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      pixels: [{ x: 1, y: 1, rgba: [2, 3, 4, 255] }],
    });
    const mcp = new (require("../dist").BespritedMcpServer)({ backend: b });
    const { result } = await mcp.handlePayload({
      jsonrpc: "2.0",
      method: "tools/call",
      id: 1,
      params: {
        name: "besprited_lua",
        arguments: {
          expectedRevision: 1,
          source: "app.activeImage:clear(Color(99,88,77))",
        },
      },
    });
    assert.equal(result.isError, false, result.content[0].text);
    assert.equal(result.structuredContent.revision, 2);
    assert.equal(result.structuredContent.sourceRect.width, 256);
    assert.deepEqual(
      result.content
        .filter((c) => c.type === "image")
        .map((c) => Buffer.from(c.data, "base64").readUInt32BE(16)),
      [2048, 2048, 320],
    );
    assert.equal((await a.getStatus()).revision, 2);
    await assert.rejects(a.executeOperation({ action: "undo", steps: 1 }), /another author/);
    await assert.rejects(b.runLua({ source: "while true do end" }), /time or memory|instruction budget|time limit/);
    assert.equal((await a.getStatus()).revision, 2);
  },
);

test("native theme scale and 8x sprite pitch are independent", { timeout: 110000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "scale-"));
  console.log(dir);
  process.env.BESPRITED_STATE_DIR = path.join(dir, "state");
  process.env.BESPRITED_IDLE_SECONDS = "90";
  const a = localBackend();
  t.after(() => a.close());
  await a.createFile(path.join(dir, "Icon.aseprite"), 32, 32);
  await a.runLua({
    source: "for p in app.activeImage:pixels(Rectangle(12,12,8,8)) do p(Color(7,113,249)) end",
  });
  const grant = await a.connectWidget({});
  const ep = {
    url: grant.backend.replace("http", "ws") + grant.wsPath,
    document: grant.document,
    token: grant.token,
  };
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
    args: ["--use-angle=swiftshader", "--enable-webgl"],
  });
  t.after(() => browser.close());
  for (const [mode, width, dpr] of [
    ["compact", 510, 1],
    ["compact", 510, 2],
    ["normal", 510, 1],
    ["normal", 510, 2],
    ["auto", 510, 1],
    ["auto", 767, 2],
    ["auto", 768, 2],
    ["", 510, 1],
  ]) {
    const server = await serveWorkspace(t, mode);
    const page = await browser.newPage({
      viewport: { width, height: 560 },
      deviceScaleFactor: dpr,
    });
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.evaluate(async (ep) => {
      window.frame = document.querySelector("iframe");
      window.ws = await exports.connectSharedWorkspaceIframe(frame, ep, { name: "Icon.aseprite" });
      window.wasm = frame.contentWindow.Module;
    }, ep);
    const label = [mode, width, dpr].join("-");
    for (const chrome of ["minimal", "full"]) {
      await page.evaluate((c) => ws.setChrome(c), chrome);
      await page.waitForTimeout(350);
      const png = require("pngjs").PNG.sync.read(
        await page.screenshot({ path: path.join(dir, label + "-" + chrome + ".png") }),
      );
      assert.equal(png.width, width * dpr);
      const compact = mode === "compact" || (mode === "auto" && width < 768);
      const scale = dpr * (compact ? 1 : 2);
      // The native Icon.aseprite filename spans 64 theme units. Check the
      // glyph edges in backing pixels, above the tools and outside the icons.
      const xs = [];
      for (let y = 0; y < (chrome === "minimal" ? 13 : 27) * scale; y++) {
        for (let x = 25 * scale; x < 95 * scale; x++) {
          if (png.data.readUInt32BE((y * png.width + x) * 4) === 0xffffffff) xs.push(x);
        }
      }
      assert.equal(Math.max(...xs) - Math.min(...xs) + 1, 64 * scale, label + " " + chrome);
      // Ignore the tiny duplicate in full mode's native preview panel.
      const rows = [];
      for (let y = 0; y < png.height; y++) {
        let run = 0;
        for (let x = 0; x < png.width; x++) {
          if (png.data.readUInt32BE((y * png.width + x) * 4) === 0x0771f9ff) run++;
          else {
            if (run > 8) rows.push(run);
            run = 0;
          }
        }
      }
      assert.deepEqual(rows, Array(64).fill(64), label + " " + chrome);
    }
    assert.ok(await page.evaluate(() => frame.contentWindow.Module === wasm));
    await page.evaluate(() => ws.close());
    await page.close();
  }
});

test(
  "atomic file and inline layer imports replay in a live read-only widget",
  { timeout: 65000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "import-"));
    process.env.BESPRITED_STATE_DIR = path.join(dir, "state");
    process.env.BESPRITED_IDLE_SECONDS = "15";
    const backend = localBackend();
    t.after(() => backend.close());
    const { BespritedMcpServer, createDocumentBackend } = require("../dist");
    const mcp = new BespritedMcpServer({ backend });
    const { PNG } = require("pngjs");
    const source = path.join(dir, "ref.png");
    const patch = Buffer.from([7, 113, 249, 255, 0, 0, 0, 0]);
    const png = PNG.sync.write({ width: 2, height: 1, data: patch });
    fs.writeFileSync(source, png);
    const doc = path.join(dir, "Target.aseprite");
    await backend.createFile(doc, 32, 32);
    const grant = await backend.connectWidget({ readOnly: true });
    const ep = {
      url: grant.backend.replace("http", "ws") + grant.wsPath,
      document: grant.document,
      token: grant.token,
    };
    const peer = await createDocumentBackend(ep);
    assert.equal(peer.importLayer, undefined);
    await peer.close();
    const server = await serveWorkspace(t, "compact");
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
      args: ["--use-angle=swiftshader", "--enable-webgl"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 510, height: 560 } });
    page.setDefaultTimeout(7000);
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.evaluate(async (ep) => {
      window.frame = document.querySelector("iframe");
      window.errors = [];
      window.ws = await exports.connectSharedWorkspaceIframe(frame, ep, {
        name: "Target.aseprite",
        onError: (e) => errors.push(e.message),
      });
      window.wasm = frame.contentWindow.Module;
    }, ep);
    const { result: list } = await mcp.handlePayload({
      jsonrpc: "2.0",
      method: "tools/list",
      id: 1,
      params: {},
    });
    assert.ok(list.tools.some((t) => t.name === "besprited_import_layer"));
    const call = async (args, fail = false) => {
      const { result } = await mcp.handlePayload({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 2,
        params: {
          name: "besprited_import_layer",
          arguments: args,
          _meta: { returnOtelSpans: true },
        },
      });
      assert.equal(result.isError, fail, result.content[0].text);
      return result;
    };
    const check = async (rev, present) => {
      await page.waitForFunction((r) => ws.listDocumentTabs()[0].revision === r, rev);
      await page.waitForTimeout(250);
      const p = PNG.sync.read(await page.screenshot());
      assert.equal(p.data.includes(patch.subarray(0, 4)), present);
    };
    const first = await call({
      filePath: source,
      x: 4,
      y: 6,
      layerName: "Reference",
      createLayer: true,
      expectedRevision: 0,
      save: true,
    });
    assert.equal(first.structuredContent.layer, 1);
    assert.equal(first.structuredContent.saved, 1);
    assert.deepEqual(first.structuredContent.bounds, { x: 4, y: 6, width: 1, height: 1 });
    const imgs = first.content
      .filter((x) => x.type === "image")
      .map((x) => PNG.sync.read(Buffer.from(x.data, "base64")));
    assert.equal(imgs[0].width, 256);
    assert.equal(imgs[1].data.readUInt32BE((48 * 256 + 32) * 4), 0xff00dcff);
    const spans = first._meta.otelSpans;
    assert.ok(spans.some((s) => s.name === "besprited.document.import-layer"));
    assert.ok(!JSON.stringify(spans).includes(source));
    await check(1, true);
    const inline = {
      pngBase64: png.toString("base64"),
      layerPath: "Reference",
      mode: "replace",
      x: 9,
      y: 11,
    };
    for (const args of [
      { ...inline, expectedRevision: 0 },
      { ...inline, frame: 1 },
      { ...inline, createLayer: true },
      { ...inline, layer: 0 },
      { ...inline, filePath: source },
      { pngBase64: "bad" },
      { filePath: doc },
      { width: 2, height: 1, rgbaBase64: "AAAAAA==" },
    ])
      await call(args, true);
    assert.equal((await backend.getStatus()).revision, 1);
    await call({ ...inline, expectedRevision: 1, visible: false, opacity: 140 });
    await check(2, false);
    await backend.executeOperation({ action: "undo", steps: 1 });
    await check(3, true);
    await backend.runLua({
      source:
        "local l=app.activeSprite.layers[2]; assert(l.isVisible and l.opacity==255 and l:cel(1).position.x==4)",
    });
    const red = Buffer.from([255, 0, 0, 128]);
    await call({
      layer: 1,
      rgbaBase64: red.toString("base64"),
      width: 1,
      height: 1,
      x: 4,
      y: 6,
      mode: "overlay",
      expectedRevision: 3,
    });
    await check(4, false);
    await backend.runLua({
      source:
        "local p=app.activeSprite.layers[2]:cel(1).image:getPixel(0,0); assert(app.pixelColor.rgbaR(p)>100 and app.pixelColor.rgbaB(p)>100 and app.pixelColor.rgbaA(p)==255)",
    });
    await page.evaluate(async () => {
      window.replay = await ws.startReplay({ autoplay: false });
      await replay.seek(1);
    });
    await check(4, true);
    await page.evaluate(() => replay.stop());
    await check(4, false);
    await backend.executeOperation({ action: "undo", steps: 1 });
    await backend.executeOperation({ action: "undo", steps: 1 });
    await check(6, false);
    await backend.runLua({ source: "assert(#app.activeSprite.layers==1)" });
    await backend.executeOperation({ action: "redo", steps: 1 });
    await check(7, true);
    // A high-entropy image crosses the old 2 MiB transport limit. Keep the
    // canvas small to measure import independently of large response images.
    const rawFile = path.join(dir, "noise.rgba");
    const noise = require("node:crypto").randomBytes(1024 * 1024 * 4);
    patch.copy(noise, 0, 0, 4);
    fs.writeFileSync(rawFile, noise);
    const large = await call({
      filePath: rawFile,
      width: 1024,
      height: 1024,
      layer: 1,
      save: true,
      expectedRevision: 7,
    });
    assert.equal(large.structuredContent.saved, 8);
    await check(8, true);
    assert.deepEqual(await page.evaluate(() => errors), []);
    assert.ok(await page.evaluate(() => wasm === frame.contentWindow.Module));
    await page.evaluate(() => ws.close());
  },
);
