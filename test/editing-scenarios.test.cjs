"use strict";

/**
 * Test-first specification suite for frontend disconnects, lost or compacted editing
 * history, verified delta replay, lost ACKs, backpressure resyncs, and multi-peer
 * conflict / discard recovery.
 *
 * Designed as the executable contract that both the current Python+C++ service AND
 * any harmonized C++ single-representation DocumentJournal must satisfy.
 */

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const browserPkg = require("../browser.js");
const serverPkg = require("../server.js");
const backendPkg = require("../document-backend.js");

const sha256 = (x) => createHash("sha256").update(x).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createSimulatedJournal(generation = "gen-1", snapshotSeed = 0x51) {
  const snapshotBytes = Buffer.alloc(128, snapshotSeed);
  const initialHash = sha256(snapshotBytes);
  const commits = [];
  let head = initialHash;

  const append = (body, op = `op-${commits.length + 1}`, action = "paint") => {
    head = sha256(`${head}\n${body}`);
    const entry = {
      revision: commits.length + 1,
      op,
      action,
      body,
      chain: head,
    };
    commits.push(entry);
    return entry;
  };

  const makeJoinFrame = (cursor = 0, overrides = {}) => {
    const header = {
      type: "joined",
      document: "doc-sim",
      generation,
      snapshotRevision: cursor,
      revision: commits.length,
      saved: 0,
      rights: ["read", "edit", "export"],
      watchExports: true,
      meta: {
        width: 16,
        height: 16,
        layerCount: 1,
        totalFrames: 1,
        layers: [{ index: 0, name: "Layer 1", path: "Layer 1", kind: "image", visible: true, editable: true }],
      },
      snapshotHash: initialHash,
      chain: cursor === 0 ? initialHash : commits[cursor - 1].chain,
      head: commits.length ? commits[commits.length - 1].chain : initialHash,
      changes: commits.slice(cursor),
      ...overrides,
    };
    const hdrBuf = Buffer.from(JSON.stringify(header), "utf8");
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(hdrBuf.length, 0);
    const body = cursor === 0 ? snapshotBytes : Buffer.alloc(0);
    const frame = Buffer.concat([prefix, hdrBuf, body]);
    return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
  };

  return {
    generation,
    snapshotBytes,
    initialHash,
    commits,
    append,
    makeJoinFrame,
  };
}

function withMockWebSocket(factory, fn) {
  const orig = globalThis.WebSocket;
  globalThis.WebSocket = factory;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.WebSocket = orig;
    });
}

test("Scenario 1: Frontend disconnects mid-session, misses offline commits, and catches up via verified delta resume", async () => {
  const journal = createSimulatedJournal("gen-resume");
  journal.append("V2 0 1\n0 1\n\n0 0 255", "init-1");

  let connections = 0;
  let resumeRequests = [];
  let activeSocket = null;
  const states = [];
  const applied = [];

  class DisconnectResumeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      activeSocket = this;
      connections++;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.version === 1) {
        if (msg.resume) resumeRequests.push(msg.resume);
        const cursor = msg.resume?.revision ?? 0;
        const frame = journal.makeJoinFrame(cursor);
        queueMicrotask(() => this.onmessage?.({ data: frame }));
      }
    }
    drop(code = 1006) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason: "network-drop" });
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason: "" }));
    }
  }

  await withMockWebSocket(DisconnectResumeSocket, async () => {
    const rpc = browserPkg.openDocumentTransport(
      {
        url: "ws://127.0.0.1:1/documents",
        document: "doc-sim",
        token: "tok",
        onConnection: (s) => states.push(s),
      },
      (change) => {
        applied.push(change.revision);
      },
      () => {},
      false
    );
    const joined = await rpc.ready;
    assert.deepEqual(
      joined.changes.map((c) => c.revision),
      [1]
    );

    // Drop the frontend connection while revisions 2, 3, 4 commit on the server!
    activeSocket.drop(1006);
    journal.append("V2 0 1\n0 1\n\n1 0 255", "offline-2");
    journal.append("V2 0 1\n0 1\n\n2 0 255", "offline-3");
    journal.append("V2 0 1\n0 1\n\n3 0 255", "offline-4");

    for (let i = 0; i < 60 && applied.length < 3; i++) await sleep(25);

    assert.equal(connections, 2);
    assert.equal(resumeRequests.length, 1);
    assert.equal(resumeRequests[0].generation, "gen-resume");
    assert.equal(resumeRequests[0].revision, 1);
    assert.equal(resumeRequests[0].chain, journal.commits[0].chain);
    assert.deepEqual(applied, [2, 3, 4]);
    assert.deepEqual(rpc.verifiedHead(), { revision: 4, head: journal.commits[3].chain });
    assert.ok(states.includes("offline") && states.at(-1) === "online");
    rpc.close();
  });
});

