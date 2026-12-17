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
const { createDocumentBackend, BespritedMcpServer } = require("../dist");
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
        menu: ["read", "edit", "export"],
        kitchen: ["read", "edit", "export"],
        components: ["read", "edit", "export"],
      },
    };
    return { url: "ws://127.0.0.1:" + port, document: "board", token };
  });
  const menu = path.join(root, "Riviera Menu.aseprite");
  fs.copyFileSync(file, menu);
  const viewerToken = randomBytes(32).toString("hex");
  principals[createHash("sha256").update(viewerToken).digest("hex")] = {
    name: "spectator", access: { menu: ["read"] },
  };
  const cfg = path.join(root, "config.json");
  const kitchen = path.join(root, "Riviera Board.aseprite"),
    components = path.join(root, "Italian-components.aseprite");
  fs.copyFileSync(process.env.TEST_BOARD || file, kitchen);
  fs.copyFileSync(process.env.TEST_COMPONENTS || file, components);
  const appOrigin = "http://127.0.0.1:" + port;
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      documents: { board: file, kitchen, components, menu },
      origins: [origin, appOrigin],
      principals,
      sessionSeconds: Number(process.env.SHARED_SESSION_SECONDS || 900),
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
  let browser, peerBrowser, backend;
  try {
    const mixed = process.env.TEST_MIXED === "1";
    browser =
      !mixed && process.env.TEST_WEBKIT
        ? await require("playwright-core").webkit.launch({ headless: false })
        : await chromium.launch({
            executablePath: process.env.CHROMIUM,
            headless: !mixed,
            args: ["--use-angle=swiftshader", "--enable-webgl"],
          });
    if (mixed) peerBrowser = await require("playwright-core").webkit.launch({ headless: false });
    const pages = [];
    for (const endpoint of endpoints.slice(0, 2)) {
      const owner = pages.length && peerBrowser ? peerBrowser : browser;
      const page = await owner.newPage({ viewport: { width: 800, height: 650 } });
      pages.push(page);
      page.on("pageerror", (e) => console.error("browser error", e));
      page.on("console", (m) => {
        if (m.type() === "error" && !m.text().includes("404")) console.error(m.text());
      });
      await page.addInitScript(() => {
        if (window !== top) {
          // Switching tabs while SDL is creating its first window used to
          // release the worker early, leaving a permanent 0x0 drawing surface.
          const blur = setInterval(() => {
            if (window.Module?._backingSizeCache) return clearInterval(blur);
            if (window.Module?._notifyBrowserFocusLost) window.dispatchEvent(new Event("blur"));
          }, 4);
          // Probe the changed pixel on the completed WebGL draw, before
          // compositing discards the drawing buffer. No rAF proxy.
          for (const proto of [
            window.WebGLRenderingContext?.prototype,
            window.WebGL2RenderingContext?.prototype,
          ]) {
            if (!proto) continue;
            const draw = proto.drawArrays;
            proto.drawArrays = function (...args) {
              const result = draw.apply(this, args);
              const probe = parent.probe;
              if (probe && !probe.at && this.canvas.id === "canvas") {
                const pixel = new Uint8Array(4);
                this.readPixels(
                  probe.x,
                  this.drawingBufferHeight - 1 - probe.y,
                  1,
                  1,
                  this.RGBA,
                  this.UNSIGNED_BYTE,
                  pixel,
                );
                if (pixel.every((v, i) => v === probe.color[i]))
                  probe.at = performance.timeOrigin + performance.now();
              }
              return result;
            };
          }
          return;
        }
        // Delay the real socket worker's boundary in both directions.
        // Leave the renderer and other workers alone.
        const Original = window.Worker;
        window.Worker = class extends Original {
          constructor(url, options) {
            super(url, options);
            if (options?.name === "besprited-document") window.lastSocket = this;
          }
          close() {
            this.dispatchEvent(new MessageEvent("message", { data: { type: "close", code: 1006 } }));
          }
          postMessage(message, ...rest) {
            if (this !== window.lastSocket || typeof message !== "string")
              return super.postMessage(message, ...rest);
            if (!window.droppedJoin) {
              window.droppedJoin = true;
              this.close();
              return;
            }
            if (window.holdResume && JSON.parse(message).version) {
              window.holdResume = false;
              window.resumePeer = () => super.postMessage(message);
              return;
            }
            if (!window.halfRTT) return super.postMessage(message);
            setTimeout(() => super.postMessage(message), halfRTT);
          }
          set onmessage(callback) {
            super.onmessage = (event) => {
              if (this !== window.lastSocket || !window.halfRTT) return callback(event);
              setTimeout(() => {
                const wire = event.data.data;
                if (typeof wire === "string" && JSON.parse(wire).type === "reply")
                  window.lastAck = performance.timeOrigin + performance.now();
                callback(event);
              }, halfRTT);
            };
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
        if (!window.droppedJoin) throw Error("Expected a dropped initial join");
        await session.editor.executeOperation({ action: "list-layers" });
        const capture = await session.editor.executeOperation({ action: "capture" });
        const png = new DataView(capture.bytes);
        if (png.getUint32(16) !== 800 || png.getUint32(20) !== 650)
          throw Error("Unexpected startup viewport after focus loss");
      }, endpoint);
    }
    const restricted = await browser.newPage();
    await restricted.goto(origin);
    await restricted.evaluate(async (endpoint) => {
      const policy = document.createElement("meta");
      policy.httpEquiv = "Content-Security-Policy";
      policy.content = "worker-src 'none'";
      document.head.appendChild(policy);
      let connections = 0;
      window.WebSocket = class extends WebSocket {
        constructor(...args) { super(...args); ++connections; }
      };
      const rpc = exports.openDocumentTransport(endpoint, () => {}, () => {});
      try {
        const joined = await rpc.ready;
        if (connections !== 1 || joined.bytes.byteLength < 128)
          throw Error("Expected a verified checkpoint via the main thread");
      } finally {
        rpc.close();
      }
    }, endpoints[0]);
    await restricted.close();
    const local = await browser.newPage();
    await local.goto(origin);
    const bytes = fs.readFileSync(file).toString("base64");
    await local.evaluate(async (bytes) => {
      let failSave = false,
        revision = 0;
      const session = await exports.connectDocumentIframe(document.querySelector("iframe"), {
        transport: "in-process",
        options: {
          initial: Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)).buffer,
          onSave: ({ bytes }) => {
            if (failSave) throw new Error("Injected host failure");
            const view = new DataView(bytes);
            if (view.getUint32(0, true) !== bytes.byteLength || view.getUint16(4, true) !== 0xa5e0)
              throw new Error("Corrupt local checkpoint");
            return { revision: ++revision };
          },
        },
      });
      const result = await session.executeOperation({
        action: "paint",
        layer: 0,
        frame: 0,
        pixels: [{ x: 1, y: 1, rgba: [0, 255, 0, 255] }],
      });
      if (result.revision !== 1) throw Error("Missing local acknowledgment");
      await session.executeOperation({
        action: "structure",
        kind: "add-layer",
        name: "Ink",
        after: 0,
        expectedRevision: 1,
      });
      const tree = await session.executeOperation({ action: "list-layers" });
      if (tree.data.layers[1]?.name !== "Ink") throw Error("Local layer missing");
      await session.executeOperation({ action: "undo", steps: 1 });
      failSave = true;
      let refused = false;
      try {
        await session.executeOperation({ action: "save" });
      } catch (e) {
        if (!/could not save|injected host failure/i.test(e.message)) throw e;
        refused = true;
      }
      if (!refused) throw Error("Failed save was acknowledged");
      failSave = false;
      await session.executeOperation({ action: "save" });
      if (revision !== 4) throw Error("Unexpected local save count " + revision);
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
    let screenshot, start = -1;
    await pages[0].bringToFront();
    for (let attempt = 0; attempt < 25; attempt++) {
      screenshot = PNG.sync.read(await canvas.screenshot());
      for (let i = 0; i < screenshot.data.length; i += 4)
        if ((i / 4) % screenshot.width > 180 && screenshot.data.readUInt32BE(i) === 0x8b183aff) {
          start = i / 4;
          break;
        }
      if (start >= 0) break;
      await delay(50);
    }
    assert.ok(start >= 0);
    const x = (start % screenshot.width) + 20,
      y = Math.floor(start / screenshot.width) + 40;
    await canvas.focus();
    await delay(150);
    // Hold the actual brush intent, then force a stale revision. Inspect
    // the displayed pixels, since document queries exclude local previews.
    const painter = pages[0].frames()[1];
    const holdStroke = () => painter.evaluate(() => {
      delete window.rejectTestStroke;
      const send = Module.documentIntent;
      Module.documentIntent = (json) => {
        Module.documentIntent = send;
        window.rejectTestStroke = () => send(JSON.stringify({ ...JSON.parse(json), expectedRevision: 0 }));
      };
    });
    const checkStroke = async (color, entire = false) => {
      for (let attempt = 0; attempt < 25; attempt++) {
        const image = PNG.sync.read(await canvas.screenshot());
        let matches = true;
        for (let offset = entire ? 0 : 4; offset <= (entire ? 70 : 59); offset++)
          if (image.data.readUInt32BE(4 * (image.width * y + x + offset)) !== color) matches = false;
        if (matches) return;
        await delay(50);
      }
      assert.fail("Unexpected stroke pixels on the painting peer");
    };
    const rejectStroke = async () => {
      await painter.evaluate(() => window.rejectTestStroke());
      await pages[0].waitForFunction(() => errors.length);
      assert.deepEqual(await pages[0].evaluate(() => errors.splice(0)), ["Stale revision"]);
      await checkStroke(0x8b183aff, true);
      await check(1);
    };
    await holdStroke();
    await checkStroke(0x8b183aff);
    await pages[0].mouse.move(x, y);
    await pages[0].mouse.down();
    await pages[0].mouse.move(x + 70, y, { steps: 12 });
    await pages[0].mouse.up();
    await painter.waitForFunction(() => !!window.rejectTestStroke);
    await pages[0].mouse.move(x + 88, y + 32);
    await checkStroke(0xffffffff);
    await rejectStroke();

    // The 300 ms touch leave must not erase the last pixel while the
    // server is still deciding. Then switch back to a real mouse stroke.
    await holdStroke();
    await painter.evaluate(async ([x, y]) => {
      const canvas = document.querySelector("canvas");
      const finger = (type, dx) => canvas.dispatchEvent(new PointerEvent(type, {
        pointerType: "touch", pointerId: 12, clientX: x + dx, clientY: y,
        buttons: type === "pointerup" ? 0 : 1, bubbles: true, cancelable: true,
      }));
      finger("pointerdown", 0);
      for (let dx = 5; dx <= 70; dx += 5) {
        finger("pointermove", dx);
        await new Promise(requestAnimationFrame);
      }
      finger("pointerup", 70);
    }, [x, y]);
    await painter.waitForFunction(() => !!window.rejectTestStroke);
    await delay(450);
    await checkStroke(0xffffffff, true);
    await rejectStroke();

    await pages[0].mouse.move(x, y);
    await pages[0].mouse.down();
    await pages[0].mouse.move(x + 20, y, { steps: 12 });
    await pages[0].mouse.up();
    await check(2);
    await pages[1].bringToFront();
    let visible;
    for (let attempt = 0; attempt < 25; attempt++) {
      const second = PNG.sync.read(
        await pages[1].frameLocator("iframe").locator("canvas").screenshot(),
      );
      visible = second.data.readUInt32BE(4 * (second.width * y + x + 10));
      if (visible === 0xffffffff) break;
      await delay(50);
    }
    assert.equal(visible, 0xffffffff);
    await pages[0].bringToFront();
    await canvas.focus();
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
    await backend.executeOperation({
      action: "structure",
      kind: "add-group",
      name: "Room",
      after: 0,
      expectedRevision: 5,
    });
    await check(6);
    await pages[0].evaluate(() =>
      session.executeOperation({
        action: "structure",
        kind: "move-layer",
        index: 0,
        parent: 1,
        expectedRevision: 6,
      }),
    );
    await check(7);
    await backend.executeOperation({
      action: "set-layer-visibility",
      layerPath: "Room",
      visible: false,
    });
    await check(8);
    for (const peer of pages) {
      const tree = await peer.evaluate(() =>
        session.editor.executeOperation({ action: "list-layers" }).then((r) => r.data),
      );
      assert.equal(tree.layers[0].parentPath, "Room");
      assert.equal(tree.layers[0].effectiveVisible, false);
    }
    await backend.executeOperation({ action: "undo", steps: 1 });
    await check(9);
    const selectLayer = (peer, layer) =>
      peer.evaluate(
        (index) =>
          session.editor
            .executeOperation({ action: "set-layer-visibility", layer: index, select: true })
            .then(() => {}),
        layer,
      );
    await selectLayer(pages[0], 0);
    await selectLayer(pages[1], 1);
    const activeLayer = (peer) =>
      peer.evaluate(() =>
        session.editor
          .executeOperation({ action: "list-layers" })
          .then((r) => r.data.activeLayerIndex),
      );
    assert.deepEqual(await Promise.all(pages.map(activeLayer)), [0, 1]);
    await backend.executeOperation({
      action: "structure",
      kind: "insert-frame",
      index: 1,
      expectedRevision: 9,
    });
    await check(10);
    await pages[1].bringToFront();
    await pages[1].frameLocator("iframe").locator("canvas").focus();
    await pages[1].keyboard.press("ArrowRight");
    await pages[1].waitForFunction(
      async () =>
        (await session.editor.executeOperation({ action: "list-layers" })).data.activeFrame === 1,
      null,
      { timeout: 4000 },
    );
    assert.equal(
      await pages[0].evaluate(() =>
        session.editor.executeOperation({ action: "list-layers" }).then((r) => r.data.activeFrame),
      ),
      0,
    );
    await backend.executeOperation({ action: "undo", steps: 1 });
    await check(11);
    assert.deepEqual(await Promise.all(pages.map(activeLayer)), [0, 1]);
    await selectLayer(pages[1], 0);
    const activeFrame = (page) =>
      page.evaluate(() =>
        session.editor.executeOperation({ action: "list-layers" }).then((r) => r.data.activeFrame),
      );
    await backend.executeOperation({
      action: "structure",
      kind: "insert-frame",
      index: 0,
      expectedRevision: 11,
    });
    await check(12);
    assert.equal(await activeFrame(pages[0]), 1);
    await backend.executeOperation({
      action: "structure",
      kind: "move-frame",
      index: 1,
      after: 0,
      expectedRevision: 12,
    });
    await check(13);
    assert.equal(await activeFrame(pages[0]), 0);
    await backend.executeOperation({ action: "undo", steps: 1 });
    await check(14);
    assert.equal(await activeFrame(pages[0]), 1);
    await backend.executeOperation({ action: "undo", steps: 1 });
    await check(15);
    const status = await backend.getStatus();
    assert.equal(status.revision, 15);
    assert.equal(status.saved, 15);
    assert.equal(status.readerRevision, 15);
    assert.ok(status.writer.running && status.reader.running);
    assert.ok(status.writer.responseAgeMs >= 0);
    assert.equal(await activeFrame(pages[0]), 0);
    // A read-only viewer should see the authoritative frame without
    // downloading WASM, joining a Board or acquiring editing rights.
    const spectator = await (peerBrowser ?? browser).newPage();
    await spectator.addInitScript(() => {
      const NativeSocket = window.WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(...args) {
          super(...args);
          window.viewerSocket = this;
        }
      };
    });
    const assets = [];
    spectator.on("request", request => assets.push(request.url()));
    const menuEndpoint = { ...endpoints[2], document: "menu" };
    const artist = await createDocumentBackend(menuEndpoint);
    const guest = await createDocumentBackend({ ...menuEndpoint, token: viewerToken });
    try {
      await spectator.goto(appOrigin + "/#watch=menu");
      await spectator.fill("#key", viewerToken);
      await spectator.click("#login button");
      const verifyViewer = async revision => {
        await spectator.waitForFunction(n =>
          document.querySelector("output").textContent.endsWith("revision " + n) &&
          document.querySelector("main img")?.naturalWidth === 128, revision, { timeout: 12000 });
        const src = await spectator.locator("main img").getAttribute("src");
        const displayed = PNG.sync.read(Buffer.from(src.split(",")[1], "base64"));
        const actual = await artist.executeOperation({ action: "capture" });
        assert.deepEqual(displayed.data, PNG.sync.read(Buffer.from(actual.png, "base64")).data);
      };
      await verifyViewer(0);
      // Renewal without a new revision should still clear the offline
      // indicator and keep the previously decoded frame visible.
      await spectator.evaluate(() => window.viewerSocket.close(1000));
      await spectator.waitForFunction(() => document.querySelector("output").textContent.includes("disconnected"));
      await verifyViewer(0);
      assert.equal(await spectator.locator("iframe").count(), 0);
      assert.equal(await spectator.locator("[data-doc]").count(), 1);
      assert.ok(await spectator.locator("#save").isHidden());
      assert.ok(!assets.some(url => /besprited[.](wasm|data|html)/.test(url)));
      const paint = { action: "paint", layer: 0, pixels: [{ x: 4, y: 5, rgba: [2, 3, 4, 255] }] };
      await assert.rejects(guest.executeOperation(paint));
      await assert.rejects(guest.executeOperation({ action: "save" }));
      // A revision notification can precede decoding by several frames.
      await spectator.evaluate(() => {
        const image = document.querySelector("main img");
        const decode = image.decode.bind(image);
        image.decode = async () => {
          await new Promise(resolve => { window.releaseDecode = resolve; });
          await decode();
        };
      });
      // Change the document between panels using a separate editing peer.
      // The read-only MCP client must reject the whole sheet.
      let panels = 0;
      const review = new BespritedMcpServer({ backend: {
        async executeOperation(action) {
          if (++panels === 2) {
            assert.equal(action.expectedRevision, 0);
            await artist.executeOperation({ ...paint, expectedRevision: 0 });
          }
          return guest.executeOperation(action);
        },
      } });
      const rect = { x: 0, y: 0, width: 8, height: 8 };
      const sheet = async args => (await review.handlePayload({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "besprited_capture_region", arguments: { rects: [rect, rect], ...args } },
      })).result;
      const stale = await sheet({});
      assert.equal(stale.isError, true);
      assert.match(stale.content[0].text, /Stale revision/);
      assert.equal(stale.content.some(c => c.type === "image"), false);
      const fresh = await sheet({ minimumRevision: 1 });
      assert.equal(fresh.isError, false);
      assert.equal(fresh.structuredContent.revision, 1);
      assert.equal(fresh.structuredContent.panelCount, 2);
      for (const action of ["list-layers", "capture", "save"]) {
        await assert.rejects(artist.executeOperation({ action, expectedRevision: 0 }), /Stale revision/);
        await assert.rejects(artist.executeOperation({ action, minimumRevision: 2 }), /Minimum revision/);
        const result = await artist.executeOperation({ action, expectedRevision: 1 });
        assert.equal(result.revision, 1);
      }
      await spectator.waitForFunction(() => !!window.releaseDecode);
      assert.match(await spectator.locator("output").textContent(), /revision 0$/);
      await spectator.evaluate(() => window.releaseDecode());
      await verifyViewer(1);
      if (process.env.SHARED_STARTUP_RETRY) {
        // Lose the first response on one peer and both responses on another.
        // An edit arriving during the wait must survive the iframe reload.
        const recovering = await (peerBrowser ?? browser).newPage();
        const stalled = await browser.newPage();
        try {
          await Promise.all([recovering, stalled].map(async (page, index) => {
            await page.addInitScript((limit) => {
              if (window === top) {
                window.probes = 0;
                window.drops = 0;
                return;
              }
              const post = MessagePort.prototype.postMessage;
              MessagePort.prototype.postMessage = function (data, ...rest) {
                if (data?.type === "ready") parent.probes++;
                if (data?.type === "operation-result" && parent.drops < limit) {
                  parent.drops++;
                  return;
                }
                return post.call(this, data, ...rest);
              };
            }, index + 1);
            await page.goto(appOrigin + "/#edit=menu");
            await page.fill("#key", endpoints[index].token);
            await page.click("#login button");
            await page.waitForFunction(() => window.drops === 1);
            assert.ok(await page.locator("#save").isDisabled());
          }));
          await artist.executeOperation({
            action: "paint", frame: 0, layer: 0, expectedRevision: 1,
            pixels: [{ x: 5, y: 5, rgba: [19, 21, 23, 255] }],
          });
          await recovering.waitForFunction(() => !document.querySelector("#save").disabled,
            null, { timeout: 50000 });
          const result = await recovering.evaluate(async () => {
            const s = await sessions.get("menu").ready;
            const pixel = await s.editor.executeOperation({
              action: "inspect-document",
              query: { mode: "composite", x: 4, y: 5, width: 2, height: 1 },
            });
            return [window.probes, window.drops, s.editor.getRevision(), ...new Uint8Array(pixel.rawBytes)];
          });
          assert.deepEqual(result, [2, 1, 2, 2, 3, 4, 255, 19, 21, 23, 255]);
          assert.equal(await recovering.locator("aside").textContent(), "");
          await stalled.waitForFunction(() => document.querySelector("output").textContent.includes("retry"),
            null, { timeout: 50000 });
          assert.deepEqual(await stalled.evaluate(() => [window.probes, window.drops]), [2, 2]);
          assert.equal(await stalled.locator("iframe").count(), 0);
          assert.equal(await stalled.locator("aside div").count(), 1);
          assert.ok(await stalled.locator("#save").isDisabled());
          await stalled.click("[data-doc=menu]");
          await stalled.waitForFunction(() => !document.querySelector("#save").disabled);
          assert.equal(await stalled.evaluate(async () => (await sessions.get("menu").ready).editor.getRevision()), 2);
          assert.ok(await stalled.locator("#login").isHidden());
          assert.ok(await stalled.locator("aside").isHidden());
          console.log("Startup retry recovered queued edits and stopped after a second timeout");
        } finally {
          await recovering.close();
          await stalled.close();
        }
      }
      // Conflict recovery is an explicit, revision-bound structural edit.
      const author = await (peerBrowser ?? browser).newPage();
      await author.addInitScript(() => {
        if (window !== window.top) return;
        window.Worker = class extends Worker {
          constructor(url, options) {
            super(url, options);
            this.peer = options?.name === "besprited-document";
          }
          set onmessage(callback) {
            super.onmessage = event => {
              if (this.peer && window.dropCommit && typeof event.data.data === "string" &&
                  JSON.parse(event.data.data).type === "commit") {
                window.dropCommit = false;
                return;
              }
              if (this.peer && window.loseReply && typeof event.data.data === "string") {
                const reply = JSON.parse(event.data.data);
                if (reply.type === "reply" && reply.id === window.loseReply) {
                  window.lostRevision = reply.revision;
                  return;
                }
              }
              callback(event);
            };
          }
          postMessage(message, ...args) {
            if (this.peer && window.retryWires && typeof message === "string") {
              const request = JSON.parse(message);
              if (request.dependencies && window.retryWires.push(message) === 1) {
                this.dispatchEvent(new MessageEvent("message", { data: { type: "close", code: 1006 } }));
                return;
              }
              if (request.version && window.retryWires.length === 1) {
                window.releaseJoin = () => super.postMessage(message);
                return;
              }
            }
            return super.postMessage(message, ...args);
          }
        };
      });
      try {
        await author.goto(appOrigin + "/#edit=menu");
        await author.fill("#key", endpoints[0].token);
        await author.click("#login button");
        await author.waitForFunction(() => !document.querySelector("#save").disabled);
        await author.evaluate(async () => {
          window.recoverySession = await sessions.get("menu").ready;
          await recoverySession.submit({ action: "paint", frame: 0, native: true,
            pixels: [[0, 4, 5, 0xffffffff]] });
        });
        const overlapping = await artist.executeOperation({
          ...paint, pixels: [{ x: 4, y: 5, rgba: [5, 6, 7, 255] }],
        });
        await author.waitForFunction(n => recoverySession.editor.getRevision() === n, overlapping.revision);
        await author.evaluate(() => recoverySession.submit({ action: "save" }));
        await author.evaluate(async () => {
          try { await recoverySession.submit({ action: "undo" }); }
          catch (error) { if (error.message.includes("Conflict")) return; throw error; }
          throw Error("Overlapping undo was applied");
        });
        const undoPeer = await createDocumentBackend({ ...endpoints[0], document: "menu" });
        try {
          const service = new BespritedMcpServer({ backend: undoPeer });
          const { result } = await service.handlePayload({
            jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "besprited_undo", arguments: {} },
          });
          assert.equal(result.isError, true);
          assert.deepEqual(result.structuredContent, {
            revision: overlapping.revision, frame: 0, conflictRanges: [[0, 5, 4, 1]],
          });
        } finally {
          await undoPeer.close();
        }
        const conflicts = author.locator("aside details");
        assert.match(await conflicts.locator("summary").innerText(), /1 conflicting pixel .*Frame 1 .*Revision /);
        await conflicts.locator("summary").click();
        await conflicts.getByText("Layer 0 · y 5 · x 4").waitFor({ timeout: 3000 });
        await author.getByRole("button", { name: "Recover undo on hidden layers" }).click();
        await author.waitForFunction(() => document.querySelector("aside").textContent.includes("Hidden recovery layers created"));
        const actual = await artist.executeOperation({ action: "capture" });
        assert.equal(actual.revision, overlapping.revision + 1);
        assert.equal(actual.png, overlapping.png);
        const restored = await author.evaluate(async () => {
          const s = recoverySession;
          const tree = (await s.editor.executeOperation({ action: "list-layers" })).data;
          const layer = tree.layers.at(-1);
          await s.submit({ action: "structure", kind: "flags", index: layer.index, visible: true });
          const pixel = await s.editor.executeOperation({
            action: "inspect-document",
            query: { mode: "composite", x: 4, y: 5, width: 1, height: 1 },
          });
          return [tree.layers.length, layer.visible, ...new Uint8Array(pixel.rawBytes)];
        });
        assert.deepEqual(restored, [2, false, 2, 3, 4, 255]);
        console.log("Recovered inverse on a hidden replica layer without changing the composite");
        // Same-document navigation fires hashchange without a new login.
        // Cancelling must preserve the editor. Confirming must drop its
        // credentials and mount a fresh, non-editing view.
        const switchMode = hash => author.evaluate(value => { location.hash = value; }, hash);
        await switchMode("#watch=menu");
        await author.locator("#switch:modal").waitFor();
        await author.getByRole("button", { name: "Stay in editor" }).click();
        assert.equal(await author.evaluate(() =>
          location.hash === "#edit=menu" && recoverySession === sessions.get("menu").session
        ), true);
        await switchMode("#watch=menu");
        await author.click("#switch-confirm");
        await author.locator("#login").waitFor();
        assert.equal(await author.locator("iframe").count(), 0);
        assert.equal(await author.inputValue("#key"), "");
        assert.ok(await author.locator("#viewOnly").isChecked());
        await author.fill("#key", viewerToken);
        await author.click("#login button");
        await author.waitForFunction(() => document.querySelector("main img")?.naturalWidth > 0);
        assert.ok(await author.locator("#save").isHidden());
        await switchMode("#edit=menu");
        await author.locator("#login").waitFor();
        assert.equal(await author.locator("main img").count(), 0);
        assert.ok(await author.locator("#viewOnly").isEnabled());
        console.log("Same-tab Menu switches preserved the editor on cancel and required fresh sign-in");
        // The hidden recovery and visibility change require native undo
        // commands. Only the earlier raster edits may be skipped on join.
        await artist.executeOperation({ action: "save" });
        const probe = require("../dist/browser").openDocumentTransport(
          menuEndpoint, () => {}, () => {},
        );
        try {
          const snapshot = await probe.ready;
          assert.equal(snapshot.snapshotRevision, overlapping.revision);
          assert.equal(snapshot.changes.length, 2);
          assert.equal(snapshot.saved, overlapping.revision + 2);
        } finally {
          probe.close();
        }
        // A denied database must still allow comparison and recovery in this tab.
        await author.evaluate(() => {
          const open = IDBFactory.prototype.open;
          IDBFactory.prototype.open = function (name, ...rest) {
            if (name === "besprited-drafts") throw new DOMException("Storage disabled", "SecurityError");
            return open.call(this, name, ...rest);
          };
        });
        await author.fill("#key", endpoints[0].token);
        await author.click("#login button");
        await author.waitForFunction(() => !document.querySelector("#save").disabled);
        const replay = await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          const inspect = async () => {
            const tree = (await session.editor.executeOperation({ action: "list-layers" })).data;
            const pixel = await session.editor.executeOperation({
              action: "inspect-document",
              query: { mode: "composite", x: 4, y: 5, width: 1, height: 1 },
            });
            return [tree.layers.length, tree.layers.at(-1).visible, ...new Uint8Array(pixel.rawBytes)];
          };
          const result = [await inspect()];
          for (const action of ["undo", "undo", "redo", "redo"]) {
            await session.submit({ action });
            result.push(await inspect());
          }
          return result;
        });
        const hidden = [2, false, 5, 6, 7, 255];
        const visible = [2, true, 2, 3, 4, 255];
        assert.deepEqual(replay, [visible, hidden, [1, true, 5, 6, 7, 255], hidden, visible]);
        console.log("Compact raster join retained recovery layer undo and redo");
        const prior = await artist.executeOperation({ action: "capture" });
        await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          try {
            await session.submit({ action: "paint", native: true, frame: 0, expectedRevision: 0,
              pixels: [[0, 8, 7, 0xff332211], [0, 9, 7, 0xff665544]] });
          } catch (err) {
            if (/Stale revision/.test(err.message)) return;
            throw err;
          }
          throw Error("Stale draft accepted");
        });
        const unsent = author.locator("aside a[download]");
        await unsent.waitFor({ timeout: 5000 });
        const [file] = await Promise.all([author.waitForEvent("download", { timeout: 5000 }), unsent.click()]);
        const downloaded = JSON.parse(fs.readFileSync(await file.path(), "utf8"));
        assert.equal(downloaded.base, prior.revision);
        assert.ok(downloaded.id && downloaded.generation);
        assert.deepEqual(downloaded.intent.pixels[0], [0, 8, 7, 0xff332211]);
        assert.match(await unsent.locator("..").textContent(), /Only in this tab/);
        await author.getByRole("button", { name: "Compare stroke" }).click();
        await author.locator("#compare:modal").waitFor({ timeout: 5000 });
        const panels = await author.locator("#compare canvas").evaluateAll(nodes =>
          nodes.map(canvas => [...canvas.getContext("2d").getImageData(2, 2, 2, 1).data]));
        assert.deepEqual(panels[1], [17,34,51,255,68,85,102,255]);
        assert.notDeepEqual(panels[0], panels[1]);
        assert.equal((await artist.getStatus()).revision, prior.revision);
        // Another author commits while the comparison is still open.
        const newer = await artist.executeOperation({
          ...paint, pixels: [{ x: 12, y: 9, rgba: [53, 47, 68, 255] }],
        });
        await author.click("#keep");
        await author.waitForFunction(() => ![...document.querySelectorAll("aside button")]
          .find(b => b.textContent === "Compare stroke")?.disabled &&
          document.querySelector("aside").textContent.includes("Stale revision"));
        assert.equal((await artist.getStatus()).revision, newer.revision);
        await author.getByRole("button", { name: "Compare stroke" }).click();
        await author.locator("#compare:modal").waitFor({ timeout: 5000 });
        await author.click("#keep");
        await author.waitForFunction(() => document.querySelector("aside").textContent.includes("Stroke recovered"),
          null, { timeout: 5000 });
        const recovered = await artist.executeOperation({ action: "capture" });
        assert.equal(recovered.revision, newer.revision + 1);
        assert.equal(recovered.png, newer.png);
        const raw = await artist.executeOperation({ action: "inspect-document",
          query: { mode: "layer-raw", target: 2, x: 8, y: 7, width: 2, height: 1 } });
        assert.equal(raw.data.visible, false);
        assert.deepEqual([...Buffer.from(raw.rawBase64, "base64")], [17,34,51,255,68,85,102,255]);
        assert.equal(await author.getByRole("button", { name: "Discard draft" }).count(), 0);
        console.log("Recovered a rejected stroke on a hidden layer without changing the visible artwork");
        const burst = await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          const stroke = (x, color) => session.submit({
            action: "paint", native: true, frame: 0, pixels: [[0, x, 12, color]],
          });
          const replies = await Promise.allSettled([
            stroke(10, 0xff112233), stroke(11, 0xff112244), stroke(10, 0xff112255),
          ]);
          return replies.map(r => r.status === "fulfilled" ? r.value.revision : r.reason.message);
        });
        assert.deepEqual(burst, [1,2,3].map(n => recovered.revision + n));
        const readBurst = async () => {
          const result = await artist.executeOperation({ action: "inspect-document",
            query: { mode: "layer-raw", target: 0, x: 10, y: 12, width: 2, height: 1 } });
          return [...Buffer.from(result.rawBase64, "base64")];
        };
        assert.deepEqual(await readBurst(), [85,34,17,255,68,34,17,255]);
        await author.evaluate(async () => (await sessions.get("menu").ready).submit({ action: "undo" }));
        assert.deepEqual(await readBurst(), [51,34,17,255,68,34,17,255]);
        console.log("Queued overlapping native strokes committed in order with independent undo");
        await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          window.retryWires = [];
          const stroke = color => session.submit({ action: "paint", native: true, frame: 0,
            pixels: [[0, 10, 12, color]] }).then(r => r.revision, e => e.message);
          window.interrupted = Promise.all([stroke(0xff112266), stroke(0xff112277)]);
        });
        await author.waitForFunction(() => !!window.releaseJoin, null, { timeout: 5000 });
        const competing = await artist.executeOperation({
          ...paint, pixels: [{ x: 10, y: 12, rgba: [4, 5, 6, 255] }],
        });
        const retry = await author.evaluate(async () => {
          window.releaseJoin();
          return { result: await window.interrupted, wires: window.retryWires };
        });
        assert.equal(retry.wires.length, 2);
        assert.equal(retry.wires[0], retry.wires[1]);
        assert.equal(retry.result[0], competing.revision - 1);
        assert.match(retry.result[1], /Conflict at layer 0, pixel 10,12/);
        assert.deepEqual(await readBurst(), [4,5,6,255,68,34,17,255]);
        await author.getByRole("button", { name: "Discard draft" }).waitFor();
        console.log("Reconnected stroke kept its base and receipts and protected a competing edit");
        const limit = await author.evaluate(async () => {
          window.retryWires = undefined;
          const session = await sessions.get("menu").ready;
          const results = await Promise.allSettled(Array.from({ length: 65 }, (_, i) =>
            session.submit({ action: "paint", native: true, frame: 0, pixels: [[0, 10, 12, 0xffaabb00 + i]] })));
          return results.map(r => r.status === "fulfilled" ? r.value.revision : r.reason.message);
        });
        assert.deepEqual(limit.slice(0, 64), Array.from({ length: 64 }, (_, i) => competing.revision + i + 1));
        assert.match(limit[64], /queue full/);
        assert.deepEqual(await readBurst(), [63,187,170,255,68,34,17,255]);
        assert.equal(await author.getByRole("button", { name: "Discard draft" }).count(), 2);
        console.log("Queue retained the 65th stroke as a draft after 64 ordered commits");
        // Re-enable profile storage. Lose the first acknowledgment, then
        // reload with two untransmitted gestures in reverse UUID order.
        const reopenMenu = async () => {
          await author.reload();
          await author.fill("#key", endpoints[0].token);
          await author.click("#login button");
          await author.waitForFunction(() => !document.querySelector("#save").disabled);
        };
        await reopenMenu();
        const ids = await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()].sort().reverse();
          window.loseReply = ids[0];
          window.written = 0;
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function (...args) {
            if (this.name === "strokes")
              this.transaction.addEventListener("complete", () => window.written++);
            return put.apply(this, args);
          };
          const original = crypto.randomUUID;
          let i = 0;
          crypto.randomUUID = () => ids[i++];
          try {
            for (const color of [0xffaa1111, 0xffaa2222, 0xffaa3333])
              void session.submit({ action: "paint", native: true, frame: 0, pixels: [[0, 10, 12, color]] });
          } finally {
            crypto.randomUUID = original;
          }
          return ids;
        });
        await author.waitForFunction(() => window.written === 3 && window.lostRevision, null, { timeout: 5000 });
        const committed = await author.evaluate(() => window.lostRevision);
        await reopenMenu();
        await author.waitForFunction(() => document.querySelectorAll("aside a[download]").length === 2);
        assert.deepEqual(await author.locator("aside a[download]").evaluateAll(links => links.map(a => a.download)),
          ids.slice(1).map(id => "menu-" + id + ".json"));
        assert.equal((await artist.getStatus()).revision, committed);
        assert.deepEqual(await readBurst(), [17,17,170,255,68,34,17,255]);
        console.log("Reload reconciled the lost receipt and preserved drawing order for two unsent strokes");
        // A receipt cannot stand in for a missing replica commit.
        const acknowledged = await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          window.dropCommit = true;
          const reply = await session.submit({ action: "paint", native: true, frame: 0,
            pixels: [[0, 10, 12, 0xffaa4444]] });
          return [reply.revision, session.editor.getRevision()];
        });
        assert.deepEqual(acknowledged, [committed + 1, committed + 1]);
        assert.equal((await artist.getStatus()).revision, committed + 1);
        // With no pending local request, the next peer commit exposes the gap.
        await author.evaluate(() => { window.dropCommit = true; });
        for (const x of [10, 11])
          await artist.executeOperation({ ...paint, pixels: [{ x, y: 12, rgba: [x, 6, 8, 255] }] });
        await author.waitForFunction(rev => sessions.get("menu").session.editor.getRevision() === rev,
          committed + 3, { timeout: 5000 });
        const pixels = await author.evaluate(async () => {
          const session = await sessions.get("menu").ready;
          const result = await session.editor.executeOperation({ action: "inspect-document",
            query: { mode: "layer-raw", target: 0, x: 10, y: 12, width: 2, height: 1 } });
          return [...new Uint8Array(result.rawBytes)];
        });
        assert.deepEqual(pixels, [10,6,8,255,11,6,8,255]);
        assert.deepEqual(pixels, await readBurst());
        assert.equal(await author.locator("aside a[download]").count(), 2);
        console.log("Missing local and peer commits replayed before acknowledgment and convergence");
      } finally {
        await author.close();
      }
    } finally {
      await spectator.close();
      await artist.close();
      await guest.close();
    }
    const viewer = await browser.newPage();
    await viewer.addInitScript(() =>
      Object.defineProperty(window, "SharedArrayBuffer", { value: undefined }),
    );
    await viewer.goto(appOrigin);
    await viewer.fill("#key", endpoints[1].token);
    await viewer.click("form button");
    await viewer.waitForFunction(() => document.querySelector("main img")?.naturalWidth > 0, null, {
      timeout: 10000,
    });
    assert.equal(await viewer.locator("iframe").count(), 0);
    assert.ok(await viewer.locator("#save").isDisabled());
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
    const progress = (revision, saved) => workshop.waitForFunction(
      ([revision, saved]) => {
        const line = document.querySelector("#revisions");
        return !line.hidden && line.textContent ===
          `Revision ${revision} · Saved ${saved} · ${revision - saved} pending`;
      },
      [revision, saved],
      { timeout: 10000 },
    );
    await progress(0, 0);
    // A different author changes a hidden document, then saves it
    // while we watch. Neither event should affect the other tab.
    const peer = require("../dist/browser").openDocumentTransport(
      { ...endpoints[2], document: "components" }, () => {}, () => {}, true,
    );
    try {
      await peer.ready;
      await peer.request({ action: "structure", kind: "add-layer", name: "Private export test" }, 0);
      await workshop.waitForFunction(() => sessions.get("components").progress?.revision === 1);
      await progress(0, 0);
      await workshop.click("[data-doc=components]");
      await progress(1, 0);
      await peer.request({ action: "save" }, 1);
      await progress(1, 1);
      await peer.request({ action: "undo", steps: 1 }, 1);
      await progress(2, 1);
      await peer.request({ action: "save" }, 2);
      await progress(2, 2);
      await workshop.click("[data-doc=kitchen]");
      await progress(0, 0);
    } finally {
      peer.close();
    }
    await workshop.click("#structure");
    await workshop.fill('[name="titleText"]', "Private smoke layer");
    await workshop.click("dialog button:not([type])");
    await workshop.waitForFunction(
      () => document.querySelector("output").textContent === "Edited revision 1",
      null,
      { timeout: 10000 },
    );
    await progress(1, 0);
    await workshop.click("#save");
    await workshop.waitForFunction(
      () => document.querySelector("output").textContent === "Saved revision 1",
      null,
      { timeout: 10000 },
    );
    await progress(1, 1);
    await viewer.waitForFunction(
      () => document.querySelector("output").textContent.endsWith("revision 1"),
      null,
      { timeout: 10000 },
    );
    await viewer.close();
    // Simulate a profile that can open the database but cannot commit a write.
    await workshop.evaluate(async () => {
      const session = await sessions.get("kitchen").ready;
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        if (this.name === "besprited-drafts" && args[1] === "readwrite")
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        return transaction.apply(this, args);
      };
      try {
        await session.submit({ action: "paint", frame: 0, native: true,
          pixels: [[0, 1, 1, 1]], expectedRevision: 0 });
        throw Error("Stale paint accepted");
      } catch (e) {
        if (!/Stale revision/.test(e.message)) throw e;
      }
    });
    const transient = workshop.getByRole("button", { name: "Discard draft" });
    await transient.waitFor({ timeout: 5000 });
    assert.match(await transient.locator("..").textContent(), /Only in this tab/);
    await transient.click();
    await transient.waitFor({ state: "detached", timeout: 5000 });
    await workshop.reload();
    await workshop.fill("#key", endpoints[0].token);
    await workshop.click("form button");
    await progress(1, 1);
    assert.equal(await transient.count(), 0);
    console.log("Quota failure retained the full draft in memory and allowed discard");
    // A rejected optimistic stroke survives a new browser session on this profile.
    await workshop.evaluate(async () => {
      const session = await sessions.get("kitchen").ready;
      const tree = (await session.submit({ action: "layers" })).data;
      const layer = tree.layers.find(l => l.name === "Private smoke layer").index;
      try {
        await session.submit({
          action: "paint",
          frame: 0,
          native: true,
          pixels: [[layer, 1, 1, tree.indexed ? 1 : 0xff332211],
                   [layer, 2, 1, tree.indexed ? tree.transparentIndex : 0]],
          expectedRevision: 0,
        });
      } catch (e) {
        if (/Stale revision/.test(e.message)) return;
        throw e;
      }
      throw Error("Stale paint accepted");
    });
    const discard = workshop.getByRole("button", { name: "Discard draft" });
    await discard.waitFor({ timeout: 5000 });
    await workshop.getByRole("button", { name: "Compare stroke" }).click();
    await workshop.locator("#compare:modal").waitFor({ timeout: 5000 });
    const compared = await workshop.locator("#compare canvas").evaluateAll(nodes =>
      nodes.map(canvas => [...canvas.getContext("2d").getImageData(1, 1, 2, 1).data]));
    assert.deepEqual(compared[0], Array(8).fill(0));
    assert.ok(compared[1][3] > 0);
    assert.deepEqual(compared[1].slice(4), [0, 0, 0, 0]);
    await workshop.click("#back");
    await progress(1, 1);
    // Fill a phone-sized panel with the same row layout before reloading.
    await workshop.setViewportSize({ width: 375, height: 549 });
    await workshop.evaluate(() => {
      const panel = document.querySelector("aside");
      const row = panel.querySelector("a").parentElement;
      for (let i = 1; i < 12; i++) panel.append(row.cloneNode(true));
      panel.scrollTop = panel.scrollHeight;
      const last = panel.lastElementChild.querySelector("button").getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      if (panel.scrollTop <= 0 || bounds.height > innerHeight / 4 + 1 ||
          last.top < bounds.top - 1 || last.bottom > bounds.bottom + 1 ||
          document.querySelector("iframe:not([hidden])").offsetHeight < 150)
        throw Error("Draft list blocked the editor or last discard button");
    });
    await workshop.setViewportSize({ width: 1024, height: 720 });
    // A damaged neighboring ciphertext must not hide the good draft.
    const draftKeys = (damage) => workshop.evaluate(async (damage) => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open("besprited-drafts");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction("strokes", damage ? "readwrite" : "readonly");
          const store = tx.objectStore("strokes");
          const keys = store.getAllKeys();
          keys.onsuccess = () => {
            if (!damage) return;
            const prefix = keys.result[0].split("/")[0];
            store.put({ iv: new Uint8Array(12), encrypted: new ArrayBuffer(16) }, prefix + "/!");
          };
          tx.oncomplete = () => resolve(keys.result);
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    }, damage);
    const [goodKey] = await draftKeys(true);
    await workshop.reload();
    await workshop.fill("#key", endpoints[0].token);
    await workshop.click("form button");
    await discard.waitFor({ timeout: 10000 });
    assert.ok((await workshop.locator("aside a").getAttribute("download")).startsWith("kitchen-"));
    assert.match(await workshop.locator("aside").textContent(), /Unreadable drafts retained.*1/);
    await workshop.waitForFunction(() => !document.querySelector("#save").disabled, null, {
      timeout: 10000,
    });
    // A revoked session must stop retrying. After the owner restores access,
    // explicitly selecting that tab should open a fresh, verified replica.
    const originalConfig = fs.readFileSync(cfg);
    const revoked = JSON.parse(originalConfig);
    const user = createHash("sha256").update(endpoints[0].token).digest("hex");
    delete revoked.principals[user].access.kitchen;
    const replaceConfig = (data) => {
      fs.writeFileSync(cfg + ".next", data);
      fs.renameSync(cfg + ".next", cfg);
    };
    replaceConfig(JSON.stringify(revoked));
    // Idle sessions recheck access every second. Clicking Save here can
    // race that check and wait forever on a correctly disabled button.
    await workshop.waitForFunction(
      () => document.querySelector("output").textContent.includes("select the tab to reopen"),
      null,
      { timeout: 10000 },
    );
    assert.ok(await workshop.locator("#revisions").isHidden());
    assert.ok(await workshop.locator("#save").isDisabled());
    replaceConfig(originalConfig);
    await workshop.click("[data-doc=kitchen]");
    await workshop.waitForFunction(() => !document.querySelector("#save").disabled, null, {
      timeout: 10000,
    });
    assert.equal(await workshop.locator("iframe").count(), 1);
    // A fresh replica must rebind the restored draft to its new database handle.
    assert.equal(await discard.count(), 1);
    await discard.click();
    await discard.waitFor({ state: "detached", timeout: 5000 });
    assert.deepEqual(await draftKeys(false), [goodKey.split("/")[0] + "/!"]);
    console.log("Restored one draft across reauthorization and retained the damaged record");
    await workshop.click("#save");
    await workshop.waitForFunction(
      () => document.querySelector("output").textContent === "Saved revision 1",
      null,
      { timeout: 10000 },
    );
    if (process.env.TEST_COPY === "1" || (!process.env.TEST_BOARD && !process.env.TEST_COMPONENTS)) {
      const src = await createDocumentBackend({ ...endpoints[2], document: "components" });
      const dest = await createDocumentBackend({ ...endpoints[2], document: "kitchen" });
      try {
        const layers = async doc => (await doc.executeOperation({ action: "list-layers" })).data;
        const layer = (await layers(dest)).layers.find(l => l.name === "Private smoke layer").index;
        await src.executeOperation({ action: "structure", kind: "add-layer", name: "Copy source", expectedRevision: 2 });
        const tree = await layers(src);
        const input = tree.layers.find(l => l.name === "Copy source").index;
        const pixels = Array.from({ length: 6 }, (_, i) => ({
          x: i % 3, y: Math.floor(i / 3),
          ...(tree.indexed ? { paletteIndex: i + 1 } : { rgba: [55, i, 90, 255] }),
        }));
        await src.executeOperation({ action: "paint", layer: input, pixels, expectedRevision: 3 });
        const source = await src.getStatus();
        const read = async (doc, x, y, onlyLayers) => (await doc.executeOperation({
          action: "inspect-document", query: { mode: "composite", frame: 0, x, y, width: 3, height: 2, onlyLayers },
        })).rawBase64;
        const expected = await read(src, 0, 0);
        const original = await read(dest, 4, 5, [layer]);
        assert.notEqual(expected, original);
        await workshop.click("[data-doc=components]");
        await progress(4, 4);
        await workshop.click("[data-doc=kitchen]");
        await progress(1, 1);
        await workshop.click("#copy");
        const dialog = workshop.locator("#copy-dialog");
        await dialog.locator("[name=layer]").selectOption(String(layer));
        for (const [name, value] of Object.entries({ width: 3, height: 2, destX: 4, destY: 5 }))
          await dialog.locator("[name=" + name + "]").fill(String(value));
        await dialog.locator("[type=submit]").click();
        await progress(2, 1);
        assert.equal(await read(dest, 4, 5, [layer]), expected);
        await workshop.evaluate(() => sessions.get("kitchen").session.submit({ action: "undo" }));
        await progress(3, 1);
        assert.equal(await read(dest, 4, 5, [layer]), original);
        const mcp = new BespritedMcpServer({ backend: dest });
        const copy = async overrides => (await mcp.handlePayload({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "besprited_copy_region", arguments: {
              sourceDocument: "components", sourceGeneration: source.generation, sourceRevision: 4,
              sourceFrame: 0, x: 0, y: 0, width: 3, height: 2, destX: 4, destY: 5,
              layer, frame: 0, expectedRevision: 3, ...overrides,
            },
          },
        })).result;
        for (const invalid of [{ sourceRevision: 3 }, { sourceGeneration: "old" }, { expectedRevision: 2 },
                               { x: tree.width - 1 }, { destX: 65535 }, { width: 32769 }, { url: "invalid" }]) {
          const rejected = await copy(invalid);
          assert.equal(rejected.isError, true, JSON.stringify(invalid));
          assert.equal((await dest.getStatus()).revision, 3);
        }
        const denied = await createDocumentBackend({ ...endpoints[2], document: "menu", token: viewerToken });
        try {
          await assert.rejects(denied.copyRegion({
            sourceDocument: "components", sourceRevision: 4, sourceFrame: 0,
            x: 0, y: 0, width: 3, height: 2, destX: 4, destY: 5, frame: 0, layer: 0, expectedRevision: 3,
          }), /connection closed/i);
        } finally {
          await denied.close();
        }
        const applied = await copy({});
        assert.equal(applied.isError, false, JSON.stringify(applied.content));
        assert.equal(applied.structuredContent.revision, 4);
        assert.equal(await read(dest, 4, 5, [layer]), expected);
        assert.equal((await dest.getStatus()).saved, 1);
        await dest.executeOperation({ action: "save", expectedRevision: 4 });
        await dest.executeOperation({ action: "undo", steps: 1 });
        assert.equal(await read(dest, 4, 5, [layer]), original);
        assert.equal((await src.getStatus()).revision, 4);
        assert.equal(await read(src, 0, 0), expected);
        console.log("Workshop and MCP copied six pinned pixels with separate one-step undo");
        if (process.env.TEST_COPY_LIMIT === "1") {
          const block = { width: 256, height: 128 };
          const inspectBlock = async (doc, onlyLayers) => (await doc.executeOperation({
            action: "inspect-document",
            query: { mode: "composite", x: 0, y: 0, ...block, onlyLayers },
          })).rawBase64;
          const before = await inspectBlock(dest, [layer]);
          const pixels = await inspectBlock(src);
          const result = await copy({ ...block, destX: 0, destY: 0, expectedRevision: 5 });
          assert.equal(result.isError, false, JSON.stringify(result.content));
          assert.equal(result.structuredContent.pixels, 32768);
          assert.equal(result.structuredContent.revision, 6);
          assert.equal(await inspectBlock(dest, [layer]), pixels);
          await dest.executeOperation({ action: "save", expectedRevision: 6 });
          assert.equal((await dest.executeOperation({ action: "undo", steps: 1 })).revision, 7);
          assert.equal(await inspectBlock(dest, [layer]), before);
          console.log("32,768 pixels matched the source, saved and reversed in one transaction");
        }
      } finally {
        await src.close();
        await dest.close();
      }
    }
    const minutes = Number(process.env.SHARED_SOAK_MINUTES || 0);
    let revision = 15;
    const samples = Number(process.env.SHARED_LATENCY_SAMPLES || 0);
    if (samples) {
      await pages[1].bringToFront();
      const image = PNG.sync.read(
        await pages[1].frameLocator("iframe").locator("canvas").screenshot(),
      );
      let offset = -1;
      for (let i = 0; i < image.data.length; i += 4)
        if ((i / 4) % image.width > 150 && image.data.readUInt32BE(i) === 0x00ff00ff) {
          offset = i / 4;
          break;
        }
      assert.ok(offset >= 0, "Green reference pixel missing");
      const pos = { x: offset % image.width, y: Math.floor(offset / image.width) };
      const metrics = { ack: [], remoteDraw: [], save: [] };
      for (const page of pages) await page.evaluate(() => (window.halfRTT = 25));
      for (let i = 0; i < samples; i++) {
        const color = i === samples - 1 ? [0, 255, 0, 255] : [i % 256, 173, 60, 255];
        await pages[1].evaluate(
          (p) => {
            window.probe = p;
          },
          { ...pos, color },
        );
        const timing = await pages[0].evaluate(async ([r, g, b]) => {
          const start = performance.timeOrigin + performance.now();
          const edit = await session.submit({
            action: "paint",
            native: false,
            frame: 0,
            pixels: [[0, 1, 1, (r | (g << 8) | (b << 16) | (255 << 24)) >>> 0]],
          });
          return { start, ack: lastAck, rev: edit.revision };
        }, color);
        assert.equal(timing.rev, ++revision);
        metrics.ack.push(timing.ack - timing.start);
        await pages[1].waitForFunction(() => probe.at, null, { timeout: 2000 });
        metrics.remoteDraw.push((await pages[1].evaluate(() => probe.at)) - timing.start);
        const save = await pages[0].evaluate(async () => {
          const start = performance.now();
          await session.submit({ action: "save" });
          return performance.now() - start;
        });
        metrics.save.push(save);
        await check(revision);
      }
      for (const page of pages)
        await page.evaluate(() => {
          window.halfRTT = 0;
          window.probe = null;
        });
      const percentiles = (values) =>
        [50, 95, 99].map((p) =>
          Number(
            [...values].sort((a, b) => a - b)[Math.ceil((p * values.length) / 100) - 1].toFixed(2),
          ),
        );
      console.log(
        "50ms simulated RTT p50/p95/p99 ms",
        Object.fromEntries(
          Object.entries(metrics).map(([key, values]) => [key, percentiles(values)]),
        ),
      );
      if (process.env.SHARED_LATENCY_REPORT)
        fs.writeFileSync(process.env.SHARED_LATENCY_REPORT, JSON.stringify(metrics));
      assert.ok(percentiles(metrics.remoteDraw)[1] < 150, "Slow remote WebGL draw");
    }
    if (process.env.SHARED_FREEZE_SECONDS) {
      const seconds = Number(process.env.SHARED_FREEZE_SECONDS);
      assert.ok(seconds > Number(process.env.SHARED_SESSION_SECONDS || 900));
      const profile = path.join(root, "suspension");
      const chrome = spawn(process.env.CHROMIUM || chromium.executablePath(), [
        `--user-data-dir=${profile}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--use-angle=swiftshader",
        "about:blank",
      ], { stdio: "ignore" });
      const exited = new Promise((resolve) => {
        chrome.once("exit", resolve);
        chrome.once("error", resolve);
      });
      let isolated;
      try {
        // Playwright's default focus emulation prevents Chrome from freezing.
        const info = path.join(profile, "DevToolsActivePort");
        for (let n = 0; n < 100 && !fs.existsSync(info); n++) await delay(100);
        const [port, socket] = fs.readFileSync(info, "utf8").split("\n");
        isolated = await chromium.connectOverCDP(`ws://127.0.0.1:${port}${socket}`, {
          noDefaults: true,
        });
        const [context] = isolated.contexts();
        const page = await context.newPage();
        await page.addInitScript(() => {
          const Original = window.Worker;
          window.Worker = class extends Original {
            constructor(url, options) {
              super(url, options);
              if (options?.name === "besprited-document") window.lastSocket = this;
            }
          };
        });
        await page.goto(origin);
        await page.evaluate(async (endpoint) => {
          window.session = await exports.connectDocumentIframe(document.querySelector("iframe"), {
            transport: "network",
            endpoint,
          });
          await session.editor.executeOperation({ action: "list-layers" });
        }, endpoints[0]);
        const cdp = await page.context().newCDPSession(page);
        await page.evaluate(() => {
          window.beforeFreeze = lastSocket;
          window.lifecycle = [];
          for (const event of ["freeze", "resume"])
            document.addEventListener(event, () => lifecycle.push(event), { once: true });
        });
        const cover = await context.newPage();
        await cover.bringToFront();
        await page.waitForFunction(() => document.hidden, null, { polling: 50, timeout: 5000 });
        const started = performance.now();
        await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
        try {
          console.log("Freezing Chrome for", seconds, "seconds at revision", revision);
          for (const red of [11, 22]) {
            if (red === 22) await delay(seconds * 1000);
            const edit = await backend.executeOperation({
              action: "paint",
              layer: 0,
              frame: 0,
              pixels: [{ x: 54, y: 53, rgba: [red, 41, 74, 255] }],
            });
            assert.equal(edit.revision, ++revision);
            await check(revision);
          }
        } finally {
          await cdp.send("Page.setWebLifecycleState", { state: "active" });
          await cdp.detach();
        }
        await page.bringToFront();
        await page.waitForFunction((r) => session.editor.getRevision() === r, revision, {
          timeout: 10000,
        });
        const result = await page.evaluate(async () => {
          const saved = await session.submit({ action: "save" });
          const pixel = await session.editor.executeOperation({
            action: "inspect-document",
            query: { mode: "composite", x: 54, y: 53, width: 1, height: 1 },
          });
          return {
            lifecycle,
            renewed: beforeFreeze !== lastSocket,
            saved: saved.saved,
            rgba: [...new Uint8Array(pixel.rawBytes)],
          };
        });
        assert.deepEqual(result, {
          lifecycle: ["freeze", "resume"],
          renewed: true,
          saved: revision,
          rgba: [22, 41, 74, 255],
        });
        console.log("Resumed Chrome after", Math.round(performance.now() - started), "ms", result);
      } finally {
        await isolated?.close();
        chrome.kill();
        await exited;
      }
    }
    if (process.env.SHARED_LONG_RESUME) {
      // Hold one peer offline for more changes than the live message limit.
      await pages[1].evaluate(() => {
        window.holdResume = true;
        lastSocket.close();
        window.renewalSave = session.submit({ action: "save" });
      });
      await pages[1].waitForFunction(() => window.resumePeer !== undefined, null, {
        timeout: 3000,
      });
      await pages[0].evaluate(async () => {
        for (let n = 0; n < 150; n++) {
          await session.submit({
            action: "paint",
            native: false,
            frame: 0,
            pixels: [[0, 50, 50, (n | 0xff001100) >>> 0]],
          });
          await new Promise((r) => setTimeout(r, 10));
        }
      });
      revision += 150;
      await pages[1].evaluate(() => resumePeer());
      assert.equal(await pages[1].evaluate(async () => (await renewalSave).saved), revision);
      await check(revision);
      const color = await pages[1].evaluate(async () => {
        const sample = await session.editor.executeOperation({
          action: "inspect-document",
          query: { mode: "composite", x: 50, y: 50, width: 1, height: 1 },
        });
        return [...new Uint8Array(sample.rawBytes)];
      });
      assert.deepEqual(color, [149, 17, 0, 255]);
    }
    if (minutes > 0) {
      const started = performance.now(),
        deadline = started + minutes * 60000;
      const metrics = {
        cycles: 0,
        rev: revision,
        reconnects: 0,
        largeEdits: 0,
        projectSaves: [],
        save: [],
        apply: [],
        capture: [],
        edits: [],
      };
      const report = process.env.SHARED_REPORT;
      const measure = async (key, job) => {
        const begin = performance.now();
        const result = await job();
        metrics[key].push(performance.now() - begin);
        return result;
      };
      let nextSave = started;
      const indexed = await Promise.all(
        ["kitchen", "components"].map((document) =>
          createDocumentBackend({ ...endpoints[2], document }),
        ),
      );
      try {
        // Give both real copies independent work before every save barrier.
        // MCP paint saves implicitly, so use the browser gesture path here.
        const projects = ["kitchen", "components"];
        for (const name of projects) {
          await workshop.click("[data-doc=" + name + "]");
          await workshop.waitForFunction(id => sessions.get(id)?.opened, name);
        }
        const targets = await workshop.evaluate(async names => Promise.all(names.map(async name => {
          const session = sessions.get(name).session;
          const title = "Soak " + crypto.randomUUID();
          await session.submit({ action: "structure", kind: "add-layer", name: title,
            expectedRevision: session.editor.getRevision() });
          const { data } = await session.submit({ action: "layers" });
          const layer = data.layers.find(l => l.name === title).index;
          const colors = data.indexed ? [1, 2, 3, 4].filter(c => c !== data.transparentIndex) :
            [0xff302010, 0xff604050, 0xff705060];
          return { name, title, layer, colors };
        })), projects);
        const verify = path.join(root, "verify-saves.lua");
        fs.writeFileSync(verify, `
          for _,key in ipairs({"kitchen","components"}) do
            local sprite = app.open(app.params[key])
            assert(sprite)
            local found = false
            for _,layer in ipairs(sprite.layers) do
              if layer.name == app.params[key.."Layer"] then
                local cel = layer:cel(1)
                local pixel = cel.image:getPixel(1-cel.position.x, 1-cel.position.y)
                assert(pixel == tonumber(app.params[key.."Pixel"]))
                found = true
              end
            end
            assert(found)
          end
          print("Verified both project files")
        `);
        while (performance.now() < deadline) {
          const n = metrics.cycles;
          const tab = n % 2 ? "components" : "kitchen";
          await workshop.click("[data-doc=" + tab + "]");
          await workshop.waitForFunction(() => !document.querySelector("#save").disabled, null, {
            timeout: 10000,
          });
          if (n % 10 === 0) {
            await pages[1].evaluate(() => lastSocket.close());
            metrics.reconnects++;
          }
          // Cross the binary commit threshold during each verified resume.
          const large = n % 10 === 0;
          const x = large ? 0 : 32 + (n % 32);
          const width = large ? 128 : 1;
          const height = large ? 16 : 1;
          const at = performance.now();
          const color = [n % 255, 128, 255, 255];
          const patch = {
            action: "paint",
            frame: 0,
            layer: 0,
            pixels: Array.from({ length: width * height }, (_, i) => ({
              x: x + (i % width), y: 80 + Math.floor(i / width), rgba: color,
            })),
          };
          const [receipt] = await Promise.all([
            measure("edits", () => backend.executeOperation(patch)),
            measure("capture", () => indexed[n % 2].executeOperation({ action: "capture" })),
          ]);
          assert.equal(receipt.revision, ++revision);
          await check(revision);
          metrics.apply.push(performance.now() - at);
          for (const peer of pages) {
            await peer.evaluate(async ({ x, width, height, color }) => {
              const result = await session.editor.executeOperation({
                action: "inspect-document",
                query: { mode: "composite", x, y: 80, width, height },
              });
              const bytes = new Uint8Array(result.rawBytes);
              if (bytes.length !== width * height * 4 || bytes.some((v, i) => v !== color[i % 4]))
                throw Error("Shared paint did not converge across the entire patch");
            }, { x, width, height, color });
          }
          if (large) metrics.largeEdits++;
          if (performance.now() >= nextSave) {
            const round = metrics.projectSaves.length;
            const expected = await workshop.evaluate(async ({ targets, round }) =>
              Promise.all(targets.map(async ({ name, layer, colors }, i) => {
                const session = sessions.get(name).session;
                const base = session.editor.getRevision();
                const paint = color => session.submit({
                  action: "paint", native: true, frame: 0, pixels: [[layer, 1, 1, color]],
                });
                const pixel = colors[(round + i) % 2];
                const [, last] = await Promise.all([paint(colors[2]), paint(pixel)]);
                if (last.revision !== base + 2) throw Error("Queued project strokes did not commit in order");
                return { revision: last.revision, pixel };
              })), { targets, round });
            const states = await Promise.all(indexed.map(agent => agent.getStatus()));
            for (const [i, state] of states.entries()) {
              assert.equal(state.revision, expected[i].revision);
              assert.ok(state.saved < state.revision);
            }
            const result = await measure("save", () =>
              Promise.all([
                backend.executeOperation({ action: "save" }),
                ...indexed.map((agent) => agent.executeOperation({ action: "save" })),
              ]),
            );
            assert.equal(result[0].data.saved, revision);
            assert.ok(metrics.save.at(-1) < 4000);
            const args = ["-b"];
            for (const [i, { name, title }] of targets.entries()) {
              assert.equal(result[i + 1].data.saved, expected[i].revision);
              args.push("--script-param", name + "=" + [kitchen, components][i],
                "--script-param", name + "Layer=" + title,
                "--script-param", name + "Pixel=" + expected[i].pixel);
            }
            const checkFiles = execFileSync(process.env.ASEPRITE || "aseprite",
              [...args, "--script", verify], { encoding: "utf8", timeout: 10000 });
            assert.match(checkFiles, /Verified both project files/);
            metrics.projectSaves.push(expected);
            nextSave += 30000;
          }
          metrics.rev = revision;
          metrics.cycles++;
          metrics.elapsedMs = performance.now() - started;
          if (report) fs.writeFileSync(report, JSON.stringify(metrics));
          if (n % 10 === 0)
            console.log(
              "Verified cycle",
              n + 1,
              "revision",
              revision,
              "elapsed",
              Math.round(metrics.elapsedMs / 1000),
            );
          await delay(
            Math.max(0, Math.min(deadline, started + metrics.cycles * 3000) - performance.now()),
          );
        }
      } finally {
        await Promise.all(indexed.map((agent) => agent.close()));
      }
      metrics.elapsedMs = performance.now() - started;
      metrics.finished = true;
      if (report) fs.writeFileSync(report, JSON.stringify(metrics));
    }
    await peerBrowser?.close();
    await browser.close();
    const saved = await backend.executeOperation({ action: "save" });
    assert.equal(saved.revision, revision);
    const rendered = PNG.sync.read(Buffer.from(saved.png, "base64"));
    assert.equal(rendered.data.readUInt32BE((128 + 1) * 4), 0x00ff00ff);
    const config = JSON.parse(fs.readFileSync(cfg, "utf8"));
    const key = createHash("sha256").update(endpoints[2].token).digest("hex");
    config.principals[key].expires = Math.floor(Date.now() / 1000) - 1;
    fs.writeFileSync(cfg + ".new", JSON.stringify(config));
    fs.renameSync(cfg + ".new", cfg);
    await assert.rejects(backend.executeOperation({ action: "capture" }), /closed|offline/i);
    await assert.rejects(createDocumentBackend(endpoints[2]), /connection closed/i);
    console.log(
      "Two independent editors, real stroke, author undo/redo reconnect and browserless MCP save passed",
    );
  } finally {
    await backend?.close();
    await peerBrowser?.close();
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
