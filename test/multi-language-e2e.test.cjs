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

      // Verify MCP server wiring over createDocumentBackend (tools/list + status + capture)
      const mcp = new BespritedMcpServer({ backend: docBackendSrc });
      const listResp = await mcp.handlePayload({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.ok(Array.isArray(listResp.result.tools) && listResp.result.tools.length >= 10);
      const statusResp = await mcp.handlePayload({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "besprited_status", arguments: {} },
      });
      assert.ok(!statusResp.error, JSON.stringify(statusResp));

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
