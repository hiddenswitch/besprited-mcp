const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const { MessageChannel } = require("node:worker_threads");

const pkg = require("../dist/index.js");

test("capture encoding preserves bytes with and without native base64", async () => {
  const { arrayBufferToPngBase64 } = require("../dist/browser.js");
  let calls = 0;
  class NativeBytes extends Uint8Array {
    toBase64() {
      calls++;
      return Buffer.from(this).toString("base64");
    }
  }
  for (const type of [NativeBytes, class extends Uint8Array { toBase64 = undefined; }]) {
    const encode = require("node:vm").runInNewContext("(" + arrayBufferToPngBase64 + ")", {
      Uint8Array: type, Buffer,
    });
    for (const size of [0, 1, 2, 3, 84043, 262144, 262145]) {
      const input = crypto.randomBytes(size);
      const data = Uint8Array.from(input).buffer;
      assert.equal(await encode(data), input.toString("base64"));
    }
  }
  assert.equal(calls, 6);
});

test("standalone host carries validated V4 colors and supports older editors", () => {
  const { hostPayload } = require("../dist/paint-transport.js");
  const action = pkg.parseEditorAction({
    action: "paint", paletteIndex: 42, batches: [
      { layerPath: "Grüppe/灯", pixels: [[0, 2], { x: 1, y: 2, rgba: [255,255,255,255] }] },
      { layer: 3, pixels: [{ x: 2, y: 2, paletteIndex: 0 }, { x: 3, y: 2, rgba: [1,2,3,0] }] },
    ],
  });
  assert.deepEqual(JSON.parse(hostPayload(action, false)), action);
  assert.equal(hostPayload(action, true).paintV4,
    "V4 -1 2\n-1 2\nGrüppe/灯\n0 2 42 1\n1 2 4294967295 0\n3 2\n\n2 2 0 1\n3 2 197121 0");
  const full = { pixels: Array(16384).fill(action.batches[0].pixels[0]) };
  assert.throws(() => hostPayload({ action: "paint", batches: [full, full, full] }, true), /32768/);
});

test("large V4 host paints survive compression and browser decoding", async () => {
  const { hostPayload, runHostOperation } = require("../dist/paint-transport.js");
  const run = require("node:vm").runInNewContext('(' + runHostOperation.toString() + ')', {
    window: { __runBespritedOperation: action => action },
    Blob, Response, DecompressionStream, atob, Uint8Array: class extends Uint8Array {
      static fromBase64 = undefined;
    },
  });
  const action = pkg.parseEditorAction({
    action: "paint", layerPath: "Grüppe/灯", paletteIndex: 42,
    pixels: Array.from({ length: 9295 }, (_, i) => [i % 128, i >> 7]),
  });
  const raw = hostPayload(action, true);
  const packed = hostPayload(action, true, true);
  assert.ok(packed.gzipV4.length < raw.paintV4.length);
  assert.equal((await run(packed)).paintV4, raw.paintV4);
  assert.equal(await run(raw), raw);
  assert.equal((await run(hostPayload(action, false, true))).pixels.length, 9295);
  await assert.rejects(run({ gzipV4: "YQ==" }));
});


test("editorActions validates capture, paint, undo, redo, save and shorthand pixels", () => {
  assert.deepEqual(pkg.parseEditorAction({ action: "capture" }), { action: "capture" });
  assert.deepEqual(pkg.parseEditorAction({ action: "save" }), { action: "save" });
  assert.deepEqual(pkg.parseEditorAction({ action: "undo" }), { action: "undo", steps: 1 });
  assert.deepEqual(pkg.parseEditorAction({ action: "undo", steps: 3 }), { action: "undo", steps: 3 });
  assert.deepEqual(pkg.parseEditorAction({ action: "redo", steps: 2 }), { action: "redo", steps: 2 });

  const canonical = pkg.parseEditorAction({
    action: "paint",
    frame: 0,
    layer: 1,
    layerPath: "Interior outlines/In - Board",
    pixels: [{ x: 8, y: 6, rgba: [255, 230, 153, 255] }],
  });
  assert.equal(canonical.action, "paint");
  assert.equal(canonical.layerPath, "Interior outlines/In - Board");
  assert.equal(canonical.pixels.length, 1);

  assert.deepEqual(pkg.parseEditorAction({ action: "list-layers" }), { action: "list-layers" });
  assert.deepEqual(
    pkg.parseEditorAction({
      action: "set-layer-visibility",
      layerPath: "Exterior outlines",
      visible: false,
      collapsed: true,
    }),
    {
      action: "set-layer-visibility",
      layerPath: "Exterior outlines",
      visible: false,
      collapsed: true,
    }
  );
  assert.throws(() =>
    pkg.parseEditorAction({
      action: "paint",
      layerPath: "bad\npath",
      pixels: [{ x: 0, y: 0, rgba: [1, 2, 3, 255] }],
    })
  );

  const shorthand = pkg.normalizePaintPixels(
    [
      [10, 12],
      [11, 12],
    ],
    [53, 47, 68, 255]
  );
  assert.deepEqual(shorthand, [
    { x: 10, y: 12, rgba: [53, 47, 68, 255] },
    { x: 11, y: 12, rgba: [53, 47, 68, 255] },
  ]);

  assert.throws(() => pkg.parseEditorAction({ action: "paint", pixels: [] }));
  assert.throws(() => pkg.parseEditorAction({ action: "undo", steps: 0 }));
  assert.throws(() => pkg.parseEditorAction({ action: "undo", steps: 99 }));
  assert.throws(() =>
    pkg.parseEditorAction({
      action: "paint",
      pixels: [{ x: 0, y: 0, rgba: [256, 0, 0, 255] }],
    })
  );
});