test("Scenario 2: Lost ACK across disconnect queues in-flight op and replays original op-ID idempotently on resume", async () => {
  const journal = createSimulatedJournal("gen-lost-ack");
  let activeSocket = null;
  const seenOpIds = new Map();
  let paintAttempts = 0;
  const applied = [];

  class LostAckSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      activeSocket = this;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.version === 1) {
        const cursor = msg.resume?.revision ?? 0;
        queueMicrotask(() => this.onmessage?.({ data: journal.makeJoinFrame(cursor) }));
        return;
      }
      if (msg.action === "paint") {
        paintAttempts++;
        if (!seenOpIds.has(msg.id)) {
          // First attempt commits on server, then network drops BEFORE commit/reply reaches client!
          const entry = journal.append("V2 0 1\n0 1\n\n4 4 255", msg.id);
          seenOpIds.set(msg.id, entry.revision);
          setTimeout(() => {
            this.readyState = 3;
            this.onclose?.({ code: 1006, reason: "lost-ack" });
          }, 10);
          return;
        }
        // Second attempt after reconnect returns idempotent duplicate reply for the already-committed revision
        const existingRev = seenOpIds.get(msg.id);
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify({ type: "reply", id: msg.id, revision: existingRev, duplicate: true }),
          })
        );
      }
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason: "" }));
    }
  }

  await withMockWebSocket(LostAckSocket, async () => {
    const rpc = browserPkg.openDocumentTransport(
      { url: "ws://127.0.0.1:1/documents", document: "doc-sim", token: "tok" },
      (c) => applied.push(c.revision),
      () => {},
      false
    );
    await rpc.ready;

    const reply = await rpc.request(
      { action: "paint", frame: 0, native: false, pixels: [[0, 4, 4, 255]] },
      0,
      "stroke-idempotent-1"
    );
    assert.equal(paintAttempts, 2);
    assert.equal(reply.duplicate, true);
    assert.equal(reply.revision, 1);
    assert.deepEqual(applied, [1]);
    assert.equal(journal.commits.length, 1, "Idempotent retry must never double-commit");
    assert.ok(activeSocket);
    rpc.close();
  });
});

test("Scenario 3: Lost editing history / generation reset (Document replaced) fails closed so host can cleanly reload", async () => {
  const oldJournal = createSimulatedJournal("gen-old-history");
  oldJournal.append("V2 0 1\n0 1\n\n0 0 255", "op-1");
  let activeSocket = null;
  let attempts = 0;
  let closedErr = null;

  class GenerationReplacedSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      activeSocket = this;
      attempts++;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.version === 1) {
        if (!msg.resume) {
          queueMicrotask(() => this.onmessage?.({ data: oldJournal.makeJoinFrame(0) }));
        } else {
          // Server compacted/replaced history -> rejects stale generation with policy close 1008
          queueMicrotask(() => {
            this.readyState = 3;
            this.onclose?.({ code: 1008, reason: "Document replaced" });
          });
        }
      }
    }
    drop() {
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "server-restart" });
    }
    close() {
      this.readyState = 3;
    }
  }

  await withMockWebSocket(GenerationReplacedSocket, async () => {
    const rpc = browserPkg.openDocumentTransport(
      { url: "ws://127.0.0.1:1/documents", document: "doc-sim", token: "tok" },
      () => {},
      (err) => {
        closedErr = err;
      },
      false
    );
    await rpc.ready;
    activeSocket.drop();

    for (let i = 0; i < 40 && !closedErr; i++) await sleep(25);
    assert.ok(closedErr, "Expected transport to fail closed on 1008 Document replaced");
    assert.match(closedErr.message, /Reopen to resync/i);
    assert.equal(attempts, 2, "Must not spin in an infinite reconnect loop after 1008");
  });
});

