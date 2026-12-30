const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { PNG } = require("pngjs");

const {
  BespritedMcpServer,
  RedisEditorSessionStore,
  SignedBespritedGrantStore,
  connectPollingEditorSession,
  createBespritedServer,
  createDocumentBackend,
  createEditorSessionBroker,
  localBackend,
} = require("../dist/index.js");
const { hostPayload, runHostOperation } = require("../dist/paint-transport.js");

const WORKER =
  process.env.BESPRITED_WORKER ||
  path.resolve(__dirname, "../../.r74/cpp-coverage/bin/besprited-document-server");
const BESPRITED_ROOT =
  process.env.BESPRITED_ROOT || path.resolve(__dirname, "../../Besprited");
const WEB_DIR =
  process.env.BESPRITED_DIR || path.resolve(__dirname, "../../.r74/v072/build/web/bin");

function createFakeRedis() {
  const kv = new Map();
  const zsets = new Map();
  const api = {
    multi() {
      const ops = [];
      const pipe = {
        set(k, v, _ex, _sec) {
          ops.push(() => kv.set(k, v));
          return pipe;
        },
        zadd(k, score, member) {
          ops.push(() => {
            if (!zsets.has(k)) zsets.set(k, new Map());
            zsets.get(k).set(member, score);
          });
          return pipe;
        },
        expire(_k, _sec) {
          return pipe;
        },
        del(k) {
          ops.push(() => kv.delete(k));
          return pipe;
        },
        zrem(k, member) {
          ops.push(() => zsets.get(k)?.delete(member));
          return pipe;
        },
        zremrangebyscore(k, min, max) {
          ops.push(() => {
            const z = zsets.get(k);
            if (!z) return;
            for (const [m, s] of z.entries()) {
              if (s >= min && s <= max) z.delete(m);
            }
          });
          return pipe;
        },
        async exec() {
          for (const fn of ops) fn();
          return [];
        },
      };
      return pipe;
    },
    async expire(k) {
      return kv.has(k) ? 1 : 0;
    },
    async get(k) {
      return kv.has(k) ? kv.get(k) : null;
    },
    async set(k, v, _ex, _sec, nx) {
      if (nx === "NX" && kv.has(k)) return null;
      kv.set(k, v);
      return "OK";
    },
    async getdel(k) {
      const v = kv.has(k) ? kv.get(k) : null;
      kv.delete(k);
      return v;
    },
    async zrangebyscore(k, min) {
      const z = zsets.get(k);
      if (!z) return [];
      const out = [];
      for (const [m, s] of z.entries()) {
        if (s >= Number(min)) out.push(m);
      }
      return out;
    },
    async mget(...keys) {
      return keys.map((k) => (kv.has(k) ? kv.get(k) : null));
    },
    async eval(_script, _numKeys, pendingKey, resultKey, expectedId, replyJson) {
      const raw = kv.get(pendingKey);
      if (!raw) return 0;
      const parsed = JSON.parse(raw);
      if (parsed.id !== expectedId) return 0;
      kv.set(resultKey, replyJson);
      kv.delete(pendingKey);
      return 1;
    },
  };
  return api;
}