test("ensureBespritedBundle copies and verifies checksums from an existing bundle directory", async () => {
  const sourceDir = path.resolve(__dirname, "../../.build-cache/build/web/bin");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-install-test-"));
  try {
    assert.equal(await pkg.isBespritedInstalled(tempDir), false);
    const first = await pkg.ensureBespritedBundle({
      directory: tempDir,
      sourceDirectory: sourceDir,
    });
    assert.equal(first.installed, true);
    assert.equal(await pkg.isBespritedInstalled(tempDir), true);

    const second = await pkg.ensureBespritedBundle({
      directory: tempDir,
      sourceDirectory: sourceDir,
    });
    assert.equal(second.installed, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("EditorSessionBroker enforces owner isolation, single in-flight operation, and atomic reply idempotency", async () => {
  const store = new pkg.InMemoryEditorSessionStore();
  const broker = pkg.createEditorSessionBroker(store, { pollIntervalMs: 10, commandSeconds: 5 });
  const owner = crypto.randomUUID();
  const stranger = crypto.randomUUID();
  const project = crypto.randomUUID();
  const asset = "a".repeat(64);

  const session = await broker.openEditor(owner, { project, asset, card: "card_test" });
  assert.equal(await broker.pollEditor(stranger, project, session), undefined);
  assert.equal(await broker.pollEditor(owner, crypto.randomUUID(), session), undefined);

  const pending = broker.runEditorOperation(owner, project, "active", asset, { action: "capture" });
  let command = null;
  for (let i = 0; i < 20 && !command; i++) {
    await new Promise((r) => setTimeout(r, 10));
    command = await broker.pollEditor(owner, project, session);
  }
  assert.equal(command?.action, "capture");

  await assert.rejects(
    () => broker.runEditorOperation(owner, project, "active", asset, { action: "capture" }),
    /already in progress/
  );
  assert.equal(await broker.answerEditor(stranger, project, session, command.id, { png: "a" }), false);
  assert.equal(await broker.answerEditor(owner, project, session, crypto.randomUUID(), { png: "a" }), false);
  assert.equal(await broker.answerEditor(owner, project, session, command.id, { png: "b", revision: 2 }), true);
  assert.equal(await broker.answerEditor(owner, project, session, command.id, { png: "other" }), false);

  const result = await pending;
  assert.equal(result.png, "b");
  assert.equal(result.revision, 2);
  assert.equal(result.editor.session, session);

  await broker.closeEditor(owner, project, session);
  await assert.rejects(
    () => broker.runEditorOperation(owner, project, "active", asset, { action: "capture" }),
    /Open the artwork/
  );
});

test("connectBespritedIframe handles handshake, save/save-copy, paint, capture, and v1.26.12-spellsource.3 undo fallback", async () => {
  const prevMessageChannel = globalThis.MessageChannel;
  globalThis.MessageChannel = MessageChannel;
  try {
    let embeddedPort = null;
    const keyEvents = [];
    let pumpCalls = 0;
    const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;

    const contentWindow = {
      Module: {
        _pumpBrowserInput() {
          pumpCalls++;
        },
      },
      document: {
        getElementById() {
          return { focus() {} };
        },
      },
      dispatchEvent(ev) {
        keyEvents.push({ type: ev.type, key: ev.key, ctrlKey: ev.ctrlKey });
        if (ev.type === "keydown" && ev.ctrlKey && ev.key.toLowerCase() === "s" && embeddedPort) {
          setTimeout(() => {
            embeddedPort.postMessage({ type: "save", id: 77, bytes: new Uint8Array([1, 2, 3, 4]).buffer });
          }, 5);
        }
        return true;
      },
      postMessage(msg, _origin, transfer) {
        assert.equal(msg.type, "besprited:connect");
        embeddedPort = transfer[0];
        embeddedPort.onmessage = ({ data }) => {
          if (data.type === "open") {
            assert.equal(data.bytes.byteLength, 16);
          } else if (data.type === "editor-operation") {
            if (data.action === "capture" || data.action === "paint") {
              if (data.action === "paint") {
                embeddedPort.postMessage({ type: "save", id: 1, bytes: new Uint8Array([9, 9]).buffer });
              }
              setTimeout(() => {
                embeddedPort.postMessage({ type: "operation-frame", id: data.id, bytes: fakePng.slice(0) });
              }, 10);
            } else {
              // Simulate released v1.26.12-spellsource.3 rejecting undo/redo/save over MessagePort
              embeddedPort.postMessage({
                type: "operation-failed",
                id: data.id,
                message: "Unknown editor operation",
              });
            }
          }
        };
        setTimeout(() => embeddedPort.postMessage({ type: "ready" }), 5);
      },
    };

    let saves = 0;
    const conn = pkg.connectBespritedIframe(
      { contentWindow },
      {
        initial: new ArrayBuffer(16),
        origin: "http://127.0.0.1:17235",
        onSave: async () => {
          saves++;
          return { revision: saves };
        },
      }
    );

    await conn.waitUntilReady();
    const painted = await conn.executeOperation({
      action: "paint",
      frame: 0,
      layer: 0,
      pixels: [{ x: 1, y: 1, rgba: [255, 0, 0, 255] }],
    });
    assert.equal(painted.revision, 1);

    const undone = await conn.executeOperation({ action: "undo", steps: 1 });
    assert.equal(undone.revision, 2);
    assert.ok(keyEvents.some((e) => e.type === "keydown" && e.ctrlKey && e.key.toLowerCase() === "z"));
    assert.ok(keyEvents.some((e) => e.type === "keydown" && e.ctrlKey && e.key.toLowerCase() === "s"));
    assert.ok(pumpCalls > 0);
    conn.close();
  } finally {
    globalThis.MessageChannel = prevMessageChannel;
  }
});

test("BespritedMcpServer speaks stdio JSON-RPC 2.0, exposes tools and pixel-art/dimetric resources", async () => {
  const calls = [];
  const fakePngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
  const server = new pkg.BespritedMcpServer({
    backend: {
      async executeOperation(action) {
        calls.push(action);
        if (action.action === "list-layers") {
          return {
            png: "",
            data: {
              layerCount: 2,
              layers: [
                { index: 0, name: "In - Board", path: "Interior outlines/In - Board", kind: "image" },
                { index: 1, name: "Interior outlines", path: "Interior outlines", kind: "group" },
              ],
            },
          };
        }
        return { png: fakePngBase64, revision: calls.length, saveKind: "save", outputPath: "/tmp/out.aseprite" };
      },
      async getStatus() {
        return { filePath: "/tmp/in.aseprite", outputPath: "/tmp/out.aseprite", revision: calls.length };
      },
    },
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new pkg.BespritedMcpStdioTransport({ server, input, output });
  transport.start();

  let buffer = "";
  const pending = new Map();
  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line);
        const resolve = pending.get(msg.id);
        if (resolve) {
          pending.delete(msg.id);
          resolve(msg);
        }
      }
      idx = buffer.indexOf("\n");
    }
  });

  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");

  const tools = await rpc("tools/list", {});
  const names = tools.result.tools.map((t) => t.name);
  for (const expected of [
    "besprited_capture",
    "besprited_capture_region",
    "besprited_review_notes",
    "besprited_probe_pixels",
    "besprited_audit_outlines",
    "besprited_inspect_fills",
    "besprited_validate_groups",
    "besprited_snapshot",
    "besprited_compare",
    "besprited_preview_patch",
    "besprited_list_layers",
    "besprited_paint",
    "besprited_set_layer_visibility",
    "besprited_undo",
    "besprited_redo",
    "besprited_save",
    "besprited_status",
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }

  const listLayersRes = await rpc("tools/call", { name: "besprited_list_layers", arguments: {} });
  assert.equal(listLayersRes.result.isError, false);
  assert.equal(listLayersRes.result.structuredContent.layerCount, 2);
  assert.deepEqual(calls.shift(), { action: "list-layers" });

  const visRes = await rpc("tools/call", {
    name: "besprited_set_layer_visibility",
    arguments: { layerPath: "Interior outlines", visible: false, collapsed: true },
  });
  assert.equal(visRes.result.isError, false);
  assert.deepEqual(calls.shift(), {
    action: "set-layer-visibility",
    layerPath: "Interior outlines",
    visible: false,
    collapsed: true,
  });

  // Test shorthand tuple paint (Dinky Diner compatibility)
  const paintRes = await rpc("tools/call", {
    name: "besprited_paint",
    arguments: { layer: 0, pixels: [[4, 4], [5, 4]], rgba: [33, 33, 92, 255] },
  });
  assert.equal(paintRes.result.isError, false);
  assert.equal(paintRes.result.content.find((c) => c.type === "image").data, fakePngBase64);
  assert.equal(calls[0].action, "paint");
  assert.equal(calls[0].pixels.length, 2);

  const undoRes = await rpc("tools/call", { name: "besprited_undo", arguments: { steps: 1 } });
  assert.equal(undoRes.result.isError, false);
  assert.deepEqual(calls[1], { action: "undo", steps: 1 });

  const redoRes = await rpc("tools/call", { name: "besprited_redo", arguments: { steps: 1 } });
  assert.equal(redoRes.result.isError, false);
  assert.deepEqual(calls[2], { action: "redo", steps: 1 });

  const saveRes = await rpc("tools/call", { name: "besprited_save", arguments: {} });
  assert.equal(saveRes.result.isError, false);
  assert.deepEqual(calls[3], { action: "save" });

  const resources = await rpc("resources/list", {});
  const uris = resources.result.resources.map((r) => r.uri);
  assert.ok(uris.includes("besprited://guides/drawing"));
  assert.ok(uris.includes("besprited://guides/dimetric"));

  for (const uri of ["besprited://guides/drawing", "besprited://guides/dimetric"]) {
    const readRes = await rpc("resources/read", { uri });
    const markdown = readRes.result.contents[0].text;
    assert.match(markdown, /besprited_paint/);
  }

  await transport.close();
});

test("inspection helpers perform 8x nearest-neighbor scaling, zoom bounding/tiling, notes clustering, palette grid, outline and fill analysis", () => {
  // Multi-layer batches & expectedRevision parsing
  const batched = pkg.parseEditorAction({
    action: "paint",
    frame: 0,
    expectedRevision: 3,
    batches: [
      { layerPath: "Interior outlines/In - Pasta", pixels: [{ x: 1, y: 2, rgba: [10, 20, 30, 255] }] },
      { layerPath: "Fill - Pasta", pixels: [{ x: 1, y: 3, rgba: [200, 180, 90, 255] }] },
    ],
  });
  assert.equal(batched.action, "paint");
  assert.equal(batched.expectedRevision, 3);
  assert.equal(batched.batches.length, 2);

  // 8x nearest-neighbor scaling & PNG roundtrip
  const src2x2 = new Uint8Array([
    255, 0, 0, 255,   0, 255, 0, 255,
    0, 0, 255, 255,   255, 255, 0, 128,
  ]);
  const zoom8x = pkg.resolveBoundedIntegerZoom(2, 2, pkg.DEFAULT_REVIEW_ZOOM);
  assert.equal(zoom8x.requestedZoom, 8);
  assert.equal(zoom8x.actualZoom, 8);
  assert.equal(zoom8x.zoomReduced, false);
  assert.equal(zoom8x.outputWidth, 16);
  assert.equal(zoom8x.outputHeight, 16);
  const scaled8x = pkg.scaleNearestNeighbor(src2x2, 2, 2, zoom8x.actualZoom);
  assert.equal(scaled8x.width, 16);
  assert.equal(scaled8x.height, 16);
  // Every pixel in top-left 8x8 block must equal [255,0,0,255]
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const idx = (y * 16 + x) * 4;
      assert.deepEqual(Array.from(scaled8x.rgba.slice(idx, idx + 4)), [255, 0, 0, 255]);
    }
  }
  const pngBuf = pkg.encodeRgbaToPngBuffer(scaled8x.rgba, 16, 16);
  assert.deepEqual(Array.from(pngBuf.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);

  // Oversized zoom bounding (1280x720 at default 8x -> clamped to 1x when tile=false, or tiled when tile=true)
  const clamped = pkg.resolveBoundedIntegerZoom(1280, 720);
  assert.equal(clamped.requestedZoom, 8);
  assert.equal(clamped.actualZoom, 1);
  assert.equal(clamped.zoomReduced, true);

  const tiled = pkg.computeTiledRectsForZoom({ x: 0, y: 0, width: 300, height: 200 }, 8, 1024);
  assert.equal(tiled.actualZoom, 8);
  assert.equal(tiled.zoomReduced, false);
  assert.ok(tiled.tiles.length >= 4);

  // Notes clustering separates distant annotations instead of one huge union box
  const noteImg = new Uint8Array(100 * 100 * 4);
  const setPx = (buf, w, x, y, r, g, b, a = 255) => {
    const o = (y * w + x) * 4;
    buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = a;
  };
  setPx(noteImg, 100, 5, 5, 255, 0, 255);
  setPx(noteImg, 100, 8, 7, 255, 0, 255);
  setPx(noteImg, 100, 90, 88, 255, 0, 255);
  const clustered = pkg.clusterAnnotationPixels(noteImg, 100, 100, 24);
  assert.equal(clustered.totalOpaquePixels, 3);
  assert.equal(clustered.clusters.length, 2);

  // Palette grid formatter
  const gridRes = pkg.formatPaletteGrid(
    src2x2,
    { x: 10, y: 20, width: 2, height: 2 },
    [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
    ]
  );
  assert.equal(gridRes.offPaletteCount, 1);
  assert.match(gridRes.gridText, /20 #1/);

  // Outline & fill analysis
  const outlineImg = new Uint8Array(10 * 10 * 4);
  // 2x2 block at (1,1) and isolated pixel at (8,8)
  for (const [x, y] of [[1, 1], [2, 1], [1, 2], [2, 2], [8, 8]]) {
    setPx(outlineImg, 10, x, y, 40, 30, 50);
  }
  const outlineAudit = pkg.analyzeOutlinePixels(outlineImg, outlineImg, { x: 100, y: 200, width: 10, height: 10 });
  assert.equal(outlineAudit.counts.blocks2x2, 1);
  assert.equal(outlineAudit.counts.isolatedPixels, 1);

  // Fill with enclosed 1x1 transparent hole at (3,3)
  const fillImg = new Uint8Array(8 * 8 * 4);
  for (let y = 2; y <= 4; y++) {
    for (let x = 2; x <= 4; x++) {
      if (x === 3 && y === 3) continue;
      setPx(fillImg, 8, x, y, 220, 180, 80);
    }
  }
  const fillAudit = pkg.analyzeFillComponents(fillImg, { x: 0, y: 0, width: 8, height: 8 });
  assert.equal(fillAudit.opaqueComponentCount, 1);
  assert.equal(fillAudit.enclosedHoleCount, 1);
  assert.deepEqual(fillAudit.enclosedHoles[0].samplePoint, { x: 3, y: 3 });
});

test("Verified commits transfer once, retry as text and support old iframes", { timeout: 5000 }, async () => {
  const source = fs.readFileSync(require.resolve("../dist/browser"), "utf8");
  const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  const body = "V2 0 1\n0 4096\n\n" + "1 2 3\n".repeat(4096);
  for (const binaryCommits of [true, false]) {
    const sent = [], errors = [], exports = {};
    const checkpoint = Buffer.alloc(128);
    const chain = digest(checkpoint);
    let socket;
    class Socket {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; queueMicrotask(() => this.onopen()); }
      close() { this.readyState = 3; this.onclose({ code: 1000 }); }
      send() {
        const header = Buffer.from(JSON.stringify({
          type: "joined", generation: "test", snapshotRevision: 0, revision: 0,
          chain, head: chain, snapshotHash: chain, rights: ["read"], changes: [],
        }));
        const data = new Uint8Array(4 + header.length + checkpoint.length);
        new DataView(data.buffer).setUint32(0, header.length);
        data.set(header, 4);
        this.onmessage({ data: data.buffer });
      }
    }
    require("node:vm").runInNewContext(source, {
      exports, URL, ArrayBuffer, TextDecoder, TextEncoder, WebSocket: Socket,
      MessageChannel, crypto: crypto.webcrypto, setTimeout, clearTimeout,
    });
    const iframe = { contentWindow: {
      postMessage(_, origin, [port]) {
        port.onmessage = ({ data }) => {
          if (data.type !== "editor-operation") return;
          if (data.action === "apply-commit") {
            sent.push(data.body);
            if (sent.length === 1)
              return port.postMessage({ type: "operation-failed", id: data.id, message: "Document busy" });
          }
          port.postMessage({ type: "operation-result", id: data.id, data: {} });
        };
        port.postMessage({ type: "ready", documentProtocol: 1, binaryCommits });
      },
    } };
    const session = await exports.connectSharedIframe(
      iframe, { url: "ws://localhost/", document: "a", token: "key" }, e => errors.push(e.message),
    );
    try {
      const commit = { type: "commit", revision: 1, body, chain: digest(chain + "\n" + body) };
      socket.onmessage({ data: JSON.stringify(commit) });
      for (let i = 0; i < 100 && session.editor.getRevision() !== 1; ++i)
        await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(session.editor.getRevision(), 1);
      assert.deepEqual(errors, []);
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[0], binaryCommits ? new TextEncoder().encode(body) : body);
      assert.equal(sent[1], body);
      socket.onmessage({ data: JSON.stringify({ ...commit, revision: 2 }) });
      for (let i = 0; i < 100 && !errors.length; ++i)
        await new Promise(resolve => setTimeout(resolve, 5));
      assert.deepEqual(errors, ["Document digest mismatch"]);
      assert.equal(sent.length, 2);
    } finally {
      session.close();
    }
  }
});