test("Scenario 4: Tampered or corrupted checkpoint / resume chain digest fails closed immediately", async () => {
  // 4a. Bad snapshotHash on initial join
  const badSnapJournal = createSimulatedJournal("gen-corrupt-snap");
  class BadSnapshotSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      queueMicrotask(() => this.onopen?.());
    }
    send() {
      const frame = badSnapJournal.makeJoinFrame(0, { snapshotHash: "0".repeat(64) });
      queueMicrotask(() => this.onmessage?.({ data: frame }));
    }
    close() {
      this.readyState = 3;
    }
  }
  await withMockWebSocket(BadSnapshotSocket, async () => {
    const rpc = browserPkg.openDocumentTransport(
      { url: "ws://127.0.0.1:1/documents", document: "doc-sim", token: "tok" },
      () => {},
      () => {},
      false
    );
    await assert.rejects(() => rpc.ready, /Invalid document checkpoint/);
  });

  // 4b. Bad commit chain digest mid-stream
  const badChainJournal = createSimulatedJournal("gen-corrupt-chain");
  badChainJournal.append("V2 0 1\n0 1\n\n0 0 255", "op-1");
  let closedErr = null;
  class BadCommitChainSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      queueMicrotask(() => this.onopen?.());
    }
    send() {
      const frame = badChainJournal.makeJoinFrame(0);
      queueMicrotask(() => {
        this.onmessage?.({ data: frame });
        setTimeout(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: "commit",
              revision: 2,
              op: "op-tampered",
              body: "V2 0 1\n0 1\n\n1 1 255",
              chain: "f".repeat(64),
            }),
          });
        }, 10);
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  await withMockWebSocket(BadCommitChainSocket, async () => {
    const rpc = browserPkg.openDocumentTransport(
      { url: "ws://127.0.0.1:1/documents", document: "doc-sim", token: "tok" },
      () => {},
      (err) => {
        closedErr = err;
      },
      false
    );
    await rpc.ready;
    for (let i = 0; i < 40 && !closedErr; i++) await sleep(20);
    assert.ok(closedErr, "Tampered commit chain digest must abort the transport");
  });
});

test("Scenario 5: Slow-consumer backpressure (1013) and session renewal (1012) auto-resync; revocation (1008) stops", async () => {
  const journal = createSimulatedJournal("gen-codes");
  journal.append("V2 0 1\n0 1\n\n0 0 255", "op-1");
  let activeSocket = null;
  let joins = 0;
  const applied = [];
  let fatalError = null;

  class CloseCodeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = "besprited.v1";
      this.binaryType = "arraybuffer";
      activeSocket = this;
      joins++;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.version === 1) {
        const cursor = msg.resume?.revision ?? 0;
        queueMicrotask(() => this.onmessage?.({ data: journal.makeJoinFrame(cursor) }));
      }
    }
    serverClose(code, reason) {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
    close() {
      this.readyState = 3;
    }
  }

  await withMockWebSocket(CloseCodeSocket, async () => {
    const rpc = browserPkg.openDocumentTransport(
      { url: "ws://127.0.0.1:1/documents", document: "doc-sim", token: "tok" },
      (c) => applied.push(c.revision),
      (err) => {
        fatalError = err;
      },
      false
    );
    const joined = await rpc.ready;
    assert.equal(joins, 1);
    assert.deepEqual(
      joined.changes.map((c) => c.revision),
      [1]
    );

    // 1013 Resync required (slow consumer evicted) -> auto-resumes and catches up rev 2
    journal.append("V2 0 1\n0 1\n\n1 0 255", "op-2");
    activeSocket.serverClose(1013, "Resync required");
    for (let i = 0; i < 60 && applied.length < 1; i++) await sleep(25);
    assert.deepEqual(applied, [2]);
    assert.equal(joins, 2);

    // 1012 Renew session -> auto-resumes and catches up rev 3
    journal.append("V2 0 1\n0 1\n\n2 0 255", "op-3");
    activeSocket.serverClose(1012, "Renew session");
    for (let i = 0; i < 60 && applied.length < 2; i++) await sleep(25);
    assert.deepEqual(applied, [2, 3]);
    assert.equal(joins, 3);
    assert.equal(fatalError, null);

    // 1008 Access revoked -> terminal close, no further reconnect attempts!
    activeSocket.serverClose(1008, "Access revoked");
    for (let i = 0; i < 40 && !fatalError; i++) await sleep(20);
    assert.ok(fatalError);
    await sleep(300);
    assert.equal(joins, 3, "Revoked session must never reconnect");
  });
});

