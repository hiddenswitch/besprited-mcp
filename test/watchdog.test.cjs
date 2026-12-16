const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const zlib = require("node:zlib");

const pkg = require("../dist/index.js");

const CHROME_BIN = process.env.CHROMIUM || "/usr/bin/google-chrome";
const BESPRITED_DIR = process.env.BESPRITED_DIR || undefined;

function buildMinimalRgbaAseprite(width = 32, height = 32) {
  // Minimal valid 1-frame, 1-layer, 1-cel 32-bit RGBA .aseprite
  const layerName = Buffer.from("Notes", "utf8");
  const layerChunkLen = 6 + 16 + 2 + layerName.length;
  const layerChunk = Buffer.alloc(layerChunkLen);
  layerChunk.writeUInt32LE(layerChunkLen, 0);
  layerChunk.writeUInt16LE(0x2004, 4);
  layerChunk.writeUInt16LE(3, 6); // visible + editable
  layerChunk.writeUInt16LE(0, 8); // image layer
  layerChunk.writeUInt16LE(0, 10); // childLevel
  layerChunk.writeUInt8(255, 18); // opacity
  layerChunk.writeUInt16LE(layerName.length, 22);
  layerName.copy(layerChunk, 24);

  const rawPixels = Buffer.alloc(width * height * 4);
  rawPixels[0] = 234;
  rawPixels[1] = 66;
  rawPixels[2] = 123;
  rawPixels[3] = 255;
  const compressed = zlib.deflateSync(rawPixels);
  const celChunkLen = 6 + 16 + 4 + compressed.length;
  const celChunk = Buffer.alloc(celChunkLen);
  celChunk.writeUInt32LE(celChunkLen, 0);
  celChunk.writeUInt16LE(0x2005, 4);
  celChunk.writeUInt16LE(0, 6); // layerIndex 0
  celChunk.writeInt16LE(0, 8); // x
  celChunk.writeInt16LE(0, 10); // y
  celChunk.writeUInt8(255, 12); // opacity
  celChunk.writeUInt16LE(2, 13); // compressed image cel
  celChunk.writeUInt16LE(width, 22);
  celChunk.writeUInt16LE(height, 24);
  compressed.copy(celChunk, 26);

  const frameLen = 16 + layerChunkLen + celChunkLen;
  const frameHeader = Buffer.alloc(16);
  frameHeader.writeUInt32LE(frameLen, 0);
  frameHeader.writeUInt16LE(0xf1fa, 4);
  frameHeader.writeUInt16LE(2, 6);
  frameHeader.writeUInt16LE(100, 8);
  frameHeader.writeUInt32LE(2, 12);

  const totalLen = 128 + frameLen;
  const header = Buffer.alloc(128);
  header.writeUInt32LE(totalLen, 0);
  header.writeUInt16LE(0xa5e0, 4);
  header.writeUInt16LE(1, 6); // 1 frame
  header.writeUInt16LE(width, 8);
  header.writeUInt16LE(height, 10);
  header.writeUInt16LE(32, 12); // 32 bpp RGBA
  header.writeUInt32LE(1, 14); // layer opacity valid
  header.writeUInt16LE(100, 18);
  header.writeUInt8(1, 32); // pixel W
  header.writeUInt8(1, 33); // pixel H

  return Buffer.concat([header, frameHeader, layerChunk, celChunk]);
}

test("watchdog verifies independent frame/input/worker progress and distinguishes renderer vs worker vs bridge stalls", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-mcp-wd-test-"));
  const fixturePath = path.join(tmpDir, "fixture.aseprite");
  const sockPath = path.join(tmpDir, "bridge.sock");
  const wdOutDir = path.join(tmpDir, "watchdog");
  fs.writeFileSync(fixturePath, buildMinimalRgbaAseprite(32, 32));

  // 1. Healthy session + WASM worker stall classification
  const host1 = await pkg.launchBespritedPlaywrightHost({
    bespritedDir: BESPRITED_DIR,
    executablePath: CHROME_BIN,
    filePath: fixturePath,
    socketPath: sockPath,
    headless: true,
    operationTimeoutMs: 1200,
    watchdogOutputDir: wdOutDir,
  });
  try {
    const h = await host1.getHealth(2500);
    assert.equal(h.healthy, true);
    assert.equal(h.frameProgressVerified, true);
    assert.equal(h.inputProgressVerified, true);
    assert.equal(h.workerProgressVerified, true);
    assert.ok(h.sharedMemory && h.sharedMemory.available);

    const sockHealth = await pkg.callBespritedUnixSocket(sockPath, { action: "health" }, 3000);
    assert.equal(sockHealth.health.healthy, true);

    const frame = host1.getPage().frames().find((f) => f.url().includes("besprited.html"));
    assert.ok(frame);
    await frame.evaluate(() => {
      window.Module._injectBespritedWorkerStallForTest(4000);
      window.Module._pumpBrowserInput?.();
    });
    await new Promise((r) => setTimeout(r, 60));

    await assert.rejects(
      () => host1.executeOperation({ action: "capture" }),
      (err) => {
        assert.ok(err instanceof pkg.BespritedWatchdogStallError);
        assert.equal(err.classification, "wasm_ui_worker");
        assert.equal(err.report.mainThreadResponsive, true);
        assert.ok(err.report.artifactPath && fs.existsSync(err.report.artifactPath));
        return true;
      }
    );
  } finally {
    await host1.close();
  }

  // 2. Renderer main-thread spin classification (while socket status still answers!)
  const sockPath2 = path.join(tmpDir, "bridge2.sock");
  const host2 = await pkg.launchBespritedPlaywrightHost({
    bespritedDir: BESPRITED_DIR,
    executablePath: CHROME_BIN,
    filePath: fixturePath,
    socketPath: sockPath2,
    headless: true,
    operationTimeoutMs: 1200,
    watchdogOutputDir: wdOutDir,
  });
  try {
    const frame = host2.getPage().frames().find((f) => f.url().includes("besprited.html"));
    await frame.evaluate(() => {
      setTimeout(() => {
        const end = performance.now() + 6000;
        while (performance.now() < end) {}
      }, 10);
    });
    await new Promise((r) => setTimeout(r, 80));

    const st = await pkg.callBespritedUnixSocket(sockPath2, { action: "status" }, 1000);
    assert.ok(st && st.status);

    await assert.rejects(
      () => host2.executeOperation({ action: "save" }),
      (err) => {
        assert.ok(err instanceof pkg.BespritedWatchdogStallError);
        assert.equal(err.classification, "renderer_main_thread");
        assert.equal(err.report.mainThreadResponsive, false);
        assert.ok(err.report.sharedMemoryAfter && err.report.sharedMemoryAfter.available);
        return true;
      }
    );
  } finally {
    await host2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