test("Document worker transfers checkpoints and disconnects a stalled consumer", () => {
  const messages = [];
  const self = { postMessage(data, transfer) { messages.push({ data, transfer }); } };
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor(url, protocol) {
      assert.equal(url, "ws://localhost/");
      assert.equal(protocol, "besprited.v1");
      socket = this;
    }
    close() { this.readyState = 3; this.onclose({ code: 1005 }); }
  }
  const source = fs.readFileSync(require.resolve("../dist/document-transport"), "utf8");
  require("node:vm").runInNewContext(source + "\ndocumentSocketLoop()", {
    exports: {}, self, WebSocket: Socket, ArrayBuffer,
  });
  self.onmessage({ data: { url: "ws://localhost/" } });
  socket.onopen();
  const bytes = new ArrayBuffer(1024);
  socket.onmessage({ data: bytes });
  assert.equal(messages[1].transfer[0], bytes);
  for (let i = 1; i < 128; i++) socket.onmessage({ data: String(i) });
  self.onmessage({ data: null });
  socket.onmessage({ data: "accepted" });
  assert.equal(messages.at(-1).data.data, "accepted");
  socket.onmessage({ data: "overflow" });
  socket.onmessage({ data: "late" });
  assert.equal(messages.length, 131);
  assert.equal(messages.at(-1).data.type, "close");
});

