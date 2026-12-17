import { CheckpointWriter } from "./checkpoint-writer";
import { PatchReviews } from "./preview";
import { hostPayload, runHostOperation } from "./paint-transport";
import { sameCheckpoint } from "./checkpoint-content";
import fs from "node:fs";
import { createCheckpointUploader } from "./checkpoint";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ensureBespritedBundle, isBespritedInstalled } from "./install";
import {
  BESPRITED_RELEASE_VERSION,
  type BespritedSaveKind,
  type EditorAction,
  parseEditorAction,
} from "./operations";
import {
  BespritedWatchdogStallError,
  type BespritedHealthStatus,
  type BespritedWatchdogReport,
  createBespritedWatchdog,
} from "./watchdog";

export interface BespritedHostStatus {
  filePath: string;
  outputPath: string;
  copyOutputPath: string;
  lastSavedPath?: string;
  mountId?: string;
  revision: number;
  lastSaveKind?: BespritedSaveKind;
  conversionRequired: boolean;
  url: string;
  socketPath?: string;
}

export interface LaunchBespritedPlaywrightOptions {
  filePath: string;
  outputPath?: string;
  copyOutputPath?: string;
  bespritedDir?: string;
  captureMirrorPath?: string;
  socketPath?: string;
  headless?: boolean;
  executablePath?: string;
  viewport?: { width: number; height: number } | null;
  windowSize?: { width: number; height: number };
  maximized?: boolean;
  deviceScaleFactor?: number;
  port?: number;
  operationTimeoutMs?: number;
  watchdogOutputDir?: string;
  onWatchdogStall?: (report: BespritedWatchdogReport) => void;
  periodicWatchdogIntervalMs?: number;
}

export interface BespritedPlaywrightHost {
  executeOperation(action: EditorAction): Promise<{
    png: string;
    mountId?: string;
    rawBase64?: string;
    data?: Record<string, unknown>;
    revision: number;
    saveKind?: BespritedSaveKind;
    outputPath?: string;
    filePath: string;
  }>;
  openFile(filePath: string, outputPath?: string, copyOutputPath?: string): Promise<BespritedHostStatus>;
  getStatus(): BespritedHostStatus;
  getHealth(probeTimeoutMs?: number): Promise<BespritedHealthStatus>;
  captureWatchdogReport(reason?: string): Promise<BespritedWatchdogReport>;
  getPage(): import("playwright-core").Page;
  close(): Promise<void>;
}

function deriveConvertedCopyPath(targetPath: string): string {
  const ext = path.extname(targetPath) || ".aseprite";
  const base = targetPath.slice(0, targetPath.length - ext.length);
  return `${base}.converted${ext}`;
}

