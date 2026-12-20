"use strict";

/**
 * End-to-end Golden Acceptance Test for non-mutating Besprited MCP Art Inspection & Review Tools
 * against a private scratch copy of riviera-v6-outlines-37-soft.aseprite and expected.png.
 *
 * Verifies:
 *  1. Both Unix-socket (`watch` + `createSocketMcpBackend`) and managed Playwright MCP modes.
 *  2. Golden 4x crop (132x82 at (635, 431) -> 528x328) pixel-identical (0 byte delta) to expected.png.
 *  3. Default 8x nearest-neighbor zoom (132x82 -> 1056x656) with 8x8 block replication,
 *     oversized zoom bounding (1280x720 -> actualZoom=1, zoomReduced=true), tile=true bounded tiles,
 *     and multi-variant comparison sheet.
 *  4. Hidden 'Notes' review (515 pixels, unionBounds 380,1 540x507, separated clusters, paired 8x sheets).
 *  5. Palette ASCII grid + bottom-to-top per-coordinate grouped layer stack probes.
 *  6. Outline audit (2x2/3x2/tips + mirrorAxisX=640 symmetry check on cutting board) & fill/hole inspection.
 *  7. Group & palette validation ('Interior outlines' = 25 layers / 22769 px, 'Exterior outlines' = 25 layers / 17636 px,
 *     0 overlaps, 0 uncovered outline pixels, 0 off-palette pixels).
 *  8. Strict ZERO-MUTATION verification across all inspection tools (revision=0, file mtime & sha256 unchanged,
 *     all 66 layer flags including Notes.visible=false unchanged, active layer/frame unchanged, and SDL viewport PNG
 *     100% byte-identical before and after).
 *  9. Section 7 snapshot + preview_patch (0 mutation) + stale expectedRevision rejection + multi-layer atomic
 *     batches paint (1 undo step) + compare (2 per-layer changes + 8x BEFORE|AFTER|DIFF sheet) + 1-step undo
 *     back to 0 changed pixels.
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const { PNG } = require("pngjs");

const pkg = require("../dist/index.js");

const WEB_DIR = process.env.BESPRITED_DIR || undefined;

const STAGED_RIVIERA_37 = path.resolve(
  __dirname,
  "../../scratch/riviera-group-test/riviera-37-copy.aseprite"
);
const EXPECTED_GOLDEN_PNG =
  process.env.EXPECTED_GOLDEN_PNG || path.join(path.dirname(STAGED_RIVIERA_37), "expected.png");
const PERSISTENT_SCRATCH_ROOT = path.resolve(
  __dirname,
  "../../scratch/riviera-group-test/acceptance-runs"
);

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function createRpcClient(server) {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = new pkg.BespritedMcpStdioTransport({ server, input, output });
  transport.start();

  let buf = "";
  const pending = new Map();
  output.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line);
        const resolve = pending.get(msg.id);
        if (resolve) {
          pending.delete(msg.id);
          resolve(msg);
        }
      }
      idx = buf.indexOf("\n");
    }
  });

  let nextId = 1;
  return {
    transport,
    call(method, params) {
      return new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async callTool(name, args = {}) {
      const res = await this.call("tools/call", { name, arguments: args });
      assert.ok(!res.error, `JSON-RPC error calling ${name}: ${JSON.stringify(res.error)}`);
      return res.result;
    },
  };
}

async function runFullArtReviewSuite(rpc, scratchFilePath, modeLabel) {
  await rpc.call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: `acceptance-${modeLabel}`, version: "1.0.0" },
  });

  // Record initial baseline BEFORE any inspection calls
  const baselineSha = sha256File(scratchFilePath);
  const baselineStat = fs.statSync(scratchFilePath);
  const statusBefore = (await rpc.callTool("besprited_status")).structuredContent;
  assert.equal(statusBefore.revision, 0, `${modeLabel}: initial revision must be 0`);
  assert.equal(statusBefore.conversionRequired, false, `${modeLabel}: grouped Riviera must open natively without conversion`);

  const layersBefore = (await rpc.callTool("besprited_list_layers")).structuredContent;
  assert.equal(layersBefore.layerCount, 66, `${modeLabel}: expected 66 total layers/groups`);
  const notesLayerBefore = layersBefore.layers.find((l) => l.path === "Notes");
  assert.ok(notesLayerBefore, "Expected 'Notes' layer");
  assert.equal(notesLayerBefore.visible, false, "'Notes' must initially be hidden");

  const viewportCapBefore = await rpc.callTool("besprited_capture");
  assert.equal(viewportCapBefore.isError, false);
  const viewportPngBefore = viewportCapBefore.content.find((c) => c.type === "image").data;

  // 1A. Golden 4x crop (132x82 at (635, 431) -> 528x328) vs expected.png
  const goldenExpected = PNG.sync.read(fs.readFileSync(EXPECTED_GOLDEN_PNG));
  assert.equal(goldenExpected.width, 528);
  assert.equal(goldenExpected.height, 328);

  const crop4xRes = await rpc.callTool("besprited_capture_region", {
    x: 635,
    y: 431,
    width: 132,
    height: 82,
    zoom: 4,
  });
  assert.equal(crop4xRes.isError, false);
  assert.equal(crop4xRes.structuredContent.requestedZoom, 4);
  assert.equal(crop4xRes.structuredContent.actualZoom, 4);
  assert.equal(crop4xRes.structuredContent.zoomReduced, false);
  assert.equal(crop4xRes.structuredContent.outputWidth, 528);
  assert.equal(crop4xRes.structuredContent.outputHeight, 328);

  const crop4xPng = PNG.sync.read(
    Buffer.from(crop4xRes.content.find((c) => c.type === "image").data, "base64")
  );
  assert.equal(crop4xPng.width, 528);
  assert.equal(crop4xPng.height, 328);
  let goldenDiffPixels = 0;
  for (let i = 0; i < goldenExpected.data.length; i += 4) {
    if (
      crop4xPng.data[i] !== goldenExpected.data[i] ||
      crop4xPng.data[i + 1] !== goldenExpected.data[i + 1] ||
      crop4xPng.data[i + 2] !== goldenExpected.data[i + 2] ||
      crop4xPng.data[i + 3] !== goldenExpected.data[i + 3]
    ) {
      goldenDiffPixels++;
    }
  }
  assert.equal(
    goldenDiffPixels,
    0,
    `${modeLabel}: 4x crop at (635,431 132x82) must match expected.png with 0 differing pixels`
  );

  // 1B. Default 8x nearest-neighbor zoom & exact 8x8 pixel replication against 1x crop
  const crop1xRes = await rpc.callTool("besprited_capture_region", {
    x: 635,
    y: 431,
    width: 132,
    height: 82,
    zoom: 1,
  });
  const crop1xPng = PNG.sync.read(
    Buffer.from(crop1xRes.content.find((c) => c.type === "image").data, "base64")
  );
  assert.equal(crop1xPng.width, 132);
  assert.equal(crop1xPng.height, 82);

  const cropDefault8xRes = await rpc.callTool("besprited_capture_region", {
    x: 635,
    y: 431,
    width: 132,
    height: 82,
  });
  assert.equal(cropDefault8xRes.isError, false);
  assert.equal(cropDefault8xRes.structuredContent.requestedZoom, 8);
  assert.equal(cropDefault8xRes.structuredContent.actualZoom, 8);
  assert.equal(cropDefault8xRes.structuredContent.zoomReduced, false);
  assert.equal(cropDefault8xRes.structuredContent.outputWidth, 1056);
  assert.equal(cropDefault8xRes.structuredContent.outputHeight, 656);

  const crop8xPng = PNG.sync.read(
    Buffer.from(cropDefault8xRes.content.find((c) => c.type === "image").data, "base64")
  );
  assert.equal(crop8xPng.width, 1056);
  assert.equal(crop8xPng.height, 656);

  // Verify every 8x8 block in 1056x656 is 100% uniform and matches 1x native pixel
  for (let sy = 0; sy < 82; sy++) {
    for (let sx = 0; sx < 132; sx++) {
      const sOff = (sy * 132 + sx) * 4;
      const r = crop1xPng.data[sOff];
      const g = crop1xPng.data[sOff + 1];
      const b = crop1xPng.data[sOff + 2];
      const a = crop1xPng.data[sOff + 3];
      for (let dy = 0; dy < 8; dy++) {
        for (let dx = 0; dx < 8; dx++) {
          const dOff = ((sy * 8 + dy) * 1056 + (sx * 8 + dx)) * 4;
          if (
            crop8xPng.data[dOff] !== r ||
            crop8xPng.data[dOff + 1] !== g ||
            crop8xPng.data[dOff + 2] !== b ||
            crop8xPng.data[dOff + 3] !== a
          ) {
            assert.fail(`8x replication mismatch at native (${sx},${sy}) subpixel (${dx},${dy})`);
          }
        }
      }
    }
  }

  // 1C. Automatic zoom bounding on oversized full-document capture (1280x720) & tiling
  const fullBoundedRes = await rpc.callTool("besprited_capture_region", {});
  assert.equal(fullBoundedRes.isError, false);
  assert.equal(fullBoundedRes.structuredContent.requestedZoom, 8);
  assert.equal(fullBoundedRes.structuredContent.actualZoom, 1);
  assert.equal(fullBoundedRes.structuredContent.zoomReduced, true);
  assert.equal(fullBoundedRes.structuredContent.outputWidth, 1280);
  assert.equal(fullBoundedRes.structuredContent.outputHeight, 720);

  const tiledRes = await rpc.callTool("besprited_capture_region", {
    x: 500,
    y: 165,
    width: 280,
    height: 410,
    zoom: 8,
    maxDimension: 1200,
    tile: true,
  });
  assert.equal(tiledRes.isError, false);
  assert.equal(tiledRes.structuredContent.tiled, true);
  assert.ok(tiledRes.structuredContent.tileCount >= 4);
  for (const t of tiledRes.structuredContent.tiles) {
    assert.ok(t.outputWidth <= 1200 && t.outputHeight <= 1200);
  }

  // 1D. Labeled comparison sheet with visibility variants (full vs flats without outlines)
  const variantsRes = await rpc.callTool("besprited_capture_region", {
    x: 635,
    y: 431,
    width: 132,
    height: 82,
    variants: [
      { label: "WITH OUTLINES" },
      { label: "BACKING FLATS", excludeLayers: ["Interior outlines", "Exterior outlines"] },
    ],
  });
  assert.equal(variantsRes.isError, false);
  const sheetPng = PNG.sync.read(
    Buffer.from(variantsRes.content.find((c) => c.type === "image").data, "base64")
  );
  assert.ok(sheetPng.width > 500 && sheetPng.width <= 2048);

  // 2. Hidden Notes review (515 pixels, unionBounds {380, 1, 540, 507}, multiple clusters)
  const notesRes = await rpc.callTool("besprited_review_notes", {});
  assert.equal(notesRes.isError, false);
  assert.equal(notesRes.structuredContent.layerPath, "Notes");
  assert.equal(notesRes.structuredContent.visibleInDocument, false);
  assert.equal(notesRes.structuredContent.totalOpaquePixels, 515);
  assert.deepEqual(notesRes.structuredContent.unionBounds, {
    x: 380,
    y: 1,
    width: 540,
    height: 507,
  });
  assert.ok(
    notesRes.structuredContent.clusterCount >= 2,
    `Expected Notes to split into >= 2 clusters instead of 1 giant union box (got ${notesRes.structuredContent.clusterCount})`
  );
  const noteImages = notesRes.content.filter((c) => c.type === "image");
  assert.ok(noteImages.length >= 2);

  // 3. Palette grid & per-pixel grouped layer stack probe
  const probeRes = await rpc.callTool("besprited_probe_pixels", {
    x: 655,
    y: 213,
    width: 28,
    height: 13,
    points: [
      [31, 164],
      [258, 130],
      [660, 460],
    ],
  });
  assert.equal(probeRes.isError, false);
  assert.equal(probeRes.structuredContent.offPaletteCount, 0);
  assert.match(probeRes.structuredContent.gridText, /213 /);
  assert.equal(probeRes.structuredContent.points.length, 3);
  assert.ok(
    probeRes.structuredContent.points.some((pt) =>
      pt.contributions.some((c) => c.path.includes("/"))
    ),
    "Expected grouped layer paths (Group/Layer) in point probe contributions"
  );

  // 4. Outline inspection (pasta outlines + mirror symmetry on cutting board)
  const pastaOutlineRes = await rpc.callTool("besprited_audit_outlines", {
    targetLayer: "Interior outlines",
    x: 635,
    y: 431,
    width: 132,
    height: 82,
  });
  assert.equal(pastaOutlineRes.isError, false);
  assert.ok(pastaOutlineRes.structuredContent.opaquePixelCount > 100);
  assert.ok(pastaOutlineRes.content.some((c) => c.type === "image"));

  const boardLayer = layersBefore.layers.find(
    (l) => l.path.startsWith("Interior outlines/") && /board/i.test(l.name)
  );
  if (boardLayer) {
    const mirrorRes = await rpc.callTool("besprited_audit_outlines", {
      targetLayer: boardLayer.path,
      x: 500,
      y: 165,
      width: 280,
      height: 410,
      mirrorAxisX: 640,
      includeImage: false,
    });
    assert.equal(mirrorRes.isError, false);
    assert.equal(
      mirrorRes.structuredContent.counts.mirrorMismatches,
      0,
      `Expected symmetrical board outlines on ${boardLayer.path}`
    );
  }

  // 5. Fill inspection (connected components & enclosed holes)
  const pastaFillLayer =
    layersBefore.layers.find((l) => l.kind === "image" && !l.path.includes("/") && /pasta/i.test(l.name)) ||
    layersBefore.layers.find((l) => l.kind === "image" && l.path.startsWith("Interior outlines/") && /pasta/i.test(l.name));
  assert.ok(pastaFillLayer, "Expected pasta layer in Riviera v37");
  const fillRes = await rpc.callTool("besprited_inspect_fills", {
    targetLayer: pastaFillLayer.path,
    x: 635,
    y: 431,
    width: 132,
    height: 82,
    connectivity: 4,
  });
  assert.equal(fillRes.isError, false);
  assert.ok(fillRes.structuredContent.opaqueComponentCount >= 1);

  // 6. Group & palette validation (exact Riviera v37 numbers from README.md lines 156-158)
  const validateRes = await rpc.callTool("besprited_validate_groups", {});
  assert.equal(validateRes.isError, false);
  const val = validateRes.structuredContent;
  assert.equal(val.spriteWidth, 1280);
  assert.equal(val.spriteHeight, 720);
  assert.equal(val.offPalettePixelCount, 0);
  assert.equal(val.outlineOverlapCount, 0);
  assert.equal(val.interiorForbiddenColor0Count, 0);
  assert.equal(val.uncoveredOutlinePixelCount, 0);
  assert.equal(val.valid, true);
  const interiorStat = val.groups.find((g) => g.name === "Interior outlines");
  const exteriorStat = val.groups.find((g) => g.name === "Exterior outlines");
  assert.deepEqual(
    { layers: interiorStat.layerCount, pixels: interiorStat.opaquePixels },
    { layers: 25, pixels: 22769 }
  );
  assert.deepEqual(
    { layers: exteriorStat.layerCount, pixels: exteriorStat.opaquePixels },
    { layers: 25, pixels: 17636 }
  );

  // 7A. Save snapshot + run preview_patch BEFORE checking strict zero-mutation!
  const snapRes = await rpc.callTool("besprited_snapshot", { name: "pre-edit" });
  assert.equal(snapRes.isError, false);
  assert.equal(snapRes.structuredContent.saved, true);

  const pastaOutlineLayer = layersBefore.layers.find(
    (l) => l.kind === "image" && l.path.startsWith("Interior outlines/") && /pasta/i.test(l.name)
  );
  const flatLayer = layersBefore.layers.find(
    (l) => l.kind === "image" && !l.path.includes("/") && l.visible && l.name !== "Paper" && l.name !== "Notes"
  );
  assert.ok(pastaOutlineLayer && flatLayer, "Expected grouped outline layer and visible flat layer");

  // Palette color from golden crop top-left [244, 147, 35, 255]
  const paletteOrange = [244, 147, 35, 255];
  const previewRes = await rpc.callTool("besprited_preview_patch", {
    variants: [
      {
        label: "CANDIDATE A",
        edits: [
          { layerPath: pastaOutlineLayer.path, pixels: [[645, 445]], rgba: paletteOrange },
          { layerPath: flatLayer.path, pixels: [[646, 445]], rgba: paletteOrange },
        ],
      },
      {
        label: "CANDIDATE B",
        edits: [{ layerPath: flatLayer.path, pixels: [[647, 445]], rgba: paletteOrange }],
      },
    ],
  });
  assert.equal(previewRes.isError, false);
  assert.equal(previewRes.structuredContent.variants.length, 2);
  assert.ok(previewRes.content.some((c) => c.type === "image"));

  // STRICT ZERO-MUTATION ASSERTIONS after ALL inspection + snapshot + preview_patch calls!
  const statusAfterInspect = (await rpc.callTool("besprited_status")).structuredContent;
  assert.equal(statusAfterInspect.revision, 0, `${modeLabel}: inspection tools must perform ZERO saves`);
  assert.equal(
    sha256File(scratchFilePath),
    baselineSha,
    `${modeLabel}: file SHA256 on disk must be untouched during inspection`
  );
  assert.equal(
    fs.statSync(scratchFilePath).mtimeMs,
    baselineStat.mtimeMs,
    `${modeLabel}: file mtime on disk must be untouched during inspection`
  );

  const layersAfterInspect = (await rpc.callTool("besprited_list_layers")).structuredContent;
  assert.deepEqual(
    layersAfterInspect,
    layersBefore,
    `${modeLabel}: active layer, active frame, and all 66 layer visibility/collapse flags must remain 100% unchanged`
  );

  const viewportCapAfterInspect = await rpc.callTool("besprited_capture");
  const viewportPngAfterInspect = viewportCapAfterInspect.content.find((c) => c.type === "image").data;
  assert.equal(
    viewportPngAfterInspect,
    viewportPngBefore,
    `${modeLabel}: live SDL editor viewport must be 100% byte-identical (no scroll, zoom, focus, or UI change)`
  );

  // 7B. Verify stale expectedRevision guard rejects without mutating, then apply multi-layer batches in 1 undo step!
  const staleRes = await rpc.callTool("besprited_paint", {
    expectedRevision: 99,
    batches: [
      { layerPath: pastaOutlineLayer.path, pixels: [[645, 445]], rgba: paletteOrange },
    ],
  });
  assert.equal(staleRes.isError, true, "Stale expectedRevision must be rejected");
  assert.equal((await rpc.callTool("besprited_status")).structuredContent.revision, 0);

  // Pick two coordinates guaranteed to change those two layers
  const multiPaintRes = await rpc.callTool("besprited_paint", {
    expectedRevision: 0,
    batches: [
      { layerPath: pastaOutlineLayer.path, pixels: [[645, 445]], rgba: [255, 0, 255, 255] },
      { layerPath: flatLayer.path, pixels: [[646, 445]], rgba: [0, 255, 255, 255] },
    ],
  });
  assert.equal(multiPaintRes.isError, false);
  assert.equal(multiPaintRes.structuredContent.revision, 1);

  const compareAfterPaint = await rpc.callTool("besprited_compare", { name: "pre-edit" });
  assert.equal(compareAfterPaint.isError, false);
  assert.ok(compareAfterPaint.structuredContent.changedCompositePixels >= 1);
  assert.equal(
    compareAfterPaint.structuredContent.perLayerChanges.length,
    2,
    "Expected exact per-layer change entries for both layers in the atomic batch"
  );
  assert.ok(compareAfterPaint.content.some((c) => c.type === "image"));

  // ONE undo step must revert BOTH layers back to exact snapshot state!
  const undoRes = await rpc.callTool("besprited_undo", { steps: 1 });
  assert.equal(undoRes.isError, false);
  assert.equal(undoRes.structuredContent.revision, 2);

  const compareAfterUndo = await rpc.callTool("besprited_compare", { name: "pre-edit" });
  assert.equal(compareAfterUndo.isError, false);
  assert.equal(
    compareAfterUndo.structuredContent.changedCompositePixels,
    0,
    "Single besprited_undo must revert the entire multi-layer batch composite to 0 changed pixels"
  );
  assert.equal(
    compareAfterUndo.structuredContent.perLayerChanges.length,
    0,
    "Single besprited_undo must revert all per-layer changes to 0"
  );
}

test("Golden Riviera v37 acceptance suite passes in Unix-socket watch mode AND managed Playwright MCP mode", async () => {
  assert.ok(fs.existsSync(STAGED_RIVIERA_37), `Missing private staged copy: ${STAGED_RIVIERA_37}`);
  assert.ok(fs.existsSync(EXPECTED_GOLDEN_PNG), `Missing golden PNG: ${EXPECTED_GOLDEN_PNG}`);

  fs.mkdirSync(PERSISTENT_SCRATCH_ROOT, { recursive: true });
  const runDir = fs.mkdtempSync(path.join(PERSISTENT_SCRATCH_ROOT, "run-"));

  // Mode 1: Unix-socket mode (watch host + createSocketMcpBackend)
  const socketScratchAse = path.join(runDir, "riviera-37-socket.aseprite");
  fs.copyFileSync(STAGED_RIVIERA_37, socketScratchAse);
  const socketPath = path.join(require("node:os").tmpdir(), `besprited-accept-${process.pid}.sock`);

  const socketHost = await pkg.launchBespritedPlaywrightHost({
    bespritedDir: WEB_DIR,
    headless: true,
    filePath: socketScratchAse,
    socketPath,
  });
  const socketBackend = pkg.createSocketMcpBackend(socketPath);
  const socketRpc = createRpcClient(new pkg.BespritedMcpServer({ backend: socketBackend }));

  try {
    await runFullArtReviewSuite(socketRpc, socketScratchAse, "unix-socket");
  } finally {
    await socketRpc.transport.close();
    await socketHost.close();
  }

  // Mode 2: Managed Playwright MCP mode (direct backend + grouped layers)
  const managedScratchAse = path.join(runDir, "riviera-37-managed.aseprite");
  fs.copyFileSync(STAGED_RIVIERA_37, managedScratchAse);

  const managedHost = await pkg.launchBespritedPlaywrightHost({
    bespritedDir: WEB_DIR,
    headless: true,
    filePath: managedScratchAse,
  });
  const managedRpc = createRpcClient(new pkg.BespritedMcpServer({ backend: managedHost }));

  try {
    await runFullArtReviewSuite(managedRpc, managedScratchAse, "managed-playwright");
  } finally {
    await managedRpc.transport.close();
    await managedHost.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