test("Established documents survive long outages, expire stale requests and stop on denial", async (t) => {
  const progress = [];
  const vm = require("node:vm");
  const sockets = [], timers = new Map(), states = [], failures = [];
  const document = new EventTarget();
  const network = new EventTarget();
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { sockets.push(this); }
    send(wire) { this.sent.push(JSON.parse(wire)); }
    close(code = 1005) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose({ code });
    }
    join(saved = 0) {
      this.onopen();
      const data = Buffer.from(JSON.stringify({
        type: "joined", generation: "test", snapshotRevision: 2, revision: 2, saved, watchExports: true,
        chain: "verified", head: "verified", changes: [],
      }));
      const bytes = new Uint8Array(4 + data.byteLength);
      new DataView(bytes.buffer).setUint32(0, data.byteLength);
      bytes.set(data, 4);
      this.onmessage({ data: bytes.buffer });
    }
  }
  const exports = {};
  vm.runInNewContext(fs.readFileSync(require.resolve("../dist/browser"), "utf8"), {
    exports, URL, ArrayBuffer, TextDecoder, WebSocket: Socket, document,
    addEventListener: network.addEventListener.bind(network),
    removeEventListener: network.removeEventListener.bind(network),
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const fire = (ms) => {
    const fn = [...timers].find(([, delay]) => delay === ms)?.[0];
    assert.ok(fn, "Missing timer " + ms);
    timers.delete(fn);
    fn();
  };
  const rpc = exports.openDocumentTransport(
    { url: "ws://localhost/", document: "a", token: "key",
      onProgress: ({ revision, saved, pending }) => progress.push([revision, saved, pending]),
      onConnection: (s, terminal) => states.push([s, terminal]) },
    () => {}, e => failures.push(e.message), true
  );
  t.after(() => rpc.close());
  sockets[0].join();
  await rpc.ready;
  assert.equal(sockets[0].sent[0].watchExports, true);
  assert.deepEqual(progress, [[2, 0, 2]]);
  const expired = rpc.request({ action: "save" }, 2, "stale");
  sockets[0].close(1006);
  await flush();
  for (const delay of [250, 500, 1000, 2000, 4000, 8000, 8000]) {
    fire(delay);
    sockets.at(-1).close(1006);
    await flush();
  }
  fire(30000);
  await assert.rejects(expired, /timed out/);
  const saved = rpc.request({ action: "save" }, 2, "fresh");
  document.hidden = true;
  network.dispatchEvent(new Event("online"));
  assert.equal(sockets.length, 8);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  network.dispatchEvent(new Event("online"));
  assert.equal(sockets.length, 9);
  const ws = sockets.at(-1);
  ws.join(1);
  await flush();
  assert.deepEqual(progress.at(-1), [2, 1, 1]);
  assert.deepEqual(ws.sent[0].resume, { generation: "test", revision: 2, chain: "verified" });
  assert.deepEqual(ws.sent.slice(1).map(op => op.id), ["fresh"]);
  ws.onmessage({ data: JSON.stringify({ type: "exported", saved: 2 }) });
  ws.onmessage({ data: JSON.stringify({ type: "reply", id: "fresh", saved: 2 }) });
  assert.equal((await saved).saved, 2);
  assert.deepEqual(progress.at(-1), [2, 2, 0]);
  assert.equal(timers.size, 0);
  assert.equal(failures.length, 0);
  ws.close(1008);
  await flush();
  assert.deepEqual(states.at(-1), ["offline", true]);
  assert.equal(failures.length, 1);
  assert.equal(timers.size, 0);
  network.dispatchEvent(new Event("online"));
  assert.equal(sockets.length, 9);

  await t.test("Export gaps discard queued replies and stop after a replay without progress", async () => {
    const errors = [];
    const peer = exports.openDocumentTransport(
      { url: "ws://localhost/", document: "a", token: "key", onProgress: () => {} },
      () => {}, e => errors.push(e.message), true,
    );
    const first = sockets.at(-1);
    first.join(1);
    await peer.ready;
    const save = peer.request({ action: "save" }, 2, "barrier");
    const rejected = assert.rejects(save, /revision gap/);
    first.onmessage({ data: JSON.stringify({ type: "exported", saved: 3 }) });
    first.onmessage({ data: JSON.stringify({ type: "reply", id: "barrier", saved: 2 }) });
    await flush();
    fire(250);
    const next = sockets.at(-1);
    next.join(1);
    await flush();
    assert.deepEqual(next.sent[0].resume, { generation: "test", revision: 2, chain: "verified" });
    assert.deepEqual(next.sent[1], first.sent[1]);
    next.onmessage({ data: JSON.stringify({ type: "exported", saved: 3 }) });
    await rejected;
    await flush();
    assert.deepEqual(errors, ["Document replay did not resolve a revision gap"]);
    assert.equal(timers.size, 0);
  });
});