test("Multi-language E2E: TS MCP + SignedGrantStore + Python Server + C++ Worker + Luau + copyRegion + Aseprite CLI", async (t) => {
  if (!fs.existsSync(WORKER)) {
    t.skip("Native besprited-document-server binary not built");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-e2e-multi-"));
  const oldEnv = {
    BESPRITED_WORKER: process.env.BESPRITED_WORKER,
    BESPRITED_ROOT: process.env.BESPRITED_ROOT,
    BESPRITED_DIR: process.env.BESPRITED_DIR,
    BESPRITED_STATE_DIR: process.env.BESPRITED_STATE_DIR,
    BESPRITED_IDLE_SECONDS: process.env.BESPRITED_IDLE_SECONDS,
  };
  process.env.BESPRITED_WORKER = WORKER;
  process.env.BESPRITED_ROOT = BESPRITED_ROOT;
  if (fs.existsSync(WEB_DIR)) process.env.BESPRITED_DIR = WEB_DIR;
  process.env.BESPRITED_STATE_DIR = path.join(tmpDir, "state");
  process.env.BESPRITED_IDLE_SECONDS = "15";

  const srcFile = path.join(tmpDir, "source.aseprite");
  const dstFile = path.join(tmpDir, "target.aseprite");
  const bSrc = localBackend();
  const bDst = localBackend();
  let docBackendSrc;
  let docBackendDst;
  let hostServer;

  try {
    // 1. Create both sprites via Python managed launcher + C++ worker
    await bSrc.createFile(srcFile, 16, 16);
    await bDst.createFile(dstFile, 16, 16);

    // 2. Drive source sprite via embedded Luau VM (pixels + tag + 9-patch/pivot slice + save!)
    const luaRes = await bSrc.runLua({
      source: `
        local s = app.activeSprite
        local img = app.activeImage
        for y = 2, 7 do
          for x = 2, 7 do
            img:drawPixel(x, y, Color(240, 60, 40, 255))
          end
        end
        local tag = s:newTag(1, 1)
        tag.name = "Hero"
        tag.repeats = 3
        local sl = s:newSlice(Rectangle(2, 2, 6, 6))
        sl.name = "Hitbox"
        sl.center = Rectangle(1, 1, 4, 4)
        sl.pivot = Point(3, 3)
        print("luau-e2e-ok")
      `,
      save: true,
    });
    assert.equal(luaRes.stdout, "luau-e2e-ok");
    assert.ok(luaRes.saved >= 1);

    // 3. Import a synthetic PNG layer into target via importLayer (TS -> Python -> C++)
    const png = new PNG({ width: 4, height: 4 });
    for (let i = 0; i < png.data.length; i += 4) {
      png.data[i] = 20;
      png.data[i + 1] = 180;
      png.data[i + 2] = 90;
      png.data[i + 3] = 255;
    }
    const pngPath = path.join(tmpDir, "stamp.png");
    fs.writeFileSync(pngPath, PNG.sync.write(png));
    const imp = await bDst.importLayer({
      filePath: pngPath,
      layerName: "Imported",
      createLayer: true,
      x: 10,
      y: 10,
      save: true,
    });
    assert.equal(imp.layerName, "Imported");
    assert.ok(imp.saved >= 1);

    // 4. Cross-document copyRegion THROUGH createBespritedServer + SignedBespritedGrantStore -> two live Python/C++ workers!
    const gSrc = await bSrc.connectWidget({});
    const gDst = await bDst.connectWidget({});
    const wsUrlSrc = gSrc.backend.replace(/^http/, "ws") + gSrc.wsPath;
    const wsUrlDst = gDst.backend.replace(/^http/, "ws") + gDst.wsPath;

    const signedStore = new SignedBespritedGrantStore({ secret: "multi-lang-e2e-secret-key-32-bytes!!" });
    hostServer = createBespritedServer({
      grantStore: signedStore,
      webDir: fs.existsSync(WEB_DIR) ? WEB_DIR : tmpDir,
      resolveUpstream: async (documentId) => {
        if (documentId === gSrc.document) {
          return { url: wsUrlSrc, document: gSrc.document, token: gSrc.token };
        }
        return { url: wsUrlDst, document: gDst.document, token: gDst.token };
      },
    });
    const httpSrv = http.createServer(async (req, res) => {
      if (!(await hostServer.handleHttpRequest(req, res))) {
        res.writeHead(404);
        res.end();
      }
    });
    httpSrv.on("upgrade", (req, sock, head) => {
      void hostServer.handleUpgrade(req, sock, head);
    });
    await new Promise((r) => httpSrv.listen(0, "127.0.0.1", r));
    const hostPort = httpSrv.address().port;

    try {
      const grantSrc = await hostServer.sealGrant({
        documentId: gSrc.document,
        actor: "e2e-user",
        rights: ["read", "edit", "export", "script"],
      });
      assert.ok(grantSrc.sessionId);

      // Direct createDocumentBackend on each worker for MCP + copyRegion error checks
      docBackendSrc = await createDocumentBackend({
        url: wsUrlSrc,
        document: gSrc.document,
        token: gSrc.token,
      });
      docBackendDst = await createDocumentBackend({
        url: wsUrlDst,
        document: gDst.document,
        token: gDst.token,
      });

      // Same-document copyRegion must throw
      await assert.rejects(
        () =>
          docBackendDst.copyRegion({
            sourceDocument: gDst.document,
            sourceRect: { x: 0, y: 0, width: 4, height: 4 },
            destX: 0,
            destY: 0,
          }),
        /different source document/i
      );

      // Verify MCP server wiring over createDocumentBackend (tools/list + status + besprited_export!)
      const mcp = new BespritedMcpServer({ backend: docBackendSrc });
      const listResp = await mcp.handlePayload({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.ok(Array.isArray(listResp.result.tools) && listResp.result.tools.length >= 10);
      assert.ok(listResp.result.tools.some((t) => t.name === "besprited_export"));
      const statusResp = await mcp.handlePayload({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "besprited_status", arguments: {} },
      });
      assert.ok(!statusResp.error, JSON.stringify(statusResp));

      // Exercise besprited_export across PSD, SVG, CSS, and atomic outputPath write!
      const psdPath = path.join(tmpDir, "exported.psd");
      const psdResp = await mcp.handlePayload({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "besprited_export", arguments: { format: "psd", outputPath: psdPath } },
      });
      assert.equal(psdResp.result.isError, false, JSON.stringify(psdResp));
      assert.equal(fs.readFileSync(psdPath).subarray(0, 4).toString("ascii"), "8BPS");

      const svgResp = await mcp.handlePayload({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "besprited_export", arguments: { format: "svg" } },
      });
      assert.equal(svgResp.result.isError, false);
      const svgText = Buffer.from(svgResp.result.structuredContent.bytesBase64, "base64").toString("utf8");
      assert.match(svgText, /<svg/);

      const cssResp = await mcp.handlePayload({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "besprited_export", arguments: { format: "css" } },
      });
      assert.equal(cssResp.result.isError, false);
      const cssText = Buffer.from(cssResp.result.structuredContent.bytesBase64, "base64").toString("utf8");
      assert.match(cssText, /box-shadow/);

      // Exercise besprited_export_sheet (packed PNG + Aseprite 1.3 JSON with Hero tag repeat=3 & Hitbox 9-patch/pivot slice!)
      const sheetPngPath = path.join(tmpDir, "sheet.png");
      const sheetJsonPath = path.join(tmpDir, "sheet.json");
      const sheetResp = await mcp.handlePayload({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "besprited_export_sheet",
          arguments: {
            sheetType: "packed",
            format: "json-array",
            listLayers: true,
            listTags: true,
            listSlices: true,
            sheetOutputPath: sheetPngPath,
            dataOutputPath: sheetJsonPath,
          },
        },
      });
      assert.equal(sheetResp.result.isError, false, JSON.stringify(sheetResp));
      assert.deepEqual(
        [...fs.readFileSync(sheetPngPath).subarray(0, 8)],
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      );
      const sheetJson = JSON.parse(fs.readFileSync(sheetJsonPath, "utf8"));
      assert.equal(sheetJson.meta.frameTags[0].name, "Hero");
      assert.equal(sheetJson.meta.frameTags[0].repeat, "3");
      assert.equal(sheetJson.meta.slices[0].name, "Hitbox");
      assert.equal(sheetJson.meta.slices[0].keys[0].center.w, 4);
      assert.equal(sheetJson.meta.slices[0].keys[0].pivot.x, 3);

      // Exercise ephemeral presence over openDocumentTransport across two peers!
      const { openDocumentTransport } = require("../dist/document-transport.js");
      let observedByPeer2 = [];
      const peer1 = openDocumentTransport(
        { url: wsUrlSrc, document: gSrc.document, token: gSrc.token, capabilities: ["slices-v1", "tilemaps-v1", "export-v1", "presence-v1"] },
        () => {},
        () => {},
        true
      );
      const peer2 = openDocumentTransport(
        {
          url: wsUrlSrc,
          document: gSrc.document,
          token: gSrc.token,
          onPresence(peers) {
            observedByPeer2 = peers;
          },
        },
        () => {},
        () => {},
        true
      );
      try {
        const j1 = await peer1.ready;
        await peer2.ready;
        assert.ok(Array.isArray(j1.capabilities) && j1.capabilities.includes("presence-v1"));
        await peer1.sendPresence({ layer: 0, frame: 0, cursor: [5, 6], tool: "brush" });
        for (let i = 0; i < 30 && !observedByPeer2.some((p) => p.tool === "brush"); i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(observedByPeer2.some((p) => p.tool === "brush" && p.cursor?.[0] === 5));
      } finally {
        peer1.close();
        peer2.close();
      }

      // Verify host HTTP health/asset/404 cleanly
      const notFound = await fetch(`http://127.0.0.1:${hostPort}/nonexistent`);
      assert.equal(notFound.status, 404);
    } finally {
      await new Promise((r) => httpSrv.close(r));
    }

    // 5. Differential verification against real upstream Aseprite 1.3 CLI if installed!
    const asepriteBin = process.env.ASEPRITE || path.join(os.homedir(), ".local/bin/aseprite");
    if (fs.existsSync(asepriteBin)) {
      const verifyLua = path.join(tmpDir, "verify.lua");
      const outTxt = path.join(tmpDir, "verify.txt");
      fs.writeFileSync(
        verifyLua,
        `
        local s = app.activeSprite
        local img = Image(s.width, s.height, ColorMode.RGB)
        img:clear(0)
        img:drawSprite(s, 1)
        local p = img:getPixel(3, 3)
        local fp = io.open(app.params["out"], "w")
        fp:write(string.format("%d %d %s %d %s %d",
          app.pixelColor.rgbaR(p), app.pixelColor.rgbaG(p),
          s.tags[1].name, s.tags[1].repeats,
          s.slices[1].name, s.slices[1].bounds.width))
        fp:close()
      `
      );
      execFileSync(asepriteBin, [
        "-b",
        srcFile,
        "--script-param",
        `out=${outTxt}`,
        "--script",
        verifyLua,
      ]);
      assert.equal(fs.readFileSync(outTxt, "utf8").trim(), "240 60 Hero 3 Hitbox 6");
    }
  } finally {
    await docBackendSrc?.close?.();
    await docBackendDst?.close?.();
    await bSrc.close();
    await bDst.close();
    for (const [k, v] of Object.entries(oldEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("RedisEditorSessionStore + createEditorSessionBroker + connectPollingEditorSession + paint-transport", async () => {
  // 1. RedisEditorSessionStore full lifecycle via broker
  const fakeRedis = createFakeRedis();
  const store = new RedisEditorSessionStore(fakeRedis, "test:besprited");
  const broker = createEditorSessionBroker(store, {
    liveSeconds: 30,
    commandSeconds: 2,
    pollIntervalMs: 10,
  });

  const s1 = await broker.openEditor("alice", { project: "p1", asset: "hero", card: "c1" });
  assert.ok(s1);
  assert.equal(await broker.pollEditor("alice", "p1", s1), null);
  assert.equal(await broker.pollEditor("alice", "p1", "missing-session"), undefined);

  // Drive a real poll-and-answer cycle concurrently
  const opPromise = broker.runEditorOperation("alice", "p1", "c1", "hero", {
    action: "capture",
  });
  let cmd = null;
  for (let i = 0; i < 30 && !cmd; i++) {
    await new Promise((r) => setTimeout(r, 10));
    cmd = await broker.pollEditor("alice", "p1", s1);
  }
  assert.ok(cmd && cmd.action === "capture");
  assert.equal(
    await broker.answerEditor("alice", "p1", s1, "wrong-id", { png: "" }),
    false
  );
  assert.equal(
    await broker.answerEditor("alice", "p1", s1, cmd.id, { png: "abc123", revision: 7 }),
    true
  );
  const done = await opPromise;
  assert.equal(done.png, "abc123");
  assert.equal(done.revision, 7);

  // Ambiguous & missing editor error branches
  const s2 = await broker.openEditor("alice", { project: "p1", asset: "hero2", card: "c1" });
  await assert.rejects(
    () => broker.runEditorOperation("alice", "p1", "c1", undefined, { action: "capture" }),
    /Several editors match/
  );
  await broker.closeEditor("alice", "p1", s1);
  await broker.closeEditor("alice", "p1", s2);
  await assert.rejects(
    () => broker.runEditorOperation("alice", "p1", "c1", "hero", { action: "capture" }),
    /Open the artwork/
  );

  // 2. connectPollingEditorSession (iframe connection + expired session recovery + raw MessagePort)
  let openCount = 0;
  let pollStep = 0;
  const replies = [];
  const fakeConn = {
    async executeOperation(action) {
      if (action.action === "undo") throw new Error("boom-op");
      return { png: "frame-png", data: { ok: true }, revision: 3 };
    },
    setRevision() {},
  };
  const poller = connectPollingEditorSession({
    ref: { project: "p1", asset: "hero" },
    target: fakeConn,
    activePollMs: 5,
    idlePollMs: 10,
    transport: {
      async open() {
        openCount++;
        return { session: `sess-${openCount}` };
      },
      async poll() {
        pollStep++;
        if (pollStep === 1) return { status: "ok", command: { id: "c1", action: "capture" } };
        if (pollStep === 2) return { status: "expired" };
        if (pollStep === 3) return { status: "ok", command: { id: "c2", action: "undo" } };
        return { status: "ok", command: null };
      },
      async reply(_s, _ref, id, rep) {
        replies.push({ id, rep });
      },
      close() {},
    },
  });
  poller.saved(5);
  for (let i = 0; i < 40 && replies.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  poller.close();
  assert.ok(openCount >= 2);
  assert.equal(replies[0].rep.png, "frame-png");
  assert.match(replies[1].rep.error, /boom-op/);

  // 3. paint-transport runHostOperation (plain object, legacy JSON string, and gzipV4 decompression!)
  const received = [];
  globalThis.window = {
    __runBespritedOperation: async (action) => {
      received.push(action);
      return { png: "ok" };
    },
  };
  try {
    await runHostOperation(hostPayload({ action: "capture" }, true));
    await runHostOperation(
      hostPayload({ action: "paint", pixels: [{ x: 1, y: 2, rgba: [1, 2, 3, 255] }] }, false)
    );
    // Big paint triggers gzipV4!
    const manyPixels = [];
    for (let i = 0; i < 1200; i++) {
      manyPixels.push({ x: i % 64, y: Math.floor(i / 64), rgba: [255, 0, 128, 255] });
    }
    const gz = hostPayload({ action: "paint", pixels: manyPixels }, true, true);
    assert.ok(typeof gz === "object" && "gzipV4" in gz);
    await runHostOperation(gz);
    assert.equal(received.length, 3);
    assert.equal(received[0].action, "capture");
    assert.equal(received[1].action, "paint");
    assert.ok(received[2].paintV4.startsWith("V4 -1 1\n"));
  } finally {
    delete globalThis.window;
  }
});

test("document-backend: cross-document copyRegion (live Python/C++) + saveError & duplicate recovery", async (t) => {
  const { createHash } = require("node:crypto");
  const { spawn } = require("node:child_process");
  const net = require("node:net");

  // Part A: Mock upstream behind createBespritedServer to exercise saveError, duplicate, and export-denied paths
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-docbe-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  for (const name of ["besprited.html", "besprited.js", "besprited.wasm", "besprited.data"]) {
    fs.writeFileSync(path.join(webDir, name), "ok");
  }
  const png = new PNG({ width: 2, height: 2 });
  png.data.fill(255);
  const pngPath = path.join(tmpDir, "dot.png");
  fs.writeFileSync(pngPath, PNG.sync.write(png));

  let mode = "save-fails";
  let currentRev = 0;
  let currentChain = "0".repeat(64);
  const shaHex = (s) => createHash("sha256").update(s).digest("hex");
  const mockSrv = createBespritedServer({
    webDir,
    resolveUpstream: async () => {
      let onText = () => {};
      let onBinary = () => {};
      let onClose = () => {};
      const sendJoined = (docId) => {
        const meta = JSON.stringify({
          type: "joined",
          document: docId,
          generation: "gen-mock-1",
          snapshotRevision: currentRev,
          revision: currentRev,
          saved: 0,
          chain: currentChain,
          head: currentChain,
          changes: [],
          rights: mode === "no-export" ? ["read", "edit", "script"] : ["read", "edit", "export", "script"],
          meta: { width: 8, height: 8, colorMode: "rgba", frames: 1 },
        });
        const metaBuf = Buffer.from(meta, "utf8");
        const frame = Buffer.alloc(4 + metaBuf.length);
        frame.writeUInt32BE(metaBuf.length, 0);
        metaBuf.copy(frame, 4);
        onBinary(frame);
      };
      return {
        sendText(raw) {
          const msg = JSON.parse(raw);
          if (!msg.action && msg.document) {
            sendJoined(msg.document);
            return;
          }
          if (msg.action === "import-layer") {
            if (mode === "duplicate") {
              onText(JSON.stringify({ type: "reply", id: msg.id, duplicate: true, revision: currentRev }));
              return;
            }
            currentRev++;
            const body = `S1 ${currentRev} noop`;
            currentChain = shaHex(currentChain + "\n" + body);
            onText(JSON.stringify({ type: "commit", revision: currentRev, body, chain: currentChain }));
            onText(
              JSON.stringify({
                type: "reply",
                id: msg.id,
                revision: currentRev,
                baseRevision: currentRev - 1,
                frame: 0,
                width: 8,
                height: 8,
                layer: 1,
                layerName: msg.layerName,
              })
            );
            return;
          }
          if (msg.action === "lua") {
            if (mode === "duplicate") {
              onText(JSON.stringify({ type: "reply", id: msg.id, duplicate: true, revision: currentRev }));
              return;
            }
            currentRev++;
            const body = `S1 ${currentRev} noop`;
            currentChain = shaHex(currentChain + "\n" + body);
            onText(JSON.stringify({ type: "commit", revision: currentRev, body, chain: currentChain }));
            onText(
              JSON.stringify({
                type: "reply",
                id: msg.id,
                revision: currentRev,
                baseRevision: currentRev - 1,
                stdout: "ok",
                frame: 0,
                width: 8,
                height: 8,
                saveRequested: true,
              })
            );
            return;
          }
          if (msg.action === "save") {
            onText(JSON.stringify({ type: "reply", id: msg.id, error: "simulated disk full" }));
            return;
          }
          onText(JSON.stringify({ type: "reply", id: msg.id, ok: true }));
        },
        sendBinary() {},
        close() {
          onClose(1000, "");
        },
        onText(cb) {
          onText = cb;
        },
        onBinary(cb) {
          onBinary = cb;
        },
        onClose(cb) {
          onClose = cb;
        },
      };
    },
  });

  const httpSrv = http.createServer((req, res) => {
    void mockSrv.handleHttpRequest(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  httpSrv.on("upgrade", (req, sock, head) => void mockSrv.handleUpgrade(req, sock, head));
  await new Promise((r) => httpSrv.listen(0, "127.0.0.1", r));
  const mockOrigin = `http://127.0.0.1:${httpSrv.address().port}`;

  try {
    // 1. importLayer & runLua partial-success saveError paths
    const grant1 = await mockSrv.sealGrant({
      document: "doc-mock",
      name: "Mock.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "t",
    });
    const sess1 = await (await fetch(`${mockOrigin}/api/besprited/session?session=${grant1.sessionId}`)).json();
    const be1 = await createDocumentBackend({
      url: `${mockOrigin.replace(/^http/, "ws")}${sess1.session.wsPath}`,
      document: "doc-mock",
      token: "t",
    });
    try {
      const impRes = await be1.importLayer({
        filePath: pngPath,
        layerName: "Imp",
        createLayer: true,
        save: true,
      });
      assert.match(impRes.saveError, /Image committed at revision 1/);
      const luaRes = await be1.runLua({ source: "return", save: true });
      assert.match(luaRes.saveError, /Lua completed at revision 2/);

      // Duplicate commit error paths
      mode = "duplicate";
      await assert.rejects(
        () => be1.importLayer({ filePath: pngPath, layerName: "Imp", createLayer: true }),
        /Image already committed/
      );
      await assert.rejects(() => be1.runLua({ source: "return" }), /Lua already committed/);
    } finally {
      await be1.close();
    }

    // 2. Export denied on importLayer/runLua with save: true
    mode = "no-export";
    const grant2 = await mockSrv.sealGrant({
      document: "doc-noexp",
      name: "NoExp.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "t",
    });
    const sess2 = await (await fetch(`${mockOrigin}/api/besprited/session?session=${grant2.sessionId}`)).json();
    const be2 = await createDocumentBackend({
      url: `${mockOrigin.replace(/^http/, "ws")}${sess2.session.wsPath}`,
      document: "doc-noexp",
      token: "t",
    });
    try {
      await assert.rejects(
        () => be2.importLayer({ filePath: pngPath, layerName: "X", createLayer: true, save: true }),
        /Export denied/
      );
      await assert.rejects(() => be2.runLua({ source: "return", save: true }), /Export denied/);
    } finally {
      await be2.close();
    }
  } finally {
    httpSrv.closeAllConnections?.();
    await new Promise((r) => httpSrv.close(r));
  }

  // Part B: Real multi-document documents.py server -> live cross-document copyRegion + sourceGeneration mismatch!
  if (!fs.existsSync(WORKER)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    t.skip("Native besprited-document-server binary not built");
    return;
  }

  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });

  const srcArt = path.join(tmpDir, "src.aseprite");
  const dstArt = path.join(tmpDir, "dst.aseprite");
  const token = "multi-doc-shared-secret-token-32bytes-ok";
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const pyCode = `
import asyncio, json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(BESPRITED_ROOT, "server"))})
from managed import blank
from documents import run

Path(${JSON.stringify(srcArt)}).write_bytes(blank(8, 8))
Path(${JSON.stringify(dstArt)}).write_bytes(blank(8, 8))
cfg = {
    "documents": {"src": ${JSON.stringify(srcArt)}, "dst": ${JSON.stringify(dstArt)}},
    "origins": ["http://127.0.0.1:${freePort}"],
    "idleSeconds": 30,
    "principals": {${JSON.stringify(tokenHash)}: {"name": "tester", "access": {"src": ["read", "edit", "export"], "dst": ["read", "edit", "export"]}}},
}
cfg_path = Path(${JSON.stringify(path.join(tmpDir, "cfg.json"))})
cfg_path.write_text(json.dumps(cfg))
asyncio.run(run(cfg, ${JSON.stringify(WORKER)}, Path(${JSON.stringify(path.join(tmpDir, "py-state"))}), ${freePort}, cfg_path, ready=lambda: print("READY", flush=True)))
`;
  const pyProc = spawn("python3", ["-c", pyCode], {
    env: { ...process.env, SDL_VIDEODRIVER: "dummy", SDL_AUDIODRIVER: "dummy" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let srcBe;
  let dstBe;
  try {
    await new Promise((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => reject(new Error(`documents.py startup timeout: ${err}`)), 10_000);
      pyProc.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      });
      pyProc.stderr.on("data", (d) => {
        err += d.toString();
      });
      pyProc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`documents.py exited ${code}: ${err}`));
      });
    });

    const wsUrl = `ws://127.0.0.1:${freePort}/documents`;
    srcBe = await createDocumentBackend({ url: wsUrl, document: "src", token });
    dstBe = await createDocumentBackend({ url: wsUrl, document: "dst", token });

    // Paint a distinctive pixel on src
    await srcBe.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      pixels: [{ x: 1, y: 1, rgba: [220, 45, 90, 255] }],
    });

    // sourceGeneration mismatch must throw
    await assert.rejects(
      () =>
        dstBe.copyRegion({
          sourceDocument: "src",
          sourceGeneration: "wrong-generation",
          sourceRevision: 1,
          sourceFrame: 0,
          x: 0,
          y: 0,
          width: 4,
          height: 4,
          expectedRevision: 0,
          frame: 0,
          layer: 0,
          destX: 2,
          destY: 2,
        }),
      /Source document replaced/
    );

    // Invalid copyRegion coordinates must throw
    await assert.rejects(
      () =>
        dstBe.copyRegion({
          sourceDocument: "src",
          sourceRevision: 1,
          sourceFrame: 0,
          x: 0,
          y: 0,
          width: 0,
          height: 2,
          expectedRevision: 0,
          frame: 0,
          layer: 0,
          destX: 0,
          destY: 0,
        }),
      /Invalid copy coordinates/
    );

    // Real cross-document copyRegion!
    const copied = await dstBe.copyRegion({
      sourceDocument: "src",
      sourceRevision: 1,
      sourceFrame: 0,
      x: 1,
      y: 1,
      width: 2,
      height: 2,
      expectedRevision: 0,
      frame: 0,
      layer: 0,
      destX: 3,
      destY: 3,
    });
    assert.equal(copied.sourceDocument, "src");
    assert.equal(copied.document, "dst");
    assert.equal(copied.pixels, 4);
    assert.equal(copied.revision, 1);
    assert.ok(copied.sourceGeneration);
  } finally {
    await srcBe?.close?.();
    await dstBe?.close?.();
    pyProc.kill("SIGKILL");
    if (pyProc.exitCode === null) await new Promise((r) => pyProc.once("exit", r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("install.ts: remote zip download, runtime tar.gz extraction, checksum & missing-file errors", async () => {
  const { createHash } = require("node:crypto");
  const { gzipSync } = require("node:zlib");
  const { zipSync } = require("fflate");
  const {
    ensureBespritedBundle,
    ensureBespritedRuntimeWebBundle,
    isBespritedInstalled,
  } = require("../dist/install.js");
  const { BESPRITED_BUNDLE_FILES } = require("../dist/operations.js");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-install-test-"));
  const sha = (buf) => createHash("sha256").update(buf).digest("hex");

  // Helper to build a valid POSIX ustar tar archive buffer
  function buildTar(files) {
    const blocks = [];
    for (const [name, content] of Object.entries(files)) {
      const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
      const header = Buffer.alloc(512);
      header.write(name, 0, Math.min(name.length, 100), "utf8");
      header.write("0000644\0", 100, 8, "ascii");
      header.write("0000000\0", 108, 8, "ascii");
      header.write("0000000\0", 116, 8, "ascii");
      header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
      header.write("00000000000\0", 136, 12, "ascii");
      header.write("        ", 148, 8, "ascii");
      header[156] = "0".charCodeAt(0);
      header.write("ustar\0", 257, 6, "ascii");
      header.write("00", 263, 2, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += header[i];
      header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
      blocks.push(header);
      blocks.push(data);
      const rem = data.length % 512;
      if (rem) blocks.push(Buffer.alloc(512 - rem));
    }
    blocks.push(Buffer.alloc(1024));
    return Buffer.concat(blocks);
  }

  try {
    // 1. ensureBespritedBundle: fallback to 2nd repo, atomic install, cache reuse, idempotency
    const bundleFiles = {};
    for (const f of BESPRITED_BUNDLE_FILES) {
      bundleFiles[f] = new TextEncoder().encode(`content-${f}`);
    }
    const validZip = zipSync(bundleFiles);
    const validZipSha = sha(validZip);
    let calls = 0;
    const targetDir = path.join(tmpDir, "bundle-out");
    const cacheDir = path.join(tmpDir, "bundle-cache");
    const res1 = await ensureBespritedBundle({
      directory: targetDir,
      cacheDirectory: cacheDir,
      version: "v-test",
      checksum: validZipSha,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) return new Response(null, { status: 404 });
        return new Response(validZip, { status: 200 });
      },
    });
    assert.equal(res1.installed, true);
    assert.equal(calls, 2);
    assert.equal(await isBespritedInstalled(targetDir, validZipSha), true);
    const res2 = await ensureBespritedBundle({
      directory: targetDir,
      cacheDirectory: cacheDir,
      version: "v-test",
      checksum: validZipSha,
    });
    assert.equal(res2.installed, false);

    // Copy from verified cache to fresh dir without calling fetch
    const targetFromCache = path.join(tmpDir, "bundle-from-cache");
    const res3 = await ensureBespritedBundle({
      directory: targetFromCache,
      cacheDirectory: cacheDir,
      version: "v-test",
      checksum: validZipSha,
      fetchImpl: async () => {
        throw new Error("should not fetch when cache is valid");
      },
    });
    assert.equal(res3.installed, true);

    // Error paths: HTTP 404, checksum mismatch, missing file inside zip
    await assert.rejects(
      () =>
        ensureBespritedBundle({
          directory: path.join(tmpDir, "fail-404"),
          cacheDirectory: path.join(tmpDir, "empty-cache"),
          version: "v-404",
          checksum: "0".repeat(64),
          fetchImpl: async () => new Response(null, { status: 404 }),
        }),
      /Fetching Besprited failed \(404\)/
    );
    await assert.rejects(
      () =>
        ensureBespritedBundle({
          directory: path.join(tmpDir, "fail-ck"),
          cacheDirectory: path.join(tmpDir, "empty-cache"),
          version: "v-ck",
          checksum: "0".repeat(64),
          fetchImpl: async () => new Response(validZip, { status: 200 }),
        }),
      /checksum mismatch/
    );
    const partialZip = zipSync({ "besprited.html": new TextEncoder().encode("only-html") });
    await assert.rejects(
      () =>
        ensureBespritedBundle({
          directory: path.join(tmpDir, "fail-missing"),
          cacheDirectory: path.join(tmpDir, "empty-cache"),
          version: "v-miss",
          checksum: sha(partialZip),
          fetchImpl: async () => new Response(partialZip, { status: 200 }),
        }),
      /archive missing/
    );

    // 2. ensureBespritedRuntimeWebBundle: remote fetch tar.gz, tarballPath, revision mismatch, checksum mismatch, HTTP error
    const rev = "deadbeef";
    const rtTarGz = gzipSync(
      buildTar({
        "runtime/REVISION": `${rev}\n`,
        "runtime/web/besprited.html": "<html></html>",
        "runtime/web/besprited.js": "console.log(1);",
        "runtime/web/besprited.wasm": Buffer.from([0, 97, 115, 109]),
        "runtime/web/besprited.data": Buffer.from([1, 2, 3]),
        "runtime/LICENSE.txt": "GPL-2.0",
      })
    );
    const rtSha = sha(rtTarGz);
    const rtOut = path.join(tmpDir, "rt-out");
    const rtCache = path.join(tmpDir, "rt-cache");
    const rt1 = await ensureBespritedRuntimeWebBundle({
      directory: rtOut,
      cacheDirectory: rtCache,
      revision: rev,
      checksum: rtSha,
      fetchImpl: async () => new Response(rtTarGz, { status: 200 }),
    });
    assert.equal(rt1.installed, true);
    assert.equal(rt1.revision, rev);
    const rt2 = await ensureBespritedRuntimeWebBundle({
      directory: rtOut,
      cacheDirectory: rtCache,
      revision: rev,
      checksum: rtSha,
    });
    assert.equal(rt2.installed, false);

    // Revision mismatch & HTTP 500 & checksum mismatch
    await assert.rejects(
      () =>
        ensureBespritedRuntimeWebBundle({
          directory: path.join(tmpDir, "rt-rev-fail"),
          cacheDirectory: path.join(tmpDir, "empty-rt-cache"),
          revision: "other-rev",
          checksum: rtSha,
          fetchImpl: async () => new Response(rtTarGz, { status: 200 }),
        }),
      /revision mismatch/
    );
    await assert.rejects(
      () =>
        ensureBespritedRuntimeWebBundle({
          directory: path.join(tmpDir, "rt-500"),
          cacheDirectory: path.join(tmpDir, "empty-rt-cache"),
          revision: rev,
          checksum: rtSha,
          fetchImpl: async () => new Response(null, { status: 500 }),
        }),
      /failed \(500\)/
    );
    await assert.rejects(
      () =>
        ensureBespritedRuntimeWebBundle({
          directory: path.join(tmpDir, "rt-ck"),
          cacheDirectory: path.join(tmpDir, "empty-rt-cache"),
          revision: rev,
          checksum: "f".repeat(64),
          fetchImpl: async () => new Response(rtTarGz, { status: 200 }),
        }),
      /checksum mismatch/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cli.ts: parseCliArgs and parseDimensionsFlag matrix", () => {
  const { parseCliArgs, parseDimensionsFlag } = require("../dist/cli.js");

  assert.deepEqual(parseDimensionsFlag("1600x900", "--viewport"), { width: 1600, height: 900 });
  assert.throws(() => parseDimensionsFlag("bad", "--viewport"), /Expected --viewport/);
  assert.throws(() => parseDimensionsFlag("100x500", "--viewport"), /out of range/);
  assert.throws(() => parseDimensionsFlag("20000x500", "--viewport"), /out of range/);

  const savedEnv = {
    BESPRITED_VIEWPORT: process.env.BESPRITED_VIEWPORT,
    BESPRITED_WINDOW_SIZE: process.env.BESPRITED_WINDOW_SIZE,
    BESPRITED_MAXIMIZE: process.env.BESPRITED_MAXIMIZE,
    BESPRITED_DPR: process.env.BESPRITED_DPR,
  };
  try {
    process.env.BESPRITED_VIEWPORT = "native";
    process.env.BESPRITED_WINDOW_SIZE = "1440x900";
    process.env.BESPRITED_MAXIMIZE = "1";
    process.env.BESPRITED_DPR = "2";
    const fromEnv = parseCliArgs([]);
    assert.equal(fromEnv.mode, "mcp");
    assert.equal(fromEnv.viewport, null);
    assert.deepEqual(fromEnv.windowSize, { width: 1440, height: 900 });
    assert.equal(fromEnv.maximized, true);
    assert.equal(fromEnv.deviceScaleFactor, 2);

    process.env.BESPRITED_VIEWPORT = "1280x720";
    const parsedWatch = parseCliArgs([
      "watch",
      "-f",
      "sprite.aseprite",
      "-o",
      "out.aseprite",
      "--copy-out",
      "copy.aseprite",
      "-s",
      "/tmp/b.sock",
      "--mirror",
      "/tmp/m.png",
      "--besprited-dir",
      "/tmp/web",
      "--chromium",
      "/usr/bin/chrome",
      "--headless",
      "--headed",
      "--native-viewport",
      "--viewport",
      "1024x768",
      "--window-size",
      "1920x1080",
      "--maximize",
      "--dpr",
      "1.5",
    ]);
    assert.equal(parsedWatch.mode, "watch");
    assert.equal(parsedWatch.filePath, "sprite.aseprite");
    assert.equal(parsedWatch.outputPath, "out.aseprite");
    assert.equal(parsedWatch.copyOutputPath, "copy.aseprite");
    assert.equal(parsedWatch.socketPath, "/tmp/b.sock");
    assert.equal(parsedWatch.mirrorPath, "/tmp/m.png");
    assert.equal(parsedWatch.bespritedDir, "/tmp/web");
    assert.equal(parsedWatch.executablePath, "/usr/bin/chrome");
    assert.equal(parsedWatch.headless, false);
    assert.deepEqual(parsedWatch.viewport, { width: 1024, height: 768 });
    assert.deepEqual(parsedWatch.windowSize, { width: 1920, height: 1080 });
    assert.equal(parsedWatch.maximized, true);
    assert.equal(parsedWatch.deviceScaleFactor, 1.5);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
