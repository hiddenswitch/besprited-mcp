const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const { PNG } = require("pngjs");

const pkg = require("../dist/index.js");

const ASEPRITE_BIN = process.env.ASEPRITE || "/home/administrator/.local/bin/aseprite";
const CHROME_BIN = process.env.CHROMIUM || "/usr/bin/google-chrome";
const BESPRITED_DIR =
  process.env.BESPRITED_DIR ||
  "/home/administrator/Documents/spellsource/spellsource-web/public/static/besprited";

function countColor(png, rgba) {
  let count = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    if (
      png.data[i] === rgba[0] &&
      png.data[i + 1] === rgba[1] &&
      png.data[i + 2] === rgba[2] &&
      png.data[i + 3] === rgba[3]
    ) {
      count++;
    }
  }
  return count;
}

function createSolidPng(width, height, rgba) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = rgba[0];
    png.data[i + 1] = rgba[1];
    png.data[i + 2] = rgba[2];
    png.data[i + 3] = rgba[3];
  }
  return PNG.sync.write(png);
}

function readAsepriteFlattenedPng(asepritePath, scratchDir, tag) {
  const flatPngPath = path.join(scratchDir, `${tag}.png`);
  execFileSync(ASEPRITE_BIN, ["-b", asepritePath, "--save-as", flatPngPath]);
  return PNG.sync.read(fs.readFileSync(flatPngPath));
}