test("paint inherits a single color choice through tool, batch and pixel defaults", () => {
  const parse = (fields) => pkg.parseEditorAction({ action: "paint", ...fields });
  const rgba = [10, 20, 30, 85];
  const { batches } = parse({
    paletteIndex: 0,
    batches: [
      { layer: 1, pixels: [[0, 1], { x: 1, y: 1, rgba }] },
      { layer: 2, rgba, pixels: [[0, 2], { x: 2, y: 2, paletteIndex: 42 }] },
    ],
  });
  assert.deepEqual(batches[0].pixels, [{ x: 0, y: 1, paletteIndex: 0 }, { x: 1, y: 1, rgba }]);
  assert.deepEqual(batches[1].pixels, [{ x: 0, y: 2, rgba }, { x: 2, y: 2, paletteIndex: 42 }]);
  for (const color of [{ rgba, paletteIndex: 9 }, ...[-1, 256, 1.5, null, "7"].map(paletteIndex => ({ paletteIndex }))]) {
    assert.throws(() => parse({ ...color, pixels: [[1, 1]] }));
    assert.throws(() => parse({ batches: [{ ...color, pixels: [[1, 1]] }] }));
    assert.throws(() => parse({ pixels: [{ x: 1, y: 1, ...color }] }));
  }
});

