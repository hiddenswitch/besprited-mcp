const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");
const { localBackend } = require("../dist/index.js");

const WORKER =
  process.env.BESPRITED_WORKER ||
  path.resolve(__dirname, "../../.r74/cpp-coverage/bin/besprited-document-server");
const BESPRITED_ROOT =
  process.env.BESPRITED_ROOT || path.resolve(__dirname, "../../Besprited");
const WEB_DIR =
  process.env.BESPRITED_DIR || path.resolve(__dirname, "../../.r74/v072/build/web/bin");

/**
 * Controllable L4 TCP relay modeling phone sleep/wake or laptop Wi-Fi network switching:
 * - `cutNetwork()` hard-destroys every active TCP socket (abrupt 1006 drop, no WS Close frame)
 *   and refuses/destroys new connects while offline.
 * - `restoreNetwork()` allows new TCP connections on the same port to reach the upstream backend.
 */
async function createControllableTcpProxy(targetHost, targetPort) {
  let offline = false;
  let port = 0;
  const activeSockets = new Set();

  const server = net.createServer((clientSock) => {
    if (offline) {
      clientSock.destroy();
      return;
    }
    const upstreamSock = net.connect({ host: targetHost, port: targetPort });
    activeSockets.add(clientSock);
    activeSockets.add(upstreamSock);

    const dropBoth = () => {
      activeSockets.delete(clientSock);
      activeSockets.delete(upstreamSock);
      if (!clientSock.destroyed) clientSock.destroy();
      if (!upstreamSock.destroyed) upstreamSock.destroy();
    };
    clientSock.on("error", dropBoth);
    upstreamSock.on("error", dropBoth);
    clientSock.on("close", dropBoth);
    upstreamSock.on("close", dropBoth);

    let firstChunk = true;
    clientSock.on("data", (chunk) => {
      if (firstChunk) {
        firstChunk = false;
        const text = chunk.toString("latin1").replace(
          new RegExp(`Host:\\s*127\\.0\\.0\\.1:${port}`, "i"),
          `Host: ${targetHost}:${targetPort}`
        );
        upstreamSock.write(Buffer.from(text, "latin1"));
      } else {
        upstreamSock.write(chunk);
      }
    });
    upstreamSock.pipe(clientSock);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;

  return {
    port,
    cutNetwork() {
      offline = true;
      for (const sock of Array.from(activeSockets)) {
        sock.destroy();
      }
      activeSockets.clear();
    },
    restoreNetwork() {
      offline = false;
    },
    async close() {
      offline = true;
      for (const sock of Array.from(activeSockets)) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  "Multi-tab multi-backend edits survive phone sleep/Wi-Fi handoff network break and save cleanly on both backends",
  { timeout: 60_000 },
  async (t) => {
    if (!fs.existsSync(WORKER) || !fs.existsSync(path.join(WEB_DIR, "besprited.wasm"))) {
      t.skip("Native worker or Besprited WASM bundle not present");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-handoff-"));
    const oldEnv = {
      BESPRITED_WORKER: process.env.BESPRITED_WORKER,
      BESPRITED_ROOT: process.env.BESPRITED_ROOT,
      BESPRITED_DIR: process.env.BESPRITED_DIR,
      BESPRITED_STATE_DIR: process.env.BESPRITED_STATE_DIR,
      BESPRITED_IDLE_SECONDS: process.env.BESPRITED_IDLE_SECONDS,
    };
    process.env.BESPRITED_WORKER = WORKER;
    process.env.BESPRITED_ROOT = BESPRITED_ROOT;
    process.env.BESPRITED_DIR = WEB_DIR;
    process.env.BESPRITED_IDLE_SECONDS = "20";

    const fileA = path.join(tmpDir, "Hero.aseprite");
    const fileB = path.join(tmpDir, "Dungeon.aseprite");

    // Spin up TWO independent backend daemons (separate state dirs -> separate backend servers/ports!)
    process.env.BESPRITED_STATE_DIR = path.join(tmpDir, "state-backend-A");
    const backendA = localBackend(WEB_DIR);
    await backendA.createFile(fileA, 64, 64);
    const grantA = await backendA.connectWidget({});

    process.env.BESPRITED_STATE_DIR = path.join(tmpDir, "state-backend-B");
    const backendB = localBackend(WEB_DIR);
    await backendB.createFile(fileB, 64, 64);
    const grantB = await backendB.connectWidget({});

    assert.notEqual(
      grantA.backend,
      grantB.backend,
      "Expected two genuinely distinct backend servers on different ports"
    );

    const urlA = new URL(grantA.backend);
    const urlB = new URL(grantB.backend);
    const proxyA = await createControllableTcpProxy(urlA.hostname, Number(urlA.port));
    const proxyB = await createControllableTcpProxy(urlB.hostname, Number(urlB.port));

    // Host static WASM bundle + standalone dual-mode dist/browser.js
    const webServer = http.createServer((req, res) => {
      const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname === "/") {
        res.setHeader("Content-Type", "text/html");
        res.end(
          `<style>*{margin:0;border:none}iframe{width:100%;height:100%}</style>
           <script>var exports={};</script>
           <script src="/browser.js"></script>
           <iframe src="/besprited.html?chrome=minimal"></iframe>`
        );
        return;
      }
      const files = {
        "/browser.js": { file: path.resolve(__dirname, "../dist/browser.js"), ct: "application/javascript" },
        "/besprited.html": { file: path.join(WEB_DIR, "besprited.html"), ct: "text/html" },
        "/besprited.js": { file: path.join(WEB_DIR, "besprited.js"), ct: "application/javascript" },
        "/besprited.wasm": { file: path.join(WEB_DIR, "besprited.wasm"), ct: "application/wasm" },
        "/besprited.data": { file: path.join(WEB_DIR, "besprited.data"), ct: "application/octet-stream" },
      };
      const hit = files[pathname];
      if (!hit) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.setHeader("Content-Type", hit.ct);
      fs.createReadStream(hit.file).pipe(res);
    });
    await new Promise((r) => webServer.listen(0, "127.0.0.1", r));
    const webOrigin = `http://127.0.0.1:${webServer.address().port}`;

    let browser;
    try {
      browser = await chromium.launch({
        executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
        args: ["--use-angle=swiftshader", "--enable-webgl"],
      });
      const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
      page.setDefaultTimeout(15_000);

      const epA = {
        url: `ws://127.0.0.1:${proxyA.port}${grantA.wsPath}`,
        document: grantA.document,
        token: grantA.token,
      };
      const epB = {
        url: `ws://127.0.0.1:${proxyB.port}${grantB.wsPath}`,
        document: grantB.document,
        token: grantB.token,
      };

      await page.goto(webOrigin);

      // Connect Tab 1 (Hero.aseprite on Backend A) & open Tab 2 (Dungeon.aseprite on Backend B)
      await page.evaluate(
        async ({ a, b }) => {
          window.connEvents = { [a.document]: [], [b.document]: [] };
          window.savedEvents = [];
          const frame = document.querySelector("iframe");
          window.ws = await exports.connectSharedWorkspaceIframe(
            frame,
            {
              ...a,
              onConnection: (s) => window.connEvents[a.document].push(s),
            },
            {
              name: "Hero.aseprite",
              onDocumentSaved: (ev) => window.savedEvents.push({ doc: ev.document, saved: ev.saved }),
            }
          );
          await window.ws.openDocumentTab(
            {
              ...b,
              onConnection: (s) => window.connEvents[b.document].push(s),
            },
            { name: "Dungeon.aseprite", activate: false }
          );
          await window.ws.setChrome("full");
        },
        { a: epA, b: epB }
      );

      // --- PHASE 1: Different actions on different tabs on different backends ---
      // Tab 1 (Backend A): browser canvas stroke + remote Luau script (layer + pixels + slice!)
      await page.mouse.click(550, 380);
      await page.waitForFunction(
        (docId) => window.ws.listDocumentTabs().find((t) => t.document === docId).revision >= 1,
        epA.document
      );
      const luaRes = await backendA.runLua({
        source: `
          local s = app.activeSprite
          local layer = s:newLayer()
          layer.name = "Banner"
          local cel = s:newCel(layer, 1)
          cel.image:drawPixel(4, 4, Color(250, 40, 40, 255))
          local tag = s:newTag(1, 1)
          tag.name = "HeroRun"
          tag.repeats = 2
        `,
      });
      assert.ok(luaRes.revision >= 2);
      await page.waitForFunction(
        ({ docId, rev }) => window.ws.listDocumentTabs().find((t) => t.document === docId).revision >= rev,
        { docId: epA.document, rev: luaRes.revision }
      );

      // Switch to Tab 2 (Backend B): browser canvas stroke + remote structure (add-layer) + paint
      await page.evaluate((docId) => window.ws.activateDocumentTab(docId), epB.document);
      await page.mouse.click(555, 385);
      await page.waitForFunction(
        (docId) => window.ws.listDocumentTabs().find((t) => t.document === docId).revision >= 1,
        epB.document
      );
      await backendB.executeOperation({
        action: "structure",
        kind: "add-layer",
        name: "Props",
        parent: -1,
        after: -1,
      });
      const paintB1 = await backendB.executeOperation({
        action: "paint",
        frame: 0,
        layerPath: "Props",
        pixels: [{ x: 8, y: 8, rgba: [30, 80, 250, 255] }],
      });
      await page.waitForFunction(
        ({ docId, rev }) => window.ws.listDocumentTabs().find((t) => t.document === docId).revision >= rev,
        { docId: epB.document, rev: paintB1.revision }
      );

      // --- PHASE 2: NETWORK BREAK (Phone turned off / laptop moves to new Wi-Fi network) ---
      proxyA.cutNetwork();
      proxyB.cutNetwork();

      // Wait for BOTH tabs across BOTH backends to detect the abrupt network outage!
      await page.waitForFunction(
        ({ a, b }) =>
          window.connEvents[a].at(-1) === "offline" && window.connEvents[b].at(-1) === "offline",
        { a: epA.document, b: epB.document }
      );

      // While browser is completely offline, BOTH backends advance independently!
      const offlineA = await backendA.executeOperation({
        action: "paint",
        frame: 0,
        layerPath: "Banner",
        pixels: [{ x: 10, y: 10, rgba: [20, 220, 60, 255] }],
      });
      const offlineB = await backendB.executeOperation({
        action: "paint",
        frame: 0,
        layerPath: "Props",
        pixels: [{ x: 12, y: 12, rgba: [245, 210, 20, 255] }],
      });

      // Keep network blackholed briefly (modeling phone sleep / Wi-Fi association gap)
      await page.waitForTimeout(450);

      // --- PHASE 3: NETWORK RESTORED (Phone unlocks / laptop joins new network) ---
      proxyA.restoreNetwork();
      proxyB.restoreNetwork();
      await page.evaluate(() => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
      });

      // Wait for BOTH tabs (inactive Tab 1 on Backend A AND active Tab 2 on Backend B) to reconnect
      // and catch up to all offline commits via verified digest resume!
      await page.waitForFunction(
        ({ a, b, revA, revB }) => {
          const tabs = window.ws.listDocumentTabs();
          const tA = tabs.find((t) => t.document === a);
          const tB = tabs.find((t) => t.document === b);
          return (
            window.connEvents[a].at(-1) === "online" &&
            window.connEvents[b].at(-1) === "online" &&
            tA.revision >= revA &&
            tB.revision >= revB
          );
        },
        { a: epA.document, b: epB.document, revA: offlineA.revision, revB: offlineB.revision }
      );

      // Post-recovery edit + SAVE on Tab 2 (Backend B)
      const revBBeforePost = await page.evaluate(
        (id) => window.ws.listDocumentTabs().find((t) => t.document === id).revision,
        epB.document
      );
      await page.mouse.click(565, 390);
      await page.waitForFunction(
        ({ id, rev }) => window.ws.listDocumentTabs().find((t) => t.document === id).revision > rev,
        { id: epB.document, rev: revBBeforePost }
      );
      const savedB = await page.evaluate(() => window.ws.saveActiveDocument());
      assert.equal(savedB.saved, savedB.revision, "Tab 2 (Backend B) must save cleanly after network handoff");

      // Switch back to Tab 1 (Backend A): post-recovery edit + SAVE on Backend A!
      await page.evaluate((id) => window.ws.activateDocumentTab(id), epA.document);
      const revABeforePost = await page.evaluate(
        (id) => window.ws.listDocumentTabs().find((t) => t.document === id).revision,
        epA.document
      );
      await page.mouse.click(545, 375);
      await page.waitForFunction(
        ({ id, rev }) => window.ws.listDocumentTabs().find((t) => t.document === id).revision > rev,
        { id: epA.document, rev: revABeforePost }
      );
      const savedA = await page.evaluate(() => window.ws.saveActiveDocument());
      assert.equal(savedA.saved, savedA.revision, "Tab 1 (Backend A) must save cleanly after network handoff");

      // Verify both onDocumentSaved callbacks fired
      const savedDocs = await page.evaluate(() => window.savedEvents.map((e) => e.doc));
      assert.ok(savedDocs.includes(epA.document), "Expected onDocumentSaved for Tab 1 (Backend A)");
      assert.ok(savedDocs.includes(epB.document), "Expected onDocumentSaved for Tab 2 (Backend B)");

      await page.evaluate(() => window.ws.close());

      // --- PHASE 4: Verify BOTH saved .aseprite files on disk contain all pre-break, offline & post-break edits! ---
      const asepriteBin = process.env.ASEPRITE || path.join(os.homedir(), ".local/bin/aseprite");
      if (fs.existsSync(asepriteBin)) {
        const checkLua = path.join(tmpDir, "check.lua");
        fs.writeFileSync(
          checkLua,
          `
          local s = app.activeSprite
          local img = Image(s.width, s.height, ColorMode.RGB)
          img:clear(0)
          img:drawSprite(s, 1)
          local x1, y1 = tonumber(app.params["x1"]), tonumber(app.params["y1"])
          local x2, y2 = tonumber(app.params["x2"]), tonumber(app.params["y2"])
          local p1, p2 = img:getPixel(x1, y1), img:getPixel(x2, y2)
          local nonEmpty = 0
          for y = 0, s.height - 1 do
            for x = 0, s.width - 1 do
              if app.pixelColor.rgbaA(img:getPixel(x, y)) > 0 then nonEmpty = nonEmpty + 1 end
            end
          end
          local fp = io.open(app.params["out"], "w")
          fp:write(string.format("%d,%d,%d %d,%d,%d %d %d %s",
            app.pixelColor.rgbaR(p1), app.pixelColor.rgbaG(p1), app.pixelColor.rgbaB(p1),
            app.pixelColor.rgbaR(p2), app.pixelColor.rgbaG(p2), app.pixelColor.rgbaB(p2),
            #s.layers, #s.tags, nonEmpty > 2 and "HAS_STROKES" or "NO_STROKES"))
          fp:close()
        `
        );
        const outA = path.join(tmpDir, "outA.txt");
        execFileSync(asepriteBin, [
          "-b",
          fileA,
          "--script-param",
          "x1=4",
          "--script-param",
          "y1=4",
          "--script-param",
          "x2=10",
          "--script-param",
          "y2=10",
          "--script-param",
          `out=${outA}`,
          "--script",
          checkLua,
        ]);
        assert.equal(
          fs.readFileSync(outA, "utf8").trim(),
          "250,40,40 20,220,60 2 1 HAS_STROKES",
          "Hero.aseprite on disk must contain pre-break Luau, offline edit, tag, and browser strokes"
        );

        const outB = path.join(tmpDir, "outB.txt");
        execFileSync(asepriteBin, [
          "-b",
          fileB,
          "--script-param",
          "x1=8",
          "--script-param",
          "y1=8",
          "--script-param",
          "x2=12",
          "--script-param",
          "y2=12",
          "--script-param",
          `out=${outB}`,
          "--script",
          checkLua,
        ]);
        assert.equal(
          fs.readFileSync(outB, "utf8").trim(),
          "30,80,250 245,210,20 2 0 HAS_STROKES",
          "Dungeon.aseprite on disk must contain pre-break structure+paint, offline edit, and browser strokes"
        );
      }
    } finally {
      await browser?.close();
      await Promise.all([proxyA.close(), proxyB.close(), backendA.close(), backendB.close()]);
      await new Promise((r) => webServer.close(() => r()));
      for (const [k, v] of Object.entries(oldEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
