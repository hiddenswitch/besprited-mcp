"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const serverPkg = require("../server.js");
const nextPkg = require("../next.js");
const backendPkg = require("../document-backend.js");
const serverCliPkg = require("../dist/server-cli.js");

function makeFakeWebDir(rootDir) {
  const webDir = path.join(rootDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "besprited.html"), "<!doctype html><title>Besprited</title>");
  fs.writeFileSync(path.join(webDir, "besprited.js"), "console.log('besprited');");
  fs.writeFileSync(path.join(webDir, "besprited.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  fs.writeFileSync(path.join(webDir, "besprited.data"), Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(path.join(webDir, "LICENSE.txt"), "GPL-2.0");
  fs.writeFileSync(path.join(webDir, "README.md"), "Bundle");
  return webDir;
}

test("createBespritedServer serves web assets with COOP/COEP, ETag 304, and blocks traversal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-srv-assets-"));
  const webDir = makeFakeWebDir(tmpDir);
  const srv = serverPkg.createBespritedServer({
    webDir,
    coep: "credentialless",
    assetPrefix: "/static/besprited",
  });
  const handle = await srv.listen({ port: 0 });
  try {
    const res = await fetch(`${handle.origin}/static/besprited/besprited.wasm`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/wasm");
    assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(res.headers.get("cross-origin-embedder-policy"), "credentialless");
    const etag = res.headers.get("etag");
    assert.ok(etag);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes], [0x00, 0x61, 0x73, 0x6d]);

    const notModified = await fetch(`${handle.origin}/static/besprited/besprited.wasm`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(notModified.status, 304);

    const bridge = await fetch(`${handle.origin}/static/besprited/browser.js`);
    assert.equal(bridge.status, 200);
    assert.match(bridge.headers.get("content-type") || "", /javascript/);

    const traversal = await fetch(`${handle.origin}/static/besprited/..%2Fpackage.json`);
    assert.equal(traversal.status, 404);

    const health = await fetch(`${handle.origin}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.webBundleReady, true);
  } finally {
    await handle.close();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createBespritedServer enforces auth, rehydration, ticket minting, and WebSocket bridge + close codes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-srv-bridge-"));
  const webDir = makeFakeWebDir(tmpDir);
  let rehydratedCalls = 0;

  const srv = serverPkg.createBespritedServer({
    webDir,
    wsPath: "/api/besprited/ws",
    sessionPath: "/api/besprited/session",
    authenticate(req) {
      const user = req.headers["x-test-user"];
      return typeof user === "string" && user ? user : null;
    },
    async onRehydrate({ sessionId, userSub }) {
      rehydratedCalls++;
      if (sessionId !== "bwg_rehydrate_me") return null;
      const now = Date.now();
      return {
        id: sessionId,
        document: "doc-rehydrated",
        name: "Recovered.aseprite",
        upstreamUrl: "ws://127.0.0.1:1/documents",
        token: "secret-upstream-token",
        readOnly: false,
        userSub,
        createdAt: now,
        expiresAt: now + 60_000,
      };
    },
    resolveUpstream() {
      let textHandler = () => {};
      let binaryHandler = () => {};
      let closeHandler = () => {};
      return {
        sendText(data) {
          if (data === "close-1008") {
            closeHandler(1008, "Revoked");
          } else {
            textHandler(`echo:${data}`);
          }
        },
        sendBinary(buf) {
          binaryHandler(Buffer.concat([Buffer.from([0xff]), buf]));
        },
        close(code, reason) {
          closeHandler(code ?? 1000, reason ?? "");
        },
        onText(cb) {
          textHandler = cb;
        },
        onBinary(cb) {
          binaryHandler = cb;
        },
        onClose(cb) {
          closeHandler = cb;
        },
      };
    },
  });

  const handle = await srv.listen({ port: 0 });
  try {
    // 1. Unauthenticated rejected
    const unauth = await fetch(`${handle.origin}/api/besprited/session?session=bwg_rehydrate_me`);
    assert.equal(unauth.status, 401);

    // 2. Rehydration + ticket minting for authenticated user
    const res = await fetch(`${handle.origin}/api/besprited/session?session=bwg_rehydrate_me`, {
      headers: { "x-test-user": "alice" },
    });
    assert.equal(res.status, 200);
    assert.equal(rehydratedCalls, 1);
    const { session } = await res.json();
    assert.equal(session.document, "doc-rehydrated");
    assert.match(session.ticket, /^bwt_/);
    assert.match(session.wsPath, /^\/api\/besprited\/ws\?session=bwg_rehydrate_me&ticket=bwt_/);

    // 3. Another user cannot access Alice's grant
    const wrongUser = await fetch(`${handle.origin}/api/besprited/session?session=bwg_rehydrate_me`, {
      headers: { "x-test-user": "bob" },
    });
    assert.equal(wrongUser.status, 403);

    // 4. WebSocket connection over ticket negotiates besprited.v1, relays text + binary, preserves 1008 close
    const ws = new WebSocket(`${handle.origin.replace(/^http/, "ws")}${session.wsPath}`, ["besprited.v1"]);
    const events = [];
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => {
        assert.equal(ws.protocol, "besprited.v1");
        ws.send("hello");
      });
      ws.addEventListener("message", async (ev) => {
        if (typeof ev.data === "string") {
          events.push(ev.data);
          ws.send(new Uint8Array([10, 20, 30]));
        } else {
          const arr = new Uint8Array(await ev.data.arrayBuffer());
          events.push([...arr]);
          ws.send("close-1008");
        }
      });
      ws.addEventListener("close", (ev) => {
        events.push({ closed: ev.code, reason: ev.reason });
        resolve();
      });
      ws.addEventListener("error", reject);
    });
    assert.deepEqual(events[0], "echo:hello");
    assert.deepEqual(events[1], [0xff, 10, 20, 30]);
    assert.equal(events[2].closed, 1008);

    // 5. Grant revocation immediately closes an active WebSocket with 1008
    const ws2 = new WebSocket(`${handle.origin.replace(/^http/, "ws")}${session.wsPath}`, ["besprited.v1"]);
    const revokedClose = await new Promise((resolve, reject) => {
      ws2.addEventListener("open", () => {
        void srv.revokeGrant("bwg_rehydrate_me");
      });
      ws2.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
      ws2.addEventListener("error", reject);
    });
    assert.equal(revokedClose.code, 1008);
  } finally {
    await handle.close();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Next.js helpers (withBesprited, App/Pages asset & session handlers, createBespritedNextServer)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-next-test-"));
  const webDir = makeFakeWebDir(tmpDir);
  try {
    // withBesprited
    const cfg = nextPkg.withBesprited(
      {
        serverExternalPackages: ["other-pkg"],
        async headers() {
          return [{ source: "/existing", headers: [{ key: "X-Keep", value: "1" }] }];
        },
      },
      { routes: ["/authoring/:path*"], coep: "credentialless" }
    );
    assert.deepEqual(cfg.serverExternalPackages, ["other-pkg", "@hiddenswitch/besprited-mcp"]);
    const hdrs = await cfg.headers();
    assert.equal(hdrs.length, 3);
    assert.equal(hdrs[0].source, "/existing");
    assert.equal(hdrs[1].source, "/static/besprited/:path*");
    assert.equal(hdrs[2].source, "/authoring/:path*");
    assert.deepEqual(hdrs[2].headers, [
      { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
      { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
    ]);

    // App Router asset handler
    const srv = serverPkg.createBespritedServer({ webDir, wsPath: "/api/authoring/besprited-ws" });
    const assetHandler = nextPkg.createNextAssetHandler({ server: srv });
    const appRes = await assetHandler.appRoute(
      new Request("http://localhost:3000/static/besprited/besprited.html"),
      { params: Promise.resolve({ file: "besprited.html" }) }
    );
    assert.equal(appRes.status, 200);
    assert.equal(appRes.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.match(await appRes.text(), /Besprited/);

    const app304 = await assetHandler.appRoute(
      new Request("http://localhost:3000/static/besprited/besprited.html", {
        headers: { "if-none-match": appRes.headers.get("etag") },
      }),
      { params: { file: "besprited.html" } }
    );
    assert.equal(app304.status, 304);

    // App Router session handler
    const sealed = await srv.sealGrant({
      document: "doc-next",
      name: "Card.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "tok-123",
      userSub: "u1",
    });
    const sessionHandler = nextPkg.createNextSessionHandler(srv, {
      authenticateWebRequest: (req) => req.headers.get("x-user"),
    });
    const sessUnauth = await sessionHandler.appRoute.GET(
      new Request(`http://localhost:3000/api/besprited/session?session=${sealed.sessionId}`)
    );
    assert.equal(sessUnauth.status, 401);
    const sessOk = await sessionHandler.appRoute.GET(
      new Request(`http://localhost:3000/api/besprited/session?session=${sealed.sessionId}`, {
        headers: { "x-user": "u1" },
      })
    );
    assert.equal(sessOk.status, 200);
    const sessJson = await sessOk.json();
    assert.equal(sessJson.session.document, "doc-next");

    // createBespritedNextServer
    let didPrepare = false;
    const fakeNextApp = {
      didWebSocketSetup: false,
      async prepare() {
        didPrepare = true;
      },
      getRequestHandler() {
        return (_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("next-page-ok");
        };
      },
    };
    const nextSrv = await nextPkg.createBespritedNextServer({
      nextApp: fakeNextApp,
      bespritedServer: srv,
      port: 0,
    });
    assert.equal(didPrepare, true);
    assert.equal(fakeNextApp.didWebSocketSetup, true);
    const listening = await nextSrv.listen();
    try {
      const pageRes = await fetch(`${listening.origin}/authoring/123`);
      assert.equal(await pageRes.text(), "next-page-ok");
      const wasmRes = await fetch(`${listening.origin}/static/besprited/besprited.wasm`);
      assert.equal(wasmRes.status, 200);
    } finally {
      await nextSrv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createBespritedServer live end-to-end TCP WebSocket proxy against native document worker", async (t) => {
  const root = path.resolve(process.env.BESPRITED_ROOT || path.join(__dirname, "../../Besprited"));
  const localWorker = path.resolve(__dirname, "../.local-runtime/besprited-document-server");
  const worker = path.resolve(
    process.env.BESPRITED_WORKER ||
      (fs.existsSync(localWorker) ? localWorker : path.join(root, "build-native/bin/besprited-document-server"))
  );
  if (!fs.existsSync(worker) || !fs.existsSync(path.join(root, "server/managed.py"))) {
    t.skip("Native besprited-document-server not available");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-srv-live-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const prevStateDir = process.env.BESPRITED_STATE_DIR;
  process.env.BESPRITED_STATE_DIR = stateDir;

  const artFile = path.join(tmpDir, "live.aseprite");
  const srv = serverPkg.createBespritedServer({
    bespritedRoot: root,
    workerPath: worker,
    wsPath: "/api/besprited/ws",
  });
  const handle = await srv.listen({ port: 0 });
  let client;
  try {
    const { publicGrant } = await srv.openLocalDocument(artFile, {
      create: { width: 16, height: 16 },
      userSub: "artist-1",
    });
    const minted = await srv.mintTicket(publicGrant.sessionId, "artist-1");
    const wsUrl = `${handle.origin.replace(/^http/, "ws")}${minted.wsPath}`;

    client = await backendPkg.createDocumentBackend({
      url: wsUrl,
      document: minted.document,
      token: minted.token,
    });
    const layers = await client.executeOperation({ action: "list-layers" });
    assert.equal(layers.data.width, 16);
    assert.equal(layers.data.height, 16);

    const painted = await client.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      expectedRevision: 0,
      pixels: [{ x: 3, y: 4, rgba: [255, 64, 32, 255] }],
    });
    assert.equal(painted.revision, 1);

    const saved = await client.executeOperation({ action: "save", expectedRevision: 1 });
    assert.equal(saved.revision, 1);
    assert.ok(fs.existsSync(artFile));
  } finally {
    await client?.close?.();
    await handle.close();
    await srv.close();
    if (prevStateDir === undefined) delete process.env.BESPRITED_STATE_DIR;
    else process.env.BESPRITED_STATE_DIR = prevStateDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createMockRedis(mode = "getdel") {
  const data = new Map();
  const ttls = new Map();
  const base = {
    data,
    ttls,
    async get(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async set(key, value, exMode, seconds) {
      assert.equal(exMode, "EX");
      assert.ok(seconds >= 1);
      data.set(key, value);
      ttls.set(key, seconds);
      return "OK";
    },
    async del(...keys) {
      let n = 0;
      for (const k of keys) if (data.delete(k)) n++;
      return n;
    },
  };
  if (mode === "getdel") {
    base.getdel = async (key) => {
      const val = data.has(key) ? data.get(key) : null;
      data.delete(key);
      return val;
    };
  } else if (mode === "eval") {
    base.eval = async (_script, numKeys, key) => {
      assert.equal(numKeys, 1);
      const val = data.has(key) ? data.get(key) : null;
      data.delete(key);
      return val;
    };
  }
  return base;
}

test("RedisBespritedGrantStore covers TTLs, corrupt/expired records, GETDEL, Lua EVAL, and 16-way single-use TOCTOU", async () => {
  for (const mode of ["getdel", "eval", "fallback"]) {
    const redis = createMockRedis(mode);
    const store = new serverPkg.RedisBespritedGrantStore(redis, { prefix: "test:besprited:" });

    const now = Date.now();
    const grant = {
      id: "bwg_r1",
      document: "doc-r1",
      name: "Redis.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "tok",
      readOnly: false,
      userSub: "alice",
      createdAt: now,
      expiresAt: now + 30_000,
    };
    await store.setGrant(grant);
    assert.deepEqual(await store.getGrant("bwg_r1"), grant);
    assert.ok(redis.ttls.get("test:besprited:grant:bwg_r1") >= 29);

    // Corrupt JSON and expired grants are safely rejected & cleaned up
    redis.data.set("test:besprited:grant:corrupt", "{not-json");
    assert.equal(await store.getGrant("corrupt"), null);
    await store.setGrant({ ...grant, id: "bwg_expired", expiresAt: now - 1000 });
    assert.equal(await store.getGrant("bwg_expired"), null);

    // Tickets: getTicket, expired cleanup, deleteTicket, and consumeTicket
    const ticket = { ticket: "bwt_r1", grantId: "bwg_r1", userSub: "alice", expiresAt: now + 10_000 };
    await store.setTicket(ticket);
    assert.deepEqual(await store.getTicket("bwt_r1"), ticket);
    const consumed = await store.consumeTicket("bwt_r1");
    assert.deepEqual(consumed, ticket);
    assert.equal(await store.consumeTicket("bwt_r1"), null);

    redis.data.set("test:besprited:ticket:corrupt", "{bad");
    assert.equal(await store.getTicket("corrupt"), null);
    redis.data.set("test:besprited:ticket:corrupt2", "{bad");
    assert.equal(await store.consumeTicket("corrupt2"), null);

    await store.setTicket({ ticket: "bwt_exp", grantId: "bwg_r1", expiresAt: now - 500 });
    assert.equal(await store.getTicket("bwt_exp"), null);
    await store.setTicket({ ticket: "bwt_exp2", grantId: "bwg_r1", expiresAt: now - 500 });
    assert.equal(await store.consumeTicket("bwt_exp2"), null);

    await store.setTicket({ ticket: "bwt_del", grantId: "bwg_r1", expiresAt: now + 5000 });
    await store.deleteTicket("bwt_del");
    assert.equal(await store.getTicket("bwt_del"), null);
    await store.deleteGrant("bwg_r1");
    assert.equal(await store.getGrant("bwg_r1"), null);
  }

  // 16-way concurrent WebSocket upgrade stampede backed by RedisBespritedGrantStore (GETDEL)
  const redis = createMockRedis("getdel");
  const origGetdel = redis.getdel;
  redis.getdel = async (key) => {
    const val = await origGetdel(key);
    await new Promise((r) => setTimeout(r, 8));
    return val;
  };
  const store = new serverPkg.RedisBespritedGrantStore(redis);
  let upstreamCount = 0;
  const srv = serverPkg.createBespritedServer({
    grantStore: store,
    singleUseTickets: true,
    wsPath: "/ws",
    resolveUpstream() {
      upstreamCount++;
      let closeCb = () => {};
      return {
        sendText() {},
        sendBinary() {},
        close(c, r) {
          closeCb(c ?? 1000, r ?? "");
        },
        onText() {},
        onBinary() {},
        onClose(cb) {
          closeCb = cb;
        },
      };
    },
  });
  const handle = await srv.listen({ port: 0 });
  try {
    const sealed = await srv.sealGrant({
      document: "doc-redis-race",
      name: "Race.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "tok",
    });
    const minted = await srv.mintTicket(sealed.sessionId);
    const wsUrl = `${handle.origin.replace(/^http/, "ws")}${minted.wsPath}`;
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, () => {
        return new Promise((resolve) => {
          const ws = new WebSocket(wsUrl, ["besprited.v1"]);
          let ok = false;
          ws.addEventListener("open", () => {
            ok = true;
            ws.close(1000);
            resolve(true);
          });
          ws.addEventListener("error", () => {
            if (!ok) resolve(false);
          });
        });
      })
    );
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.equal(upstreamCount, 1);
  } finally {
    await handle.close();
    await srv.close();
  }
});

test("runStandaloneServerCli parses flags, validates --coep, serves --json & text modes, and shuts down cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-cli-test-"));
  const webDir = makeFakeWebDir(tmpDir);
  try {
    assert.equal(await serverCliPkg.runStandaloneServerCli(["--help"]), null);
    await assert.rejects(
      () => serverCliPkg.runStandaloneServerCli(["--coep", "invalid-policy"]),
      /Invalid --coep value/
    );

    const startedJson = await serverCliPkg.runStandaloneServerCli(
      [
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--ws-path",
        "/custom-ws",
        "--asset-prefix",
        "/custom-assets",
        "--session-path",
        "/custom-session",
        "--web-dir",
        webDir,
        "--coep",
        "require-corp",
        "--json",
      ],
      { registerSignalHandlers: false }
    );
    assert.ok(startedJson);
    try {
      const res = await fetch(`${startedJson.handle.origin}/custom-assets/besprited.wasm`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cross-origin-embedder-policy"), "require-corp");
    } finally {
      await startedJson.handle.close();
      await startedJson.server.close();
    }

    const startedText = await serverCliPkg.runStandaloneServerCli(
      ["--port", "0", "--web-dir", webDir, "--coep", "credentialless"],
      { registerSignalHandlers: false }
    );
    assert.ok(startedText);
    try {
      const h = await fetch(`${startedText.handle.origin}/healthz`);
      assert.equal(h.status, 200);
    } finally {
      await startedText.handle.close();
      await startedText.server.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Next.js App Router & server HTTP error branches (400/403/404/405)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-err-test-"));
  const webDir = makeFakeWebDir(tmpDir);
  const srv = serverPkg.createBespritedServer({ webDir });
  const assetHandler = nextPkg.createNextAssetHandler({ server: srv });
  const sessionHandler = nextPkg.createNextSessionHandler(srv, {
    authenticateWebRequest: (req) => req.headers.get("x-user"),
  });
  try {
    const a404 = await assetHandler.appRoute(
      new Request("http://localhost:3000/static/besprited/missing.bin"),
      { params: { file: "missing.bin" } }
    );
    assert.equal(a404.status, 404);

    const s400 = await sessionHandler.appRoute.GET(
      new Request("http://localhost:3000/api/besprited/session", { headers: { "x-user": "u1" } })
    );
    assert.equal(s400.status, 400);

    const s404 = await sessionHandler.appRoute.GET(
      new Request("http://localhost:3000/api/besprited/session?session=bwg_missing", { headers: { "x-user": "u1" } })
    );
    assert.equal(s404.status, 404);

    const sealed = await srv.sealGrant({
      document: "doc-e",
      name: "E.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "tok",
      userSub: "u1",
    });
    const s403 = await sessionHandler.appRoute.GET(
      new Request(`http://localhost:3000/api/besprited/session?session=${sealed.sessionId}`, {
        headers: { "x-user": "u2" },
      })
    );
    assert.equal(s403.status, 403);

    const badJson = await sessionHandler.appRoute.POST(
      new Request("http://localhost:3000/api/besprited/session", {
        method: "POST",
        headers: { "x-user": "u1" },
        body: "{bad",
      })
    );
    assert.equal(badJson.status, 400);

    const badAction = await sessionHandler.appRoute.POST(
      new Request("http://localhost:3000/api/besprited/session", {
        method: "POST",
        headers: { "x-user": "u1", "content-type": "application/json" },
        body: JSON.stringify({ action: "unknown" }),
      })
    );
    assert.equal(badAction.status, 400);

    const revoke403 = await sessionHandler.appRoute.POST(
      new Request("http://localhost:3000/api/besprited/session", {
        method: "POST",
        headers: { "x-user": "u2", "content-type": "application/json" },
        body: JSON.stringify({ action: "revoke", sessionId: sealed.sessionId }),
      })
    );
    assert.equal(revoke403.status, 403);

    const revokeOk = await sessionHandler.appRoute.POST(
      new Request("http://localhost:3000/api/besprited/session", {
        method: "POST",
        headers: { "x-user": "u1", "content-type": "application/json" },
        body: JSON.stringify({ action: "revoke", sessionId: sealed.sessionId }),
      })
    );
    assert.equal(revokeOk.status, 200);
    assert.equal(await srv.getGrant(sealed.sessionId), null);

    const m405 = await sessionHandler.appRoute.GET(
      new Request("http://localhost:3000/api/besprited/session", {
        method: "DELETE",
        headers: { "x-user": "u1" },
      })
    );
    assert.equal(m405.status, 405);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SignedBespritedGrantStore works statelessly across pods with zero Redis, rejects tampering, and blocks 16-way replay", async () => {
  assert.throws(() => new serverPkg.SignedBespritedGrantStore({ secret: "too-short" }), /at least 16 bytes/);

  const sharedSecret = "besprited-embedded-cluster-secret-key-2026";
  // Simulate Pod A minting grant & ticket, and Pod B (completely separate store instance!) verifying & upgrading!
  const podAStore = new serverPkg.SignedBespritedGrantStore({ secret: sharedSecret });
  const podBStore = new serverPkg.SignedBespritedGrantStore({ secret: sharedSecret });
  const wrongSecretStore = new serverPkg.SignedBespritedGrantStore({ secret: "different-secret-key-must-fail-000" });

  let upstreamCount = 0;
  const makeServer = (grantStore) =>
    serverPkg.createBespritedServer({
      grantStore,
      singleUseTickets: true,
      wsPath: "/ws",
      resolveUpstream() {
        upstreamCount++;
        let closeCb = () => {};
        return {
          sendText(msg) {
            // echo back to confirm live bridge
          },
          sendBinary() {},
          close(c, r) {
            closeCb(c ?? 1000, r ?? "");
          },
          onText() {},
          onBinary() {},
          onClose(cb) {
            closeCb = cb;
          },
        };
      },
    });

  const podA = makeServer(podAStore);
  const podB = makeServer(podBStore);
  const handleB = await podB.listen({ port: 0 });
  try {
    // Pod A seals a grant and mints a ticket (ZERO Redis / ZERO shared DB!)
    const sealed = await podA.sealGrant({
      document: "doc-stateless",
      name: "Stateless.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "upstream-secret-token",
      userSub: "alice",
    });
    assert.match(sealed.sessionId, /^bwg_/);
    const minted = await podA.mintTicket(sealed.sessionId, "alice");
    assert.match(minted.ticket, /^bwt_/);

    // Pod B decrypts & verifies the grant minted on Pod A!
    const onPodB = await podB.getGrant(sealed.sessionId);
    assert.ok(onPodB);
    assert.equal(onPodB.document, "doc-stateless");
    assert.equal(onPodB.token, "upstream-secret-token");

    // Wrong secret or tampered ciphertext MUST be rejected
    assert.equal(await wrongSecretStore.getGrant(sealed.sessionId), null);
    assert.equal(await podBStore.getGrant(sealed.sessionId.slice(0, -2) + "AA"), null);
    assert.equal(await podBStore.getTicket("bwt_invalid"), null);

    // 16-way concurrent single-use WS upgrade stampede on Pod B using Pod A's ticket -> exactly 1 winner!
    const wsUrl = `${handleB.origin.replace(/^http/, "ws")}${minted.wsPath}`;
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, () => {
        return new Promise((resolve) => {
          const ws = new WebSocket(wsUrl, ["besprited.v1"]);
          let ok = false;
          ws.addEventListener("open", () => {
            ok = true;
            ws.close(1000);
            resolve(true);
          });
          ws.addEventListener("error", () => {
            if (!ok) resolve(false);
          });
        });
      })
    );
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.equal(upstreamCount, 1);

    // Local revocation immediately invalidates the grant
    await podB.revokeGrant(sealed.sessionId);
    assert.equal(await podB.getGrant(sealed.sessionId), null);
  } finally {
    await handleB.close();
    await podA.close();
    await podB.close();
  }
});