test("network paint distinguishes packed RGBA from explicit indices and guards unique leaf lookup", async () => {
  const layers = [{ index: 2, name: "Card", path: "Invite/Card" }];
  const calls = [];
  const apply = pkg.networkOperations({ document: "menu" }, { layers }, async intent => {
    calls.push(intent);
    return { data: { layers }, revision: 5, saved: 5, png: "" };
  });
  const action = pkg.parseEditorAction({
    action: "paint", layerPath: "Card", paletteIndex: 42,
    pixels: [[0, 0], { x: 1, y: 0, rgba: [42, 0, 0, 0] }],
  });
  await apply(action);
  assert.deepEqual(calls.map(c => c.action), ["layers", "paint", "save", "render"]);
  assert.equal(calls[1].expectedRevision, 5);
  assert.deepEqual(calls[1].pixels, [[2, 0, 0, { paletteIndex: 42 }], [2, 1, 0, 42]]);
  layers.push({ index: 3, name: "Card", path: "Other/Card" });
  await assert.rejects(apply(action), /ambiguous/);
});

test("ink audit separates adjacent colors, reports gaps, leaks, holes and orphan ends in sprite coordinates", () => {
  const { auditInk } = require("../dist/ink-audit");
  const rect = { x: 730, y: 270, width: 15, height: 15 };
  const raw = Buffer.alloc(15 * 15 * 4);
  const black = [0,0,0,255], white = [255,255,255,255];
  const put = (x,y,c=black) => raw.set(c, 4*(x + y*15));
  for (const x of [4,5]) for (const y of [6,7]) put(x,y);
  put(3,6,white); put(3,7,white);
  put(1,1); put(2,2); put(4,4);
  for (let i=8; i<=12; i++) {
    put(8,i); put(12,i); put(i,8); put(i,12);
  }
  const before = Buffer.from(raw);
  const opts = {
    inks:[black,white],
    interiors:[{rgba:black,at:[740,280]}],
    diagonals:[{rgba:black,from:[731,271],to:[734,274]}],
  };
  const {report,overlay} = auditInk(raw,rect,opts);
  assert.deepEqual(raw,before);
  assert.notDeepEqual(Array.from(overlay), Array.from(raw));
  assert.deepEqual(report[0].samples.blocks2x2,[[734,276]]);
  assert.equal(report[1].counts.blocks2x2,0);
  assert.equal(report[1].counts.ends,2);
  assert.equal(report[0].counts.holes,1);
  assert.equal(report[0].counts.leaks,0);
  assert.deepEqual(report[0].samples.irregular,[[733,273]]);
  assert.deepEqual(report[0].diagonals[0].strides,[{at:[733,273],expected:1,actual:0}]);
  put(10,8,[0,0,0,0]);
  const open = auditInk(raw,rect,opts).report[0];
  assert.equal(open.counts.holes,0);
  assert.deepEqual(open.samples.leaks,[[740,280]]);
  assert.equal(open.interiors[0].reachesEdge,true);
  assert.equal(open.interiors[0].steps,7);
  assert.deepEqual(Array.from(auditInk(raw,rect,opts).overlay.slice(4*(8*15+10),4*(8*15+11))),[255,0,100,255]);
});

test("checkpoint comparison tolerates only compression changes, including invisible indexed cels", () => {
  const {sameCheckpoint} = require("../dist/checkpoint-content");
  const {deflateSync} = require("node:zlib");
  function fixture(value,level) {
    const z=deflateSync(Buffer.alloc(512,value),{level});
    const b=Buffer.alloc(144+26+z.length);
    b.writeUInt32LE(b.length);
    b.writeUInt16LE(1,6);
    b.writeUInt32LE(b.length-128,128);
    b.writeUInt32LE(b.length-144,144);
    b.writeUInt16LE(0x2005,148);
    b.writeUInt16LE(2,157);
    z.copy(b,170);
    return b;
  }
  const a=fixture(9,1), b=fixture(9,9);
  assert.notDeepEqual(a,b);
  assert.ok(sameCheckpoint(a,b));
  assert.ok(!sameCheckpoint(a,fixture(3,9)));
  b[152]=1;
  assert.ok(!sameCheckpoint(a,b));
  assert.ok(!sameCheckpoint(a,b.subarray(0,149)));
});