test(
  "Live Chromium + Besprited WASM + Unix socket + Stdio MCP: capture, paint passes, transactional undo/redo, and save",
  { timeout: 120000 },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-live-mcp-"));
    const bg = [48, 39, 71, 255];
    const cyan = [21, 215, 180, 255];
    const gold = [255, 208, 68, 255];
    const seedPng = path.join(tmp, "seed.png");
    const inputAse = path.join(tmp, "sprite.aseprite");
    const outAse = path.join(tmp, "saved.aseprite");
    const mirrorPng = path.join(tmp, "editor-mirror.png");
    const socketPath = path.join(tmp, "bridge.sock");

    fs.writeFileSync(seedPng, createSolidPng(64, 64, bg));
    execFileSync(ASEPRITE_BIN, ["-b", seedPng, "--save-as", inputAse]);

    let host;
    let transport;
    try {
      host = await pkg.launchBespritedPlaywrightHost({
        filePath: inputAse,
        outputPath: outAse,
        bespritedDir: BESPRITED_DIR,
        captureMirrorPath: mirrorPng,
        socketPath,
        headless: true,
        executablePath: CHROME_BIN,
        viewport: { width: 960, height: 720 },
      });

      const backend = pkg.createSocketMcpBackend(socketPath, { timeoutMs: 30000 });
      const server = new pkg.BespritedMcpServer({ backend });
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      transport = new pkg.BespritedMcpStdioTransport({
        server,
        input: clientToServer,
        output: serverToClient,
      });
      transport.start();

      let readBuf = "";
      const pending = new Map();
      serverToClient.on("data", (chunk) => {
        readBuf += chunk.toString("utf8");
        let idx = readBuf.indexOf("\n");
        while (idx >= 0) {
          const line = readBuf.slice(0, idx).trim();
          readBuf = readBuf.slice(idx + 1);
          if (line) {
            const msg = JSON.parse(line);
            const resolve = pending.get(msg.id);
            if (resolve) {
              pending.delete(msg.id);
              resolve(msg);
            }
          }
          idx = readBuf.indexOf("\n");
        }
      });

      let nextId = 1;
      const callTool = async (name, args = {}) => {
        const id = nextId++;
        const response = await new Promise((resolve) => {
          pending.set(id, resolve);
          clientToServer.write(
            JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n"
          );
        });
        assert.ok(!response.error, JSON.stringify(response.error));
        assert.equal(response.result.isError, false, JSON.stringify(response.result.content));
        const imgPart = response.result.content.find((c) => c.type === "image");
        return {
          png: imgPart ? PNG.sync.read(Buffer.from(imgPart.data, "base64")) : null,
          structured: response.result.structuredContent,
        };
      };

      // 1. Initial live capture
      const initial = await callTool("besprited_capture", {});
      assert.ok(initial.png && countColor(initial.png, bg) >= 64 * 64, "initial viewport displays dark purple sprite");
      assert.ok(fs.existsSync(mirrorPng), "captureMirrorPath written atomically");

      // 2. Pass 1: 8x8 cyan block (64 pixels in one transaction)
      const cyanPixels = Array.from({ length: 64 }, (_, k) => ({
        x: 28 + (k % 8),
        y: 28 + Math.floor(k / 8),
        rgba: cyan,
      }));
      const otherClient = new pkg.BespritedMcpServer({ backend: pkg.createSocketMcpBackend(socketPath) });
      const preview = await otherClient.handlePayload({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "besprited_preview_patch", arguments: { frame: 0, layer: 0, pixels: cyanPixels } },
      });
      assert.equal(preview.result.isError, false);
      const pass1 = await callTool("besprited_paint", { previewId: preview.result.structuredContent.previewId });
      assert.equal(pass1.structured.verified, true);
      assert.equal(pass1.structured.revision, 1);
      const rect = { x: 28, y: 28, width: 8, height: 8 };
      for (const args of [rect, { rects: [rect, rect], layout: "separate" },
                           { ...rect, variants: [{ onlyLayers: [0] }, {}] }]) {
        const crop = await callTool("besprited_capture_region", { ...args, expectedRevision: 1 });
        assert.equal(crop.structured.revision, 1);
      }
      for (const tool of ["capture_region", "capture", "save", "list_layers"]) {
        for (const guard of [{ expectedRevision: 0 }, { minimumRevision: 2 }]) {
          const rejected = await otherClient.handlePayload({
            jsonrpc: "2.0", id: 2, method: "tools/call",
            params: { name: "besprited_" + tool, arguments: guard },
          });
          assert.equal(rejected.result.isError, true);
          assert.match(rejected.result.content[0].text, /revision/i);
        }
      }
      assert.ok(countColor(pass1.png, cyan) >= 64, "viewport shows 8x8 cyan block");
      const savedPass1 = readAsepriteFlattenedPng(outAse, tmp, "pass1");
      assert.equal(countColor(savedPass1, cyan), 64, "saved .aseprite contains exact 64 cyan pixels");

      // 3. Pass 2: 4x4 gold block inside cyan block using [x, y] + rgba shorthand (16 pixels in one transaction)
      const goldCoords = Array.from({ length: 16 }, (_, k) => [30 + (k % 4), 30 + Math.floor(k / 4)]);
      const pass2 = await callTool("besprited_paint", { layer: 0, pixels: goldCoords, rgba: gold });
      assert.equal(pass2.structured.revision, 2);
      assert.ok(countColor(pass2.png, gold) >= 16, "viewport shows 4x4 gold block");
      const savedPass2 = readAsepriteFlattenedPng(outAse, tmp, "pass2");
      assert.equal(countColor(savedPass2, gold), 16, "saved .aseprite contains exact 16 gold pixels");
      assert.equal(countColor(savedPass2, cyan), 48, "saved .aseprite retains 48 surrounding cyan pixels");

      // 4. Transactional batch Undo: undoes all 16 gold pixels of Pass 2 in ONE step and saves
      const undone = await callTool("besprited_undo", { steps: 1 });
      assert.equal(undone.structured.revision, 3);
      assert.equal(countColor(undone.png, gold), 0, "viewport no longer contains undone gold pixels");
      assert.ok(countColor(undone.png, cyan) >= 64, "viewport restores full 8x8 cyan block");
      const savedUndo = readAsepriteFlattenedPng(outAse, tmp, "undo1");
      assert.equal(countColor(savedUndo, gold), 0, "saved .aseprite after undo has 0 gold pixels");
      assert.equal(countColor(savedUndo, cyan), 64, "saved .aseprite after undo has all 64 cyan pixels");

      // 5. Transactional batch Redo: restores Pass 2 and saves
      const redone = await callTool("besprited_redo", { steps: 1 });
      assert.equal(redone.structured.revision, 4);
      assert.ok(countColor(redone.png, gold) >= 16, "viewport restores 4x4 gold block after redo");
      const savedRedo = readAsepriteFlattenedPng(outAse, tmp, "redo1");
      assert.equal(countColor(savedRedo, gold), 16, "saved .aseprite after redo restores 16 gold pixels");
      assert.equal(countColor(savedRedo, cyan), 48, "saved .aseprite after redo has 48 cyan pixels");

      // 6. Explicit native Save
      const explicitSave = await callTool("besprited_save", {});
      assert.equal(explicitSave.structured.revision, 4);
      const savedFinal = readAsepriteFlattenedPng(outAse, tmp, "save-explicit");
      assert.equal(countColor(savedFinal, gold), 16);
      assert.equal(countColor(savedFinal, cyan), 48);
    } finally {
      if (transport) await transport.close();
      if (host) await host.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);