function atomicWriteFileSync(targetPath: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.tmp.${randomBytes(12).toString("hex")}`;
  const fd = fs.openSync(temp, "wx");
  try {
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, targetPath);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".data": "application/octet-stream",
};

const COOP_COEP_HEADERS: Record<string, string> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cache-Control": "no-store",
};

async function resolveBespritedBundleDir(explicitDir?: string): Promise<string> {
  const candidate = explicitDir || process.env.BESPRITED_DIR;
  if (candidate && (await isBespritedInstalled(candidate))) {
    return path.resolve(candidate);
  }
  if (candidate && fs.existsSync(path.join(candidate, "besprited.wasm"))) {
    return path.resolve(candidate);
  }
  const cacheDir = path.join(os.homedir(), ".cache", "besprited", BESPRITED_RELEASE_VERSION);
  const installed = await ensureBespritedBundle({
    directory: candidate ? path.resolve(candidate) : cacheDir,
  });
  return installed.directory;
}

export async function launchBespritedPlaywrightHost(
  options: LaunchBespritedPlaywrightOptions
): Promise<BespritedPlaywrightHost> {
  // Lazy require playwright-core so browser/session consumers never pull it in.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { chromium } = require("playwright-core") as typeof import("playwright-core");

  const bespritedDir = await resolveBespritedBundleDir(options.bespritedDir);
  const browserRuntimeJs = fs.readFileSync(path.join(__dirname, "browser.js"), "utf8");
  const operationTimeoutMs = options.operationTimeoutMs ?? 30_000;

  let currentFilePath = path.resolve(options.filePath);
  let currentOutputPath = path.resolve(options.outputPath ?? options.filePath);
  let currentCopyOutputPath = path.resolve(
    options.copyOutputPath ??
      (currentOutputPath === currentFilePath
        ? deriveConvertedCopyPath(currentOutputPath)
        : currentOutputPath)
  );
  let revision = 0;
  let lastSaveKind: BespritedSaveKind | undefined;
  let lastSavedPath: string | undefined;
  let conversionRequired = false;
  let mountKey = "";
  let mountId = "";
  let paintV4 = false;
  let gzipPaint = false;
  const checkpoints = new CheckpointWriter();
  let previousCheckpoint: Buffer | undefined;

  const hostHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Besprited Host</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;background:#202020;overflow:hidden}</style>
</head>
<body>
<script src="/__besprited_host_bridge.js"></script>
<script>
  window.addEventListener("contextmenu", (e) => e.preventDefault(), { capture: true });
  const upload = (${createCheckpointUploader.toString()})();
  let activeConnection = null;
  let activeFrame = null;
  let localWatchdogI32 = null;
  let watchdogWorker = null;
  try {
    const workerSrc = [
      "let sabI32 = null;",
      "self.onmessage = (ev) => {",
      "  const d = ev.data || {};",
      "  if (d.sharedBuffer && typeof d.byteOffset === 'number') {",
      "    sabI32 = new Int32Array(d.sharedBuffer, d.byteOffset, 32);",
      "  }",
      "};",
      "self.__bespritedReadWatchdogSab = () => {",
      "  if (!sabI32) return null;",
      "  const out = new Array(28);",
      "  for (let i = 0; i < 28; i++) out[i] = Atomics.load(sabI32, i) >>> 0;",
      "  return out;",
      "};",
    ].join("\\n");
    watchdogWorker = new Worker(
      URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" })),
      { name: "besprited-watchdog" }
    );
  } catch {}
  window.__readBespritedWatchdogLocal = () => {
    if (!localWatchdogI32) return null;
    const out = new Array(28);
    for (let i = 0; i < 28; i++) out[i] = Atomics.load(localWatchdogI32, i) >>> 0;
    return out;
  };
  window.__mountBespritedDocument = async (base64Bytes, timeoutMs, key) => {
    if (activeConnection) {
      activeConnection.close();
      activeConnection = null;
    }
    if (activeFrame) {
      activeFrame.remove();
      activeFrame = null;
    }
    localWatchdogI32 = null;
    const raw = Uint8Array.from(atob(base64Bytes), c => c.charCodeAt(0)).buffer;
    const frame = document.createElement("iframe");
    frame.id = "editor";
    frame.title = "Besprited artwork editor";
    frame.style.cssText = "width:100%;height:100%;border:0;display:block";
    activeFrame = frame;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Besprited iframe load timed out")), timeoutMs);
      frame.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      frame.src = "/besprited.html";
      document.body.appendChild(frame);
    });
    let openError = null;
    const conn = window.BespritedBridge.connectBespritedIframe(frame, {
      initial: raw,
      origin: location.origin,
      operationTimeoutMs: timeoutMs,
      onConversionRequired: () => {
        window.__bespritedOnConversion();
      },
      onOpenFailed: (msg) => {
        openError = msg;
      },
      onWatchdogMemory: (sharedBuffer, byteOffset) => {
        try {
          localWatchdogI32 = new Int32Array(sharedBuffer, byteOffset, 32);
          if (watchdogWorker) watchdogWorker.postMessage({ sharedBuffer, byteOffset });
        } catch {}
      },
      onSave: (event) => upload(key, event),
    });
    await conn.waitUntilReady();
    if (openError) throw new Error(openError);
    activeConnection = conn;
    return conn.supportsPaintV4() === true;
  };
  window.__bytesToBase64 = (buffer) => {
    if (!buffer || !buffer.byteLength) return "";
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  };
  window.__runBespritedOperation = async (action) => {
    if (!activeConnection) throw new Error("No Besprited document is mounted.");
    const frame = await activeConnection.executeOperation(action);
    const rawBase64 = frame.rawBytes ? window.__bytesToBase64(frame.rawBytes) : undefined;
    return { png: frame.png, rawBase64, data: frame.data, revision: frame.revision };
  };
</script>
</body>
</html>`;

  const wrappedBridgeJs = `window.BespritedBridge = (function() {
    var exports = {};
    var module = { exports: exports };
    ${browserRuntimeJs}
    return module.exports;
  })();`;

  const httpServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    for (const [k, v] of Object.entries(COOP_COEP_HEADERS)) {
      res.setHeader(k, v);
    }
    // Transfer a Blob outside the DevTools JSON path. Bind the receiver to
    // this mount so a late save can never overwrite the next open document.
    if (reqUrl.pathname === "/__checkpoint" && req.method === "POST") {
      const key = req.headers["x-besprited-mount"];
      const kind = req.headers["x-besprited-kind"];
      const length = Number(req.headers["content-length"]);
      if (!mountKey || key !== mountKey || req.headers.origin !== originUrl ||
          (kind !== "save" && kind !== "save-copy")) {
        res.writeHead(403).end();
        return;
      }
      if (!Number.isSafeInteger(length) || length < 128 || length > 512 * 1024 * 1024) {
        res.writeHead(413).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("error", () => res.destroy());
      req.on("end", () => {
        const bytes = Buffer.concat(chunks);
        if (key !== mountKey || (conversionRequired && kind !== "save-copy") ||
            bytes.length !== length || bytes.readUInt32LE(0) !== length ||
            bytes.readUInt16LE(4) !== 0xa5e0) {
          res.writeHead(409).end();
          return;
        }
        const dest = kind === "save-copy" ? currentCopyOutputPath : currentOutputPath;
        void checkpoints.publish(
          dest,
          bytes,
          () => key === mountKey && (!conversionRequired || kind === "save-copy"),
          () => {
            if (!previousCheckpoint || !sameCheckpoint(previousCheckpoint, bytes)) revision += 1;
            previousCheckpoint = bytes;
            lastSaveKind = kind;
            lastSavedPath = dest;
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ revision }));
          }
        ).then((published) => {
          if (!published) res.writeHead(409).end();
        }).catch(() => res.writeHead(500).end());
      });
      return;
    }
    if (reqUrl.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(hostHtml);
      return;
    }
    if (reqUrl.pathname === "/__besprited_host_bridge.js") {
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      res.end(wrappedBridgeJs);
      return;
    }
    const baseName = reqUrl.pathname.slice(1);
    if (!/^besprited\.(html|js|wasm|data)$/.test(baseName)) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const fullPath = path.join(bespritedDir, baseName);
    if (!fs.existsSync(fullPath)) {
      res.statusCode = 404;
      res.end("Missing bundle asset");
      return;
    }
    res.setHeader(
      "Content-Type",
      MIME_BY_EXT[path.extname(baseName)] || "application/octet-stream"
    );
    fs.createReadStream(fullPath).pipe(res);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : options.port ?? 0;
  const originUrl = `http://127.0.0.1:${actualPort}`;

  const headless = options.headless ?? true;
  const defaultChrome = "/usr/bin/google-chrome";
  const executablePath =
    options.executablePath ||
    process.env.CHROMIUM ||
    (fs.existsSync(defaultChrome) ? defaultChrome : undefined);

  const resolvedViewport =
    options.viewport !== undefined
      ? options.viewport
      : headless
        ? { width: 1280, height: 800 }
        : null;

  const launchArgs = ["--disable-dev-shm-usage", "--enable-unsafe-swiftshader"];
  if (headless) {
    launchArgs.push("--use-gl=angle", "--use-angle=swiftshader");
  } else {
    launchArgs.push("--ignore-gpu-blocklist", "--enable-gpu-rasterization");
    if (options.maximized) {
      launchArgs.push("--start-maximized");
    } else if (options.windowSize) {
      launchArgs.push(`--window-size=${options.windowSize.width},${options.windowSize.height}`);
    } else if (resolvedViewport) {
      launchArgs.push(`--window-size=${resolvedViewport.width + 70},${resolvedViewport.height + 130}`);
    }
    if (resolvedViewport === null && options.deviceScaleFactor && options.deviceScaleFactor > 0) {
      launchArgs.push(`--force-device-scale-factor=${options.deviceScaleFactor}`);
    }
  }

  let browser: import("playwright-core").Browser | undefined;
  let socketServer: net.Server | undefined;

  try {
    browser = await chromium.launch({
      headless,
      ...(executablePath ? { executablePath } : {}),
      args: launchArgs,
    });
    const page = await browser.newPage({
      viewport: resolvedViewport,
      ...(resolvedViewport !== null && options.deviceScaleFactor && options.deviceScaleFactor > 0
        ? { deviceScaleFactor: options.deviceScaleFactor }
        : {}),
    });

    await page.exposeFunction("__bespritedOnConversion", () => {
      conversionRequired = true;
    });

    await page.goto(originUrl, { waitUntil: "domcontentloaded" });

    const mirrorCapture = (pngBase64: string) => {
      if (!options.captureMirrorPath || !pngBase64) return;
      atomicWriteFileSync(
        path.resolve(options.captureMirrorPath),
        Buffer.from(pngBase64, "base64")
      );
    };

    const mountDocument = async (
      filePath: string,
      outputPath?: string,
      copyOutputPath?: string
    ): Promise<BespritedHostStatus> => {
      await checkpoints.drain();
      const resolvedInput = path.resolve(filePath);
      const bytes = fs.readFileSync(resolvedInput);
      if (bytes.byteLength < 128 || bytes.readUInt16LE(4) !== 0xa5e0) {
        throw new Error(`Expected a valid .ase/.aseprite file at ${resolvedInput}`);
      }
      previousCheckpoint = undefined;
      mountId = randomBytes(16).toString("hex");
      mountKey = randomBytes(32).toString("hex");
      currentFilePath = resolvedInput;
      currentOutputPath = path.resolve(outputPath ?? resolvedInput);
      currentCopyOutputPath = path.resolve(
        copyOutputPath ??
          (currentOutputPath === currentFilePath
            ? deriveConvertedCopyPath(currentOutputPath)
            : currentOutputPath)
      );
      conversionRequired = false;
      lastSaveKind = undefined;
      lastSavedPath = undefined;

      paintV4 = await page.evaluate(
        ([b64, timeoutMs, key]) =>
          (
            window as unknown as {
              __mountBespritedDocument: (b: string, t: number, k: string) => Promise<boolean>;
            }
          ).__mountBespritedDocument(b64 as string, timeoutMs as number, key as string),
        [bytes.toString("base64"), operationTimeoutMs, mountKey]
      );
      gzipPaint = paintV4 && await page.evaluate(() => typeof DecompressionStream === "function");

      // Wait deterministically until Besprited's UI thread activates /tmp/project.aseprite
      // and finishes its 5-tick (~100 ms) Tabs::ANI_ADDING_TAB slide-in animation.
      let lastErr: unknown;
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          await page.evaluate(() =>
            (
              window as unknown as {
                __runBespritedOperation: (
                  a: EditorAction
                ) => Promise<{ png: string; revision?: number }>;
              }
            ).__runBespritedOperation({ action: "capture" })
          );
          await page.waitForTimeout(150);
          const settledFrame = await page.evaluate(() =>
            (
              window as unknown as {
                __runBespritedOperation: (
                  a: EditorAction
                ) => Promise<{ png: string; revision?: number }>;
              }
            ).__runBespritedOperation({ action: "capture" })
          );
          mirrorCapture(settledFrame.png);
          return getStatus();
        } catch (err) {
          lastErr = err;
          await page.waitForTimeout(100);
        }
      }
      throw new Error(
        `Besprited UI thread did not activate document: ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`
      );
    };

    const getStatus = (): BespritedHostStatus => ({
      mountId,
      filePath: currentFilePath,
      outputPath: currentOutputPath,
      copyOutputPath: currentCopyOutputPath,
      ...(lastSavedPath ? { lastSavedPath } : {}),
      revision,
      ...(lastSaveKind ? { lastSaveKind } : {}),
      conversionRequired,
      url: originUrl,
      ...(options.socketPath ? { socketPath: path.resolve(options.socketPath) } : {}),
    });

    let opQueue: Promise<unknown> = Promise.resolve();
    const watchdog = createBespritedWatchdog({
      getPage: () => page,
      watchdogOutputDir: options.watchdogOutputDir,
      onStall: options.onWatchdogStall,
    });

    const evaluateOperationWithWatchdog = async (
      validated: EditorAction,
      source: "host" | "socket" = "host"
    ) => {
      const rpcId = watchdog.beginRpc(validated.action, source);
      let nodeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const payload = hostPayload(validated, paintV4, gzipPaint);
        const runSingleAttempt = () =>
          Promise.race([
            page.evaluate(runHostOperation, payload),
            new Promise<never>((_, reject) => {
              nodeTimer = setTimeout(() => {
                reject(
                  new Error(
                    `__NODE_WATCHDOG_TIMEOUT__:Besprited operation '${validated.action}' timed out after ${operationTimeoutMs}ms`
                  )
                );
              }, operationTimeoutMs + 250);
            }),
          ]).finally(() => {
            if (nodeTimer) clearTimeout(nodeTimer);
          });

        let res: {
          png: string;
          rawBase64?: string;
          data?: Record<string, unknown>;
          revision?: number;
        };
        if (validated.action === "save") {
          const retryDeadline = Date.now() + Math.min(1500, Math.max(200, operationTimeoutMs - 200));
          for (;;) {
            try {
              res = await runSingleAttempt();
              break;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (
                msg.includes("interactive brush stroke is in progress") &&
                Date.now() + 50 < retryDeadline
              ) {
                await new Promise((r) => setTimeout(r, 50));
                continue;
              }
              throw err;
            }
          }
        } else {
          res = await runSingleAttempt();
        }

        watchdog.endRpc(rpcId, true);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes("__NODE_WATCHDOG_TIMEOUT__") ||
          msg.includes("Besprited operation timed out") ||
          msg.includes("Besprited editor operation timed out")
        ) {
          const cleanReason = msg.replace("__NODE_WATCHDOG_TIMEOUT__:", "");
          const report = await watchdog.captureStallReport(cleanReason);
          watchdog.endRpc(rpcId, false, `[${report.classification}] ${cleanReason}`);
          throw new BespritedWatchdogStallError(report);
        }
        watchdog.endRpc(rpcId, false, msg);
        throw err;
      }
    };

    const executeOperationWithSource = (
      action: EditorAction,
      source: "host" | "socket" = "host"
    ) => {
      const validated = parseEditorAction(action);
      const task = opQueue.then(async () => {
        // A manual save can arrive independently of the MCP operation queue.
        // Observe its revision before evaluating a preview or guarded edit.
        await checkpoints.drain();
        if (validated.action === "paint" && validated.expectedMount !== undefined && validated.expectedMount !== mountId)
          throw new Error("Stale preview for a different document mount.");
        if (
          "expectedRevision" in validated &&
          validated.expectedRevision !== undefined &&
          validated.expectedRevision !== revision
        ) {
          throw new Error(
            `Stale revision: expected revision ${validated.expectedRevision}, but current revision is ${revision}.`
          );
        }
        if ("minimumRevision" in validated && validated.minimumRevision !== undefined &&
            revision < validated.minimumRevision)
          throw new Error("Minimum revision unavailable");
        const res = await evaluateOperationWithWatchdog(validated, source);
        mirrorCapture(res.png);
        return {
          png: res.png,
          ...(validated.action === "inspect-document" ? { mountId } : {}),
          ...(res.rawBase64 !== undefined ? { rawBase64: res.rawBase64 } : {}),
          ...(res.data ? { data: res.data } : {}),
          revision: res.revision ?? revision,
          ...(lastSaveKind ? { saveKind: lastSaveKind } : {}),
          outputPath: lastSavedPath ?? currentOutputPath,
          filePath: currentFilePath,
        };
      });
      opQueue = task.catch(() => undefined);
      return task;
    };

    const queuedOpen: typeof mountDocument = (...paths) => {
      const opening = opQueue.then(() => mountDocument(...paths));
      opQueue = opening.catch(() => undefined);
      return opening;
    };

    const executeOperation = (action: EditorAction) => executeOperationWithSource(action, "host");

    await mountDocument(currentFilePath, currentOutputPath, options.copyOutputPath);
    await watchdog.arm();

    let periodicWatchdogTimer: ReturnType<typeof setInterval> | undefined;
    if (options.periodicWatchdogIntervalMs && options.periodicWatchdogIntervalMs > 0) {
      periodicWatchdogTimer = setInterval(() => {
        void watchdog.checkHealth(Math.min(3000, operationTimeoutMs)).catch(() => undefined);
      }, options.periodicWatchdogIntervalMs);
      periodicWatchdogTimer.unref?.();
    }

    if (options.socketPath) {
      const resolvedSocket = path.resolve(options.socketPath);
      fs.mkdirSync(path.dirname(resolvedSocket), { recursive: true });
      fs.rmSync(resolvedSocket, { force: true });

      const reviews = new PatchReviews({
        getStatus: () => ({ ...getStatus() }),
        executeOperation: action => executeOperationWithSource(action, "socket"),
      });
      socketServer = net.createServer((conn) => {
        let buf = "";
        conn.on("error", () => undefined);
        conn.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          void (async () => {
            try {
              const req = JSON.parse(line) as Record<string, unknown>;
              if (req.action === "patch-review") {
                if (req.method !== "preview" && req.method !== "apply") throw Error("Unknown review operation.");
                if (!req.args || typeof req.args !== "object" || Array.isArray(req.args))
                  throw Error("Expected patch arguments.");
                const result = await reviews[req.method](req.args as Record<string, unknown>);
                conn.end(JSON.stringify(result) + "\n");
                return;
              }
              if (req.action === "status") {
                conn.end(JSON.stringify({ status: getStatus() }) + "\n");
                return;
              }
              if (req.action === "health") {
                const probeTimeoutMs =
                  typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? req.timeoutMs : 2500;
                const health = await watchdog.checkHealth(probeTimeoutMs);
                conn.end(JSON.stringify({ health }) + "\n");
                return;
              }
              if (req.action === "open") {
                if (typeof req.filePath !== "string" || !req.filePath) {
                  throw new Error("open requires filePath");
                }
                const mountRpc = watchdog.beginRpc("open", "mount");
                try {
                  const status = await queuedOpen(
                    req.filePath,
                    typeof req.outputPath === "string" ? req.outputPath : undefined,
                    typeof req.copyOutputPath === "string" ? req.copyOutputPath : undefined
                  );
                  watchdog.endRpc(mountRpc, true);
                  conn.end(JSON.stringify({ status }) + "\n");
                } catch (err) {
                  watchdog.endRpc(
                    mountRpc,
                    false,
                    err instanceof Error ? err.message : String(err)
                  );
                  throw err;
                }
                return;
              }
              const parsed = parseEditorAction(req);
              const result = await executeOperationWithSource(parsed, "socket");
              conn.end(JSON.stringify(result) + "\n");
            } catch (err) {
              conn.end(
                JSON.stringify({
                  error: err instanceof Error ? err.message : String(err),
                  ...(err instanceof BespritedWatchdogStallError
                    ? { watchdogReport: err.report }
                    : {}),
                }) + "\n"
              );
            }
          })();
        });
      });

      await new Promise<void>((resolve, reject) => {
        socketServer!.once("error", reject);
        socketServer!.listen(resolvedSocket, () => resolve());
      });
    }

    let isClosed = false;
    return {
      executeOperation,
      openFile: queuedOpen,
      getStatus,
      getHealth: (probeTimeoutMs?: number) => watchdog.checkHealth(probeTimeoutMs),
      captureWatchdogReport: (reason = "manual") => watchdog.captureStallReport(reason),
      async close() {
        if (isClosed) return;
        isClosed = true;
        if (periodicWatchdogTimer) clearInterval(periodicWatchdogTimer);
        await watchdog.disarm();
        if (socketServer) {
          await new Promise<void>((resolve) => socketServer!.close(() => resolve()));
          if (options.socketPath) {
            fs.rmSync(path.resolve(options.socketPath), { force: true });
          }
        }
        if (browser) {
          await browser.close().catch(() => undefined);
        }
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await checkpoints.drain();
      },
      getPage: () => page,
    };
  } catch (err) {
    if (socketServer) {
      socketServer.close();
      if (options.socketPath) {
        fs.rmSync(path.resolve(options.socketPath), { force: true });
      }
    }
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    httpServer.close();
    throw err;
  }
}

export async function callBespritedUnixSocket(
  socketPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 30_000
): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const client = net.createConnection(path.resolve(socketPath));
    let buffer = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Besprited socket call timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    client.on("error", (err) => {
      finish(() => reject(err));
    });

    client.on("connect", () => {
      client.write(JSON.stringify(payload) + "\n");
    });

    client.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        finish(() => {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (typeof parsed.error === "string") {
              reject(new Error(parsed.error));
            } else {
              resolve(parsed);
            }
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      }
    });
  });
}