test("checkpoint publication rechecks the mount and serializes replacements", async () => {
  const { CheckpointWriter } = require("../dist/checkpoint-writer");
  const writer = new CheckpointWriter();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-queue-"));
  const dest = path.join(dir, "test.aseprite");
  try {
    fs.writeFileSync(dest, "original");
    let current = true;
    const stale = writer.publish(dest, Buffer.from("old mount"), () => {
      if (current) queueMicrotask(() => { current = false; });
      return current;
    }, () => assert.fail("A retired mount published a checkpoint"));
    assert.equal(await stale, false);
    assert.equal(fs.readFileSync(dest, "utf8"), "original");
    const order = [];
    const save = text => writer.publish(dest, Buffer.from(text), () => true, () => {
      order.push(fs.readFileSync(dest, "utf8"));
    });
    const first = save("first");
    const failed = assert.rejects(writer.publish(dir, Buffer.from("bad"), () => true, assert.fail));
    const second = save("second");
    await writer.drain();
    assert.deepEqual(order, ["first", "second"]);
    assert.deepEqual(await Promise.all([first, failed, second]), [true, undefined, true]);
    assert.deepEqual(fs.readdirSync(dir), ["test.aseprite"]);
  } finally {
    await writer.drain();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a pending checkpoint rename holds the mount barrier without blocking timers", async t => {
  const { CheckpointWriter } = require("../dist/checkpoint-writer");
  const writer = new CheckpointWriter();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-barrier-"));
  const dest = path.join(dir, "test.aseprite");
  const rename = fs.promises.rename;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const events = [];
  t.mock.method(fs.promises, "rename", async (from, to) => {
    events.push("rename");
    await gate;
    return rename(from, to);
  });
  try {
    const first = writer.publish(dest, Buffer.from("first"), () => true, () => events.push("first"));
    const barrier = writer.drain().then(() => events.push("drained"));
    const second = writer.publish(dest, Buffer.from("second"), () => true, () => events.push("second"));
    for (let i = 0; !events.length && i < 200; i++) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(events, ["rename"]);
    assert.equal(fs.existsSync(dest), false);
    release();
    await Promise.all([first, second, barrier]);
    assert.deepEqual(events, ["rename", "first", "rename", "second", "drained"]);
    assert.equal(fs.readFileSync(dest, "utf8"), "second");
  } finally {
    release();
    await writer.drain();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("comparison sheets reject a document switch at the same revision", async () => {
  let reads = 0;
  const server = new pkg.BespritedMcpServer({
    backend: {
      async executeOperation(action) {
        if (reads) {
          assert.equal(action.expectedRevision, 7);
          assert.equal(action.query.frame, 3);
        }
        return {
          png: "", revision: 7, mountId: ++reads === 1 ? "board" : "components",
          data: { frame: 3, rect: { x: 0, y: 0, width: 1, height: 1 } },
          rawBase64: Buffer.alloc(4).toString("base64"),
        };
      },
    },
  });
  const { result } = await server.handlePayload({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "besprited_capture_region", arguments: { variants: [{}, {}] } },
  });
  assert.equal(reads, 2);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Document changed/);
  assert.equal(result.content.some(c => c.type === "image"), false);
});

test("copy pins source bytes and sends one guarded destination paint", async () => {
  const options = {
    sourceRevision: 8, sourceFrame: 2, x: 7, y: 9, width: 2, height: 1,
    expectedRevision: 11, frame: 0, layer: 4, destX: 22, destY: 12,
  };
  let writes = 0;
  const source = async intent => {
    assert.equal(intent.expectedRevision, 8);
    assert.deepEqual(intent.query, { mode: "composite", frame: 2, x: 7, y: 9, width: 2, height: 1 });
    return {
      revision: 8, data: { frame: 2, rect: intent.query },
      rawBase64: Buffer.from([255, 128, 4, 191, 0, 0, 0, 0]).toString("base64"),
    };
  };
  const destination = async intent => {
    writes++;
    assert.deepEqual(intent, {
      action: "paint", native: false, expectedRevision: 11, frame: 0,
      pixels: [[4, 22, 12, 0xbf0480ff], [4, 23, 12, 0]],
    });
    return { revision: 12 };
  };
  for (const change of [{ revision: 9 }, { rawBase64: "AA==" }, { data: { frame: 1 } }])
    await assert.rejects(pkg.copySharedRegion(async i => ({ ...await source(i), ...change }), destination, options));
  await assert.rejects(pkg.copySharedRegion(source, destination, { ...options, width: 256, height: 129 }));
  assert.equal(writes, 0);
  assert.deepEqual(await pkg.copySharedRegion(source, destination, options),
    { sourceRevision: 8, revision: 12, pixels: 2 });
  assert.equal(writes, 1);
});

test("besprited_connect_widget exposes embedded browser widget grants on supporting backends", async () => {
  const calls = [];
  const server = new pkg.BespritedMcpServer({
    backend: {
      async executeOperation() {
        return { png: "" };
      },
      async connectWidget(options) {
        calls.push(options);
        return {
          backend: "http://127.0.0.1:41923",
          wsPath: "/documents",
          document: "a".repeat(64),
          token: "t".repeat(43),
          name: "sprite.aseprite",
          filePath: "/workspace/artifacts/sprite.aseprite",
          readOnly: Boolean(options?.readOnly),
        };
      },
    },
  });

  const list = await server.handlePayload({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.ok(list.result.tools.some((t) => t.name === "besprited_connect_widget"));

  const writable = await server.handlePayload({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "besprited_connect_widget", arguments: {} },
  });
  assert.equal(writable.result.isError, false);
  assert.equal(writable.result.structuredContent.document, "a".repeat(64));
  assert.equal(writable.result.structuredContent.readOnly, false);

  const ro = await server.handlePayload({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "besprited_connect_widget", arguments: { readOnly: true } },
  });
  assert.equal(ro.result.isError, false);
  assert.equal(ro.result.structuredContent.readOnly, true);
  assert.equal(calls.length, 2);
});

test("ensureBespritedRuntimeWebBundle extracts and verifies runtime tar.gz web assets", async () => {
  const zlib = require("node:zlib");
  const crypto = require("node:crypto");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-runtime-web-"));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-runtime-cache-"));
  try {
    const makeTarBlock = (entryName, content) => {
      const header = Buffer.alloc(512, 0);
      Buffer.from(entryName, "utf8").copy(header, 0);
      Buffer.from("0000644\0", "ascii").copy(header, 100);
      Buffer.from("0001750\0", "ascii").copy(header, 108);
      Buffer.from("0001750\0", "ascii").copy(header, 116);
      Buffer.from(content.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(header, 124);
      Buffer.from("00000000000\0", "ascii").copy(header, 136);
      Buffer.from("        ", "ascii").copy(header, 148);
      header[156] = "0".charCodeAt(0);
      Buffer.from("ustar\0", "ascii").copy(header, 257);
      Buffer.from("00", "ascii").copy(header, 263);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += header[i];
      Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);
      const pad = (512 - (content.length % 512)) % 512;
      return Buffer.concat([header, content, Buffer.alloc(pad, 0)]);
    };

    const rev = "0efcc45f18d377ad9f447ea587cd156f564fbac0";
    const tar = Buffer.concat([
      makeTarBlock("runtime/REVISION", Buffer.from(rev + "\n")),
      makeTarBlock("runtime/LICENSE.txt", Buffer.from("MIT\n")),
      makeTarBlock("runtime/web/besprited.html", Buffer.from("<!doctype html>")),
      makeTarBlock("runtime/web/besprited.js", Buffer.from("console.log('ok');")),
      makeTarBlock("runtime/web/besprited.wasm", Buffer.from([0x00, 0x61, 0x73, 0x6d])),
      makeTarBlock("runtime/web/besprited.data", Buffer.from("DATA")),
      Buffer.alloc(1024, 0),
    ]);
    const gz = zlib.gzipSync(tar);
    const sha = crypto.createHash("sha256").update(gz).digest("hex");
    const tarPath = path.join(cacheDir, "runtime.tar.gz");
    fs.writeFileSync(tarPath, gz);

    const installed = await pkg.ensureBespritedRuntimeWebBundle({
      directory: tmpDir,
      revision: rev,
      checksum: sha,
      tarballPath: tarPath,
      cacheDirectory: path.join(cacheDir, "extracted"),
    });
    assert.equal(installed.installed, true);
    assert.equal(installed.revision, rev);
    assert.equal(await pkg.isBespritedInstalled(tmpDir, sha), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("auditInk and analyzeOutlinePixels detect L-corners without double-counting 2x2 blocks", () => {
  const { auditInk } = require("../ink-audit.js");
  const w = 8, h = 8;
  const rgba = new Uint8Array(w * h * 4);
  const ink = [53, 47, 68, 255];
  const put = (x, y) => rgba.set(ink, (y * w + x) * 4);

  // Clean diagonal step (no L-corners, no 2x2s): (1,1) -> (2,2) -> (3,3)
  put(1, 1); put(2, 2); put(3, 3);
  const clean = auditInk(rgba, { x: 0, y: 0, width: w, height: h }, { inks: [ink] });
  assert.equal(clean.report[0].counts.blocks2x2, 0);
  assert.equal(clean.report[0].counts.lCorners, 0);
  const cleanOutline = pkg.analyzeOutlinePixels(rgba, rgba, { x: 0, y: 0, width: w, height: h });
  assert.equal(cleanOutline.counts.blocks2x2, 0);
  assert.equal(cleanOutline.counts.lCorners, 0);

  // Add inner elbow at (2,1) creating an L-corner: (1,1)-(2,1)-(2,2)
  put(2, 1);
  const elbow = auditInk(rgba, { x: 0, y: 0, width: w, height: h }, { inks: [ink] });
  assert.equal(elbow.report[0].counts.blocks2x2, 0);
  assert.equal(elbow.report[0].counts.lCorners, 1);
  assert.deepEqual(elbow.report[0].samples.lCorners, [[2, 1]]);
  const elbowOutline = pkg.analyzeOutlinePixels(rgba, rgba, { x: 0, y: 0, width: w, height: h });
  assert.equal(elbowOutline.counts.lCorners, 1);
  assert.deepEqual(elbowOutline.candidates.lCorners, [{ x: 2, y: 1 }]);

  // Fill (1,2) so (1,1)-(2,2) becomes a 2x2 block: should count as 2x2, NOT L-corners
  put(1, 2);
  const block = auditInk(rgba, { x: 0, y: 0, width: w, height: h }, { inks: [ink] });
  assert.equal(block.report[0].counts.blocks2x2, 1);
  assert.equal(block.report[0].counts.lCorners, 0);
  const blockOutline = pkg.analyzeOutlinePixels(rgba, rgba, { x: 0, y: 0, width: w, height: h });
  assert.equal(blockOutline.counts.blocks2x2, 1);
  assert.equal(blockOutline.counts.lCorners, 0);
});

test("MCP server exposes fixing guide, multi-frame contact sheets, and pins revisions across multi-RPC inspections", async () => {
  const seenInspects = [];
  const server = new pkg.BespritedMcpServer({
    backend: {
      async executeOperation(action) {
        if (action.action === "inspect-document") {
          seenInspects.push(action);
          const q = action.query || {};
          if (q.mode === "layer-raw") {
            const raw = new Uint8Array(4 * 4 * 4);
            raw.set([255, 0, 0, 255], (1 * 4 + 1) * 4);
            return {
              png: "",
              revision: 5,
              data: {
                spriteWidth: 4,
                spriteHeight: 4,
                frame: q.frame ?? 0,
                rect: { x: 0, y: 0, width: 4, height: 4 },
                opaqueBounds: { x: 1, y: 1, width: 1, height: 1 },
                layerPath: "Notes",
                visible: false,
              },
              rawBase64: Buffer.from(raw).toString("base64"),
            };
          }
          if (q.mode === "probe-points") {
            return {
              png: "",
              revision: 5,
              data: { points: [{ x: 1, y: 1, compositeRgba: [255, 0, 0, 255], paletteIndex: 0, contributions: [] }] },
            };
          }
          const rw = q.width ?? 4;
          const rh = q.height ?? 4;
          return {
            png: "",
            revision: 5,
            data: {
              spriteWidth: 4,
              spriteHeight: 4,
              frame: q.frame ?? 0,
              rect: { x: q.x ?? 0, y: q.y ?? 0, width: rw, height: rh },
              palette: [[255, 0, 0, 255]],
            },
            rawBase64: Buffer.alloc(rw * rh * 4, q.frame === 1 ? 200 : 100).toString("base64"),
          };
        }
        return { png: "" };
      },
    },
  });

  // Guides include drawing, fixing, and dimetric
  const resources = await server.handlePayload({ jsonrpc: "2.0", id: 1, method: "resources/list" });
  const uris = resources.result.resources.map((r) => r.uri);
  assert.ok(uris.includes("besprited://guides/drawing"));
  assert.ok(uris.includes("besprited://guides/fixing"));
  assert.ok(uris.includes("besprited://guides/dimetric"));

  const fixingGuide = await server.handlePayload({
    jsonrpc: "2.0",
    id: 2,
    method: "resources/read",
    params: { uri: "besprited://guides/fixing" },
  });
  assert.match(fixingGuide.result.contents[0].text, /L-corners/);
  assert.match(fixingGuide.result.contents[0].text, /9-Slice/i);

  // Multi-frame contact sheet
  const framesRes = await server.handlePayload({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "besprited_capture_region",
      arguments: { x: 0, y: 0, width: 4, height: 4, frames: [0, 1], zoom: 4 },
    },
  });
  assert.equal(framesRes.result.isError, false);
  assert.deepEqual(framesRes.result.structuredContent.frames, [0, 1]);
  assert.equal(framesRes.result.content[0].type, "image");

  // Revision pinning on besprited_review_notes
  seenInspects.length = 0;
  const notesRes = await server.handlePayload({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "besprited_review_notes", arguments: {} },
  });
  assert.equal(notesRes.result.isError, false);
  assert.equal(seenInspects.length, 3);
  assert.equal(seenInspects[1].expectedRevision, 5);
  assert.equal(seenInspects[2].expectedRevision, 5);

  // Revision pinning on besprited_probe_pixels (grid + points)
  seenInspects.length = 0;
  const probeRes = await server.handlePayload({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "besprited_probe_pixels", arguments: { x: 0, y: 0, width: 2, height: 2, points: [[1, 1]] } },
  });
  assert.equal(probeRes.result.isError, false);
  assert.equal(seenInspects.length, 2);
  assert.equal(seenInspects[1].expectedRevision, 5);
});