function appendExtraChunkToFirstFrame(aseBytes, chunkType) {
  const src = Buffer.from(aseBytes);
  const oldFileSize = src.readUInt32LE(0);
  const oldFrameSize = src.readUInt32LE(128);
  const oldChunks16 = src.readUInt16LE(128 + 6);
  const oldChunks32 = src.readUInt32LE(128 + 12);
  const count = oldChunks32 || oldChunks16;
  const extraChunk = Buffer.alloc(8);
  extraChunk.writeUInt32LE(8, 0);
  extraChunk.writeUInt16LE(chunkType, 4);
  const frameEnd = 128 + oldFrameSize;
  const out = Buffer.concat([src.subarray(0, frameEnd), extraChunk, src.subarray(frameEnd)]);
  out.writeUInt32LE(oldFileSize + 8, 0);
  out.writeUInt32LE(oldFrameSize + 8, 128);
  out.writeUInt16LE(count + 1, 128 + 6);
  out.writeUInt32LE(count + 1, 128 + 12);
  return out;
}

test(
  "Live Besprited save-copy preserves original unconverted .aseprite and writes converted copy, plus CLI stdio mode",
  { timeout: 120000 },
  async () => {
    const { spawn } = require("node:child_process");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-cli-copy-"));
    const bg = [30, 40, 55, 255];
    const mint = [90, 240, 175, 255];
    const seedPng = path.join(tmp, "seed.png");
    const baseAse = path.join(tmp, "base.aseprite");
    const specialAse = path.join(tmp, "with-unknown-chunk.aseprite");

    fs.writeFileSync(seedPng, createSolidPng(32, 32, bg));
    execFileSync(ASEPRITE_BIN, ["-b", seedPng, "--save-as", baseAse]);
    const originalWithSpecialChunk = appendExtraChunkToFirstFrame(fs.readFileSync(baseAse), 0x2006);
    fs.writeFileSync(specialAse, originalWithSpecialChunk);

    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const child = spawn(
      process.execPath,
      [cliPath, "--file", specialAse, "--besprited-dir", BESPRITED_DIR, "--headless"],
      { stdio: ["pipe", "pipe", "pipe"] }
    );

    let stdoutBuf = "";
    const pending = new Map();
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl = stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line);
          const resolve = pending.get(msg.id);
          if (resolve) {
            pending.delete(msg.id);
            resolve(msg);
          }
        }
        nl = stdoutBuf.indexOf("\n");
      }
    });

    let nextId = 1;
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 45000);
        pending.set(id, (val) => {
          clearTimeout(timer);
          resolve(val);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const init = await rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "cli-test", version: "1.0" },
      });
      assert.equal(init.result.serverInfo.name, "besprited-mcp");

      const paint = await rpc("tools/call", {
        name: "besprited_paint",
        arguments: {
          layer: 0,
          pixels: [
            [4, 4],
            [5, 4],
            [6, 5],
            [7, 5],
          ],
          rgba: mint,
        },
      });
      assert.equal(paint.result.isError, false, JSON.stringify(paint.result.content));
      assert.equal(paint.result.structuredContent.saveKind, "save-copy");
      const expectedConvertedPath = path.join(tmp, "with-unknown-chunk.converted.aseprite");
      assert.equal(paint.result.structuredContent.outputPath, expectedConvertedPath);
      assert.ok(fs.existsSync(expectedConvertedPath), "converted copy written");
      assert.deepEqual(
        fs.readFileSync(specialAse),
        originalWithSpecialChunk,
        "original unconverted .aseprite untouched"
      );

      const convertedFlat = readAsepriteFlattenedPng(expectedConvertedPath, tmp, "converted-flat");
      assert.equal(countColor(convertedFlat, mint), 4);
    } finally {
      child.stdin.end();
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5000);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);