test("Scenario 6 (Live native engine): Multi-peer save barrier, unsaved discard preserving peer edits, and full replayable history", async (t) => {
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-scenarios-live-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const prevStateDir = process.env.BESPRITED_STATE_DIR;
  process.env.BESPRITED_STATE_DIR = stateDir;

  const artFile = path.join(tmpDir, "collab.aseprite");
  const srv = serverPkg.createBespritedServer({
    bespritedRoot: root,
    workerPath: worker,
    wsPath: "/ws",
  });
  const handle = await srv.listen({ port: 0 });
  let alice;
  let bob;
  try {
    // Open two distinct actors on the same live document
    const openA = await srv.openLocalDocument(artFile, {
      create: { width: 16, height: 16 },
      actor: "alice",
      userSub: "alice",
    });
    const openB = await srv.openLocalDocument(artFile, {
      actor: "bob",
      userSub: "bob",
    });
    const tA = await srv.mintTicket(openA.publicGrant.sessionId, "alice");
    const tB = await srv.mintTicket(openB.publicGrant.sessionId, "bob");

    alice = await backendPkg.createDocumentBackend({
      url: `${handle.origin.replace(/^http/, "ws")}${tA.wsPath}`,
      document: tA.document,
      token: tA.token,
    });
    bob = await backendPkg.createDocumentBackend({
      url: `${handle.origin.replace(/^http/, "ws")}${tB.wsPath}`,
      document: tB.document,
      token: tB.token,
    });

    // 1. Alice paints (1,1) red and saves (rev 1, saved=1)
    const p1 = await alice.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      expectedRevision: 0,
      pixels: [{ x: 1, y: 1, rgba: [255, 0, 0, 255] }],
    });
    assert.equal(p1.revision, 1);
    const s1 = await alice.executeOperation({ action: "save", expectedRevision: 1 });
    assert.equal(s1.revision, 1);

    // 2. Alice paints unsaved (2,2) yellow (rev 2); Bob paints unsaved disjoint (8,8) blue (rev 3)
    //    (Using openDocumentTransport directly, matching browser frontend strokes before Ctrl+S!)
    const aliceRpc = browserPkg.openDocumentTransport(
      {
        url: `${handle.origin.replace(/^http/, "ws")}${tA.wsPath}`,
        document: tA.document,
        token: tA.token,
      },
      () => {},
      () => {},
      true
    );
    const bobRpc = browserPkg.openDocumentTransport(
      {
        url: `${handle.origin.replace(/^http/, "ws")}${tB.wsPath}`,
        document: tB.document,
        token: tB.token,
      },
      () => {},
      () => {},
      true
    );
    try {
      await aliceRpc.ready;
      await bobRpc.ready;
      const rgbaYellow = (255 | (255 << 8) | (0 << 16) | (255 << 24)) >>> 0;
      const rgbaBlue = (0 | (80 << 8) | (255 << 16) | (255 << 24)) >>> 0;

      const p2 = await aliceRpc.request(
        { action: "paint", frame: 0, native: false, expectedRevision: 1, pixels: [[0, 2, 2, rgbaYellow]] },
        1
      );
      assert.equal(p2.revision, 2);

      const p3 = await bobRpc.request(
        { action: "paint", frame: 0, native: false, expectedRevision: 2, pixels: [[0, 8, 8, rgbaBlue]] },
        2
      );
      assert.equal(p3.revision, 3);

      // 3. Alice discards her unsaved strokes -> (2,2) reverts to transparent,
      //    while saved (1,1) red AND Bob's (8,8) blue MUST BOTH remain intact!
      const discarded = await aliceRpc.request(
        { action: "discard", expectedRevision: 3, expectedSaved: 1 },
        3
      );
      assert.equal(discarded.saved, 1);
      assert.equal(discarded.revision, 4);

      // 4. Verify complete replayable history from revision 0 (checkpoint + every revision 1..4)
      const hist = await aliceRpc.request({ action: "history", cursor: 0, end: discarded.revision }, discarded.revision);
      assert.ok(hist.checkpoint, "History from cursor 0 must include initial .aseprite checkpoint");
      assert.equal(hist.changes.length, discarded.revision);
      assert.deepEqual(
        hist.changes.map((c) => c.revision),
        [1, 2, 3, 4]
      );

      // 5. Probe pixels directly via native inspect -> saved (1,1) red and Bob's (8,8) blue survive; Alice's unsaved (2,2) reverted
      const probe = await bobRpc.request(
        {
          action: "inspect",
          query: {
            mode: "probe-points",
            frame: 0,
            points: [
              [1, 1],
              [2, 2],
              [8, 8],
            ],
          },
        },
        discarded.revision
      );
      assert.deepEqual(probe.data.points[0].compositeRgba, [255, 0, 0, 255]);
      assert.deepEqual(probe.data.points[1].compositeRgba, [0, 0, 0, 0]);
      assert.deepEqual(probe.data.points[2].compositeRgba, [0, 80, 255, 255]);
    } finally {
      aliceRpc.close();
      bobRpc.close();
    }
  } finally {
    await alice?.close?.();
    await bob?.close?.();
    await handle.close();
    await srv.close();
    if (prevStateDir === undefined) delete process.env.BESPRITED_STATE_DIR;
    else process.env.BESPRITED_STATE_DIR = prevStateDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
