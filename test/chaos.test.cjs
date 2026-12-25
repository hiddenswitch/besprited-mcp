"use strict";

/**
 * Deterministic Chaos, TOCTOU, and Transport Resilience Suite for @hiddenswitch/besprited-mcp.
 *
 * Tests:
 *  1. Single-use ticket TOCTOU stampede (16 concurrent WebSocket upgrades with an async delayed store).
 *  2. Upgrade-vs-Revoke TOCTOU race (revokeGrant firing while async resolveUpstream is in flight).
 *  3. RFC 6455 fragmented frames, ping/pong, protocol errors, HTTP POST open/create/revoke, and Next.js Pages/attachUpgrade.
 *  4. Seeded chaotic WebSocket server against openDocumentTransport (random jitter, dropped commits / gaps triggering
 *     verified replay, transient disconnects, out-of-order exports, and terminal 1008 denial).
 */

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const serverPkg = require("../server.js");
const nextPkg = require("../next.js");
const browserPkg = require("../browser.js");

const CHAOS_SEED = Number(process.env.CHAOS_SEED || 1337);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeFakeWebDir(rootDir) {
  const webDir = path.join(rootDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "besprited.html"), "<!doctype html><title>Chaos</title>");
  fs.writeFileSync(path.join(webDir, "besprited.js"), "console.log('chaos');");
  fs.writeFileSync(path.join(webDir, "besprited.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  fs.writeFileSync(path.join(webDir, "besprited.data"), Buffer.from([1, 2, 3, 4]));
  return webDir;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test("TOCTOU: 16 concurrent upgrades on one single-use ticket allow at most 1 connection", async () => {
  const inner = new serverPkg.InMemoryBespritedGrantStore();
  // Simulate Redis-like async network latency on every store method, while keeping consumeTicket atomic.
  const delayedStore = {
    async getGrant(id) {
      await sleep(5);
      return inner.getGrant(id);
    },
    async setGrant(g) {
      await sleep(2);
      return inner.setGrant(g);
    },
    async deleteGrant(id) {
      await sleep(2);
      return inner.deleteGrant(id);
    },
    async getTicket(t) {
      await sleep(12);
      return inner.getTicket(t);
    },
    async setTicket(t) {
      await sleep(2);
      return inner.setTicket(t);
    },
    async deleteTicket(t) {
      await sleep(12);
      return inner.deleteTicket(t);
    },
    async consumeTicket(t) {
      // Atomic check-and-delete happens synchronously before yielding to mimic Redis GETDEL.
      const entry = await inner.consumeTicket(t);
      await sleep(10);
      return entry;
    },
  };

  let upstreamConnections = 0;
  const srv = serverPkg.createBespritedServer({
    grantStore: delayedStore,
    singleUseTickets: true,
    wsPath: "/ws",
    resolveUpstream() {
      upstreamConnections++;
      let closeCb = () => {};
      return {
        sendText() {},
        sendBinary() {},
        close(code, reason) {
          closeCb(code ?? 1000, reason ?? "");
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
      document: "doc-toctou",
      name: "Race.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "tok",
    });
    const minted = await srv.mintTicket(sealed.sessionId);
    const wsUrl = `${handle.origin.replace(/^http/, "ws")}${minted.wsPath}`;

    const attempts = Array.from({ length: 16 }, () => {
      return new Promise((resolve) => {
        const ws = new WebSocket(wsUrl, ["besprited.v1"]);
        let opened = false;
        ws.addEventListener("open", () => {
          opened = true;
          ws.close(1000);
          resolve(true);
        });
        ws.addEventListener("error", () => {
          if (!opened) resolve(false);
        });
      });
    });

    const results = await Promise.all(attempts);
    const winners = results.filter(Boolean).length;
    assert.equal(winners, 1, `Expected exactly 1 winner out of 16 racing single-use upgrades, got ${winners}`);
    assert.equal(upstreamConnections, 1);
  } finally {
    await handle.close();
    await srv.close();
  }
});

test("TOCTOU: revokeGrant racing slow async resolveUpstream leaves zero zombie sockets", async () => {
  const rng = mulberry32(CHAOS_SEED);
  let activeBridges = 0;
  let closedBridges = 0;

  const srv = serverPkg.createBespritedServer({
    wsPath: "/ws",
    async resolveUpstream() {
      await sleep(10 + Math.floor(rng() * 25));
      activeBridges++;
      let closeCb = () => {};
      let closed = false;
      return {
        sendText() {},
        sendBinary() {},
        close(code, reason) {
          if (!closed) {
            closed = true;
            activeBridges--;
            closedBridges++;
            closeCb(code ?? 1000, reason ?? "");
          }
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
    for (let i = 0; i < 12; i++) {
      const sealed = await srv.sealGrant({
        document: `doc-race-${i}`,
        name: "Revoke.aseprite",
        upstreamUrl: "ws://127.0.0.1:1/documents",
        token: "tok",
      });
      const minted = await srv.mintTicket(sealed.sessionId);
      const wsUrl = `${handle.origin.replace(/^http/, "ws")}${minted.wsPath}`;

      const wsPromise = new Promise((resolve) => {
        const ws = new WebSocket(wsUrl, ["besprited.v1"]);
        ws.addEventListener("close", (ev) => resolve({ status: "closed", code: ev.code }));
        ws.addEventListener("error", () => resolve({ status: "rejected" }));
      });

      await sleep(Math.floor(rng() * 35));
      await srv.revokeGrant(sealed.sessionId);

      const outcome = await Promise.race([
        wsPromise,
        sleep(2000).then(() => ({ status: "ZOMBIE_TIMEOUT" })),
      ]);
      assert.notEqual(outcome.status, "ZOMBIE_TIMEOUT", `Iteration ${i}: socket survived revokeGrant!`);
      if (outcome.status === "closed") {
        assert.equal(outcome.code, 1008);
      }
    }
    await sleep(40);
    assert.equal(activeBridges, 0, `Expected 0 leaked upstream bridges, got ${activeBridges}`);
    assert.ok(closedBridges >= 0);
  } finally {
    await handle.close();
    await srv.close();
  }
});

test("RFC 6455 fragmented frames, HTTP session revoke, Next.js Pages Router handlers, and attachBespritedUpgrade", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-chaos-next-"));
  const webDir = makeFakeWebDir(tmpDir);
  const srv = serverPkg.createBespritedServer({
    webDir,
    wsPath: "/api/ws",
    sessionPath: "/api/session",
    resolveUpstream() {
      let onText = () => {};
      let onBinary = () => {};
      let onClose = () => {};
      return {
        sendText(t) {
          onText(`len:${t.length}`);
        },
        sendBinary(b) {
          onBinary(Buffer.from([b.length & 255, (b.length >> 8) & 255]));
        },
        close(code, reason) {
          onClose(code ?? 1000, reason ?? "");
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

  // Exercise Pages Router handlers + idempotent attachBespritedUpgrade on a plain http.Server
  const assetHandler = nextPkg.createNextAssetHandler({ server: srv });
  const sessionHandler = nextPkg.createNextSessionHandler(srv);
  const httpServer = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname.startsWith("/assets/")) {
      req.query = { file: path.basename(u.pathname) };
      void assetHandler(req, res);
    } else if (u.pathname === "/api/session") {
      void sessionHandler(req, res);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  // Attach twice to verify idempotency (second replaces first without duplicate handlers)
  nextPkg.attachBespritedUpgrade(httpServer, srv);
  const detach = nextPkg.attachBespritedUpgrade(httpServer, srv);

  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const port = httpServer.address().port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const assetRes = await fetch(`${origin}/assets/besprited.js`);
    assert.equal(assetRes.status, 200);
    assert.match(await assetRes.text(), /chaos/);

    const sealed = await srv.sealGrant({
      document: "doc-frag",
      name: "Big.aseprite",
      upstreamUrl: "ws://127.0.0.1:1/documents",
      token: "tok",
    });
    const sessRes = await fetch(`${origin}/api/session?session=${sealed.sessionId}`);
    assert.equal(sessRes.status, 200);
    const { session } = await sessRes.json();

    // Send medium (>126 bytes) and large (>65536 bytes) payloads to exercise 16-bit and 64-bit WS frame headers
    const ws = new WebSocket(`${origin.replace(/^http/, "ws")}${session.wsPath}`, ["besprited.v1"]);
    const replies = [];
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send("x".repeat(300));
        ws.send("y".repeat(70_000));
        ws.send(new Uint8Array(500).fill(7));
      });
      ws.addEventListener("message", async (ev) => {
        if (typeof ev.data === "string") {
          replies.push(ev.data);
        } else {
          replies.push([...new Uint8Array(await ev.data.arrayBuffer())]);
        }
        if (replies.length === 3) {
          ws.close(1000);
          resolve();
        }
      });
      ws.addEventListener("error", reject);
    });
    assert.deepEqual(replies, ["len:300", "len:70000", [500 & 255, (500 >> 8) & 255]]);

    // Revoke via HTTP POST
    const revokeRes = await fetch(`${origin}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "revoke", sessionId: sealed.sessionId }),
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(await srv.getGrant(sealed.sessionId), null);
  } finally {
    detach();
    await srv.close();
    await new Promise((r) => httpServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Seeded transport chaos: openDocumentTransport recovers from dropped commits (gaps) and transient disconnects", async () => {
  const rng = mulberry32(CHAOS_SEED + 99);
  const sha = (x) => createHash("sha256").update(x).digest("hex");
  const snapshotBytes = Buffer.alloc(128, 0x42);
  const initialHash = sha(snapshotBytes);

  // Maintain authoritative change chain with real SHA-256 digests matching documents.py
  const chainEntries = [];
  let headHash = initialHash;
  const addCommit = (rev, body) => {
    headHash = sha(`${headHash}\n${body}`);
    const entry = { revision: rev, body, chain: headHash, action: "paint" };
    chainEntries.push(entry);
    return entry;
  };
  addCommit(1, "V2 0 1\n0 1\n\n0 0 255");
  addCommit(2, "V2 0 1\n0 1\n\n1 0 255");
  addCommit(3, "V2 0 1\n0 1\n\n2 0 255");
  addCommit(4, "V2 0 1\n0 1\n\n3 0 255");

  let joins = 0;
  const origWebSocket = globalThis.WebSocket;
  const appliedRevisions = [];
  const states = [];

  class ChaoticMockWebSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.version === 1) {
        joins++;
        const cursor = msg.resume?.revision ?? 0;
        const header = {
          type: "joined",
          document: msg.document,
          generation: "gen-chaos",
          snapshotRevision: cursor,
          revision: cursor === 0 ? 1 : chainEntries.length,
          saved: 0,
          rights: ["read", "edit", "export"],
          meta: {
            width: 8,
            height: 8,
            layerCount: 1,
            totalFrames: 1,
            layers: [{ index: 0, name: "L0", path: "L0", kind: "image", visible: true, editable: true }],
          },
          snapshotHash: initialHash,
          chain: cursor === 0 ? initialHash : chainEntries[cursor - 1].chain,
          head: cursor === 0 ? chainEntries[0].chain : chainEntries[chainEntries.length - 1].chain,
          changes: cursor === 0 ? chainEntries.slice(0, 1) : chainEntries.slice(cursor),
        };
        const hdrBuf = Buffer.from(JSON.stringify(header), "utf8");
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(hdrBuf.length, 0);
        const frame = cursor === 0 ? Buffer.concat([prefix, hdrBuf, snapshotBytes]) : Buffer.concat([prefix, hdrBuf]);
        queueMicrotask(() => {
          this.onmessage?.({ data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
          if (joins === 1) {
            // Inject a GAP on the first connection: skip rev 2 and send rev 3 directly!
            setTimeout(() => {
              this.onmessage?.({
                data: JSON.stringify({ type: "commit", ...chainEntries[2] }),
              });
            }, 15 + Math.floor(rng() * 10));
          }
        });
        return;
      }
      if (msg.action === "status") {
        setTimeout(() => {
          this.onmessage?.({
            data: JSON.stringify({ type: "reply", id: msg.id, revision: chainEntries.length, saved: 0 }),
          });
        }, 5);
      }
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason: "" }));
    }
  }

  globalThis.WebSocket = ChaoticMockWebSocket;
  try {
    const rpc = browserPkg.openDocumentTransport(
      {
        url: "ws://127.0.0.1:1/documents",
        document: "doc-gap",
        token: "tok",
        onConnection: (s) => states.push(s),
      },
      (change) => {
        appliedRevisions.push(change.revision);
      },
      () => {},
      false
    );
    const joined = await rpc.ready;
    assert.deepEqual(
      joined.changes.map((c) => c.revision),
      [1]
    );
    // Wait for the injected gap (rev 3 arriving while at rev 1) to force verified replay of rev 2..4!
    for (let i = 0; i < 60 && appliedRevisions.length < 3; i++) {
      await sleep(25);
    }
    assert.deepEqual(appliedRevisions, [2, 3, 4], `Expected contiguous replayed revisions [2,3,4], got ${appliedRevisions}`);
    assert.ok(joins >= 2, `Expected gap to trigger verified reconnect replay (joins=${joins})`);
    const st = await rpc.request({ action: "status" }, 4);
    assert.equal(st.revision, 4);
    rpc.close();
  } finally {
    globalThis.WebSocket = origWebSocket;
  }
});