test("Large checkpoints keep the disk barrier and recover from a rejected write", { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "besprited-upload-"));
  let host;
  try {
    const png = new PNG({ width: 384, height: 384 });
    let n = 127;
    for (let i = 0; i < png.data.length; i++) {
      n = (Math.imul(1664525, n) + 1013904223) >>> 0;
      png.data[i] = i % 4 === 3 ? 255 : n >>> 24;
    }
    const source = path.join(tmp, "source.aseprite");
    const output = path.join(tmp, "saved.aseprite");
    const seed = path.join(tmp, "seed.png");
    fs.writeFileSync(seed, PNG.sync.write(png));
    execFileSync(ASEPRITE_BIN, ["-b", seed, "--save-as", source]);
    const original = fs.readFileSync(source);
    assert.ok(original.length > 262144);
    host = await pkg.launchBespritedPlaywrightHost({
      filePath: source, outputPath: output, bespritedDir: BESPRITED_DIR,
      headless: true, executablePath: CHROME_BIN,
    });
    const uploads = [];
    host.getPage().on("worker", worker => {
      uploads.push(worker.evaluate(() => self.name));
    });
    // Make the atomic rename fail after the server receives the entire upload.
    fs.mkdirSync(output);
    await assert.rejects(host.executeOperation({ action: "save" }), /save|checkpoint/i);
    assert.equal(host.getStatus().revision, 0);
    assert.ok(fs.statSync(output).isDirectory());
    fs.rmdirSync(output);
    assert.ok(!fs.readdirSync(tmp).some(file => file.startsWith("saved.aseprite.tmp.")));
    assert.ok((await Promise.all(uploads)).includes("besprited-checkpoint"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = 1; // A redundant save still writes the file.
      const result = await host.executeOperation({ action: "save" });
      assert.equal(result.revision, revision);
      assert.equal(host.getStatus().revision, revision);
      const saved = readAsepriteFlattenedPng(output, tmp, "reopened-" + attempt);
      assert.deepEqual(saved.data, png.data);
    }
    // Match the Menu's two large batches in a single guarded host RPC.
    const batches = [0, 1].map(batch => ({
      layer: 0,
      pixels: Array.from({ length: 9295 }, (_, i) => {
        const offset = batch * 9295 + i;
        const rgba = [batch, i & 255, 201, 255];
        png.data.set(rgba, offset * 4);
        return { x: offset % png.width, y: Math.floor(offset / png.width), rgba };
      }),
    }));
    const paint = { action: "paint", expectedRevision: 1, batches };
    assert.equal((await host.executeOperation(paint)).revision, 2);
    await assert.rejects(host.executeOperation(paint), /Stale revision/);
    assert.deepEqual(readAsepriteFlattenedPng(output, tmp, "large-paint").data, png.data);
    assert.deepEqual(fs.readFileSync(source), original);
  } finally {
    await host?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("indexed browser preview, duplicate slots, partial alpha, guards and undo", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "indexed-"));
  const input = path.join(dir, "input.aseprite");
  const output = path.join(dir, "output.aseprite");
  const script = path.join(dir, "fixture.lua");
  fs.writeFileSync(script, `
    local s = Sprite(8,8,ColorMode.INDEXED)
    s.transparentColor = 42
    local p = Palette(100)
    p:setColor(3, Color{r=10,g=20,b=30,a=255})
    p:setColor(9, p:getColor(3))
    p:setColor(7, Color{r=15,g=25,b=35,a=85})
    s:setPalette(p)
    s.cels[1].image:clear(42)
    s.cels[1].image:drawPixel(0,0,9)
    s:saveAs(app.params.dest)
  `);
  execFileSync(ASEPRITE_BIN, ["-b", "--script-param", "dest=" + input, "--script", script], { timeout: 10000 });
  const host = await pkg.launchBespritedPlaywrightHost({
    filePath: input, outputPath: output, bespritedDir: BESPRITED_DIR,
    headless: true, executablePath: CHROME_BIN, viewport: { width: 960, height: 720 },
  });
  try {
    const server = new pkg.BespritedMcpServer({ backend: host });
    const call = async (name, args, reject = false) => {
      const { result } = await server.handlePayload({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "besprited_" + name, arguments: args },
      });
      assert.equal(result.isError, reject, result.content.find(c => c.type === "text")?.text);
      return result.structuredContent;
    };
    const slots = async () => {
      const { data } = await host.executeOperation({
        action: "inspect-document", query: { mode: "probe-points", points: [[0,0], [1,0], [2,0], [3,0]] },
      });
      return data.points.map(p => p.contributions[0]?.paletteIndex ?? 42);
    };
    const edit = { layer: 0, pixels: [[0,0], { x: 1, y: 0, paletteIndex: 9 },
      { x: 2, y: 0, rgba: [15,25,35,85] }, { x: 3, y: 0, rgba: [10,20,30,255] }] };
    const preview = { paletteIndex: 42, edits: [edit], expectedRevision: 0 };
    assert.equal((await call("preview_patch", preview)).variants[0].changedCompositePixels, 4);
    const original = [9,42,42,42];
    assert.deepEqual(await slots(), original);
    for (const bad of [{ paletteIndex: 100 }, { rgba: [15,25,35,255] }]) {
      const invalid = { layer: 0, pixels: [{ x: 0, y: 0, paletteIndex: 42 }, { x: 1, y: 0, ...bad }] };
      await call("preview_patch", { edits: [invalid] }, true);
      await call("paint", invalid, true);
      assert.deepEqual(await slots(), original);
    }
    const paint = { batches: [{ ...edit, paletteIndex: 42 }], expectedRevision: 0 };
    const tree = await call("list_layers");
    const review = await call("preview_patch", {
      ...paint, padding: 1, crops: [{name:"phone",x:0,y:0,width:4,height:2}], audit: {layers:[0]},
    });
    assert.equal(review.baseRevision,0);
    assert.deepEqual(review.sheets.map(s=>[s.name,s.zoom]), [["dirty",8],["whole",1],["phone",1],["audit",8]]);
    assert.deepEqual(review.sourceRect,{x:0,y:0,width:5,height:2});
    assert.deepEqual(await call("list_layers"),tree);
    assert.deepEqual(await slots(),original);
    assert.equal(fs.existsSync(output),false);
    const id = {previewId:review.previewId};
    await call("paint", {...id,...paint}, true);
    await call("paint", {...id,expectedRevision:1}, true);
    const applied = await call("paint", id);
    assert.equal(applied.revision,1);
    assert.equal(applied.verified,true);
    assert.equal(applied.captureSha256,review.afterSha256);
    await call("paint",id,true);
    const clear = {layer:0,paletteIndex:42,pixels:[[1,0]]};
    const pending = await call("preview_patch",clear);
    assert.equal((await call("save")).revision,1);
    assert.equal((await call("save")).revision,1);
    await call("paint", paint, true);
    await call("preview_patch", preview, true);
    assert.deepEqual(await slots(), [42,9,7,3]);
    fs.writeFileSync(script, `
      local s=app.sprite
      local c=s.cels[1]
      assert(s.transparentColor==42 and s.palettes[1]:getColor(7).alpha==85)
      for x,id in ipairs({9,7,3}) do assert(c.image:getPixel(x-c.position.x,-c.position.y)==id) end
      print('verified')
    `);
    assert.match(execFileSync(ASEPRITE_BIN, ["-b", output, "--script", script], { timeout: 10000 }).toString(), /verified/);
    await call("undo", {});
    await call("paint",{previewId:pending.previewId},true);
    assert.deepEqual(await slots(), original);
    const stale = await call("preview_patch", clear);
    await host.openFile(input,output);
    await call("paint",{previewId:stale.previewId},true);
    assert.deepEqual(await slots(),original);
  } finally {
    await host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
