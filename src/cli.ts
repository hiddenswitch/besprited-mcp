#!/usr/bin/env node
import { localBackend } from "./local";
import { createDocumentBackend } from "./document-backend";
import path from "node:path";
import {
  type BespritedMcpBackend,
  BespritedMcpServer,
  BespritedMcpStdioTransport,
  createSocketMcpBackend,
} from "./mcp";
import type { EditorAction } from "./operations";
import {
  type BespritedPlaywrightHost,
  launchBespritedPlaywrightHost,
} from "./playwright";
import { runStandaloneServerCli } from "./server-cli";

interface ParsedCliArgs {
  mode: "mcp" | "watch";
  filePath?: string;
  outputPath?: string;
  copyOutputPath?: string;
  socketPath?: string;
  mirrorPath?: string;
  bespritedDir?: string;
  headless: boolean;
  executablePath?: string;
  viewport?: { width: number; height: number } | null;
  windowSize?: { width: number; height: number };
  maximized?: boolean;
  deviceScaleFactor?: number;
}

export function parseDimensionsFlag(raw: string | undefined, flagName: string): { width: number; height: number } {
  const match = /^(\d+)x(\d+)$/i.exec((raw ?? "").trim());
  if (!match) {
    throw new Error(`Expected ${flagName} as <WIDTH>x<HEIGHT> (e.g. 1600x900), got '${raw ?? ""}'`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 200 || height < 200 || width > 16384 || height > 16384) {
    throw new Error(`${flagName} dimensions out of range: ${width}x${height}`);
  }
  return { width, height };
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const args = [...argv];
  let mode: "mcp" | "watch" = "mcp";
  if (args[0] === "watch" || args[0] === "mcp") {
    mode = args.shift() as "mcp" | "watch";
  }

  let filePath = process.env.BESPRITED_FILE;
  let outputPath = process.env.BESPRITED_OUT;
  let copyOutputPath = process.env.BESPRITED_COPY_OUT;
  let socketPath = process.env.BESPRITED_SOCKET;
  let mirrorPath = process.env.BESPRITED_MIRROR;
  let bespritedDir = process.env.BESPRITED_DIR;
  let executablePath = process.env.CHROMIUM;
  let headless = mode === "mcp" ? process.env.BESPRITED_HEADED !== "1" : false;
  let viewport: { width: number; height: number } | null | undefined =
    process.env.BESPRITED_VIEWPORT
      ? process.env.BESPRITED_VIEWPORT.toLowerCase() === "native"
        ? null
        : parseDimensionsFlag(process.env.BESPRITED_VIEWPORT, "BESPRITED_VIEWPORT")
      : undefined;
  let windowSize: { width: number; height: number } | undefined =
    process.env.BESPRITED_WINDOW_SIZE
      ? parseDimensionsFlag(process.env.BESPRITED_WINDOW_SIZE, "BESPRITED_WINDOW_SIZE")
      : undefined;
  let maximized = process.env.BESPRITED_MAXIMIZE === "1";
  let deviceScaleFactor = process.env.BESPRITED_DPR ? Number(process.env.BESPRITED_DPR) : undefined;

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--file" || flag === "-f") filePath = args[++i];
    else if (flag === "--out" || flag === "-o") outputPath = args[++i];
    else if (flag === "--copy-out") copyOutputPath = args[++i];
    else if (flag === "--socket" || flag === "-s") socketPath = args[++i];
    else if (flag === "--mirror") mirrorPath = args[++i];
    else if (flag === "--besprited-dir") bespritedDir = args[++i];
    else if (flag === "--chromium") executablePath = args[++i];
    else if (flag === "--headless") headless = true;
    else if (flag === "--headed") headless = false;
    else if (flag === "--native-viewport") viewport = null;
    else if (flag === "--viewport") {
      const val = args[++i];
      viewport = val?.toLowerCase() === "native" ? null : parseDimensionsFlag(val, "--viewport");
    } else if (flag === "--window-size") {
      windowSize = parseDimensionsFlag(args[++i], "--window-size");
    } else if (flag === "--maximize") {
      maximized = true;
    } else if (flag === "--dpr" || flag === "--device-scale-factor") {
      deviceScaleFactor = Number(args[++i]);
    }
  }

  return {
    mode,
    filePath,
    outputPath,
    copyOutputPath,
    socketPath,
    mirrorPath,
    bespritedDir,
    headless,
    executablePath,
    ...(viewport !== undefined ? { viewport } : {}),
    ...(windowSize !== undefined ? { windowSize } : {}),
    ...(maximized ? { maximized } : {}),
    ...(deviceScaleFactor && Number.isFinite(deviceScaleFactor) && deviceScaleFactor > 0
      ? { deviceScaleFactor }
      : {}),
  };
}

async function runWatchDaemon(opts: ParsedCliArgs): Promise<void> {
  if (!opts.filePath) {
    throw new Error("besprited-mcp watch requires --file <path.aseprite>");
  }
  const socketPath = opts.socketPath ?? path.resolve("bridge.sock");
  const host = await launchBespritedPlaywrightHost({
    filePath: opts.filePath,
    outputPath: opts.outputPath,
    copyOutputPath: opts.copyOutputPath,
    socketPath,
    captureMirrorPath: opts.mirrorPath,
    bespritedDir: opts.bespritedDir,
    headless: opts.headless,
    executablePath: opts.executablePath,
    ...(opts.viewport !== undefined ? { viewport: opts.viewport } : {}),
    ...(opts.windowSize !== undefined ? { windowSize: opts.windowSize } : {}),
    ...(opts.maximized ? { maximized: opts.maximized } : {}),
    ...(opts.deviceScaleFactor !== undefined ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
  });

  console.error(
    `[besprited-mcp] Live Besprited watch daemon ready on socket ${socketPath} (${opts.filePath})`
  );

  const shutdown = async () => {
    await host.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function createManagedPlaywrightBackend(opts: ParsedCliArgs): BespritedMcpBackend {
  let host: BespritedPlaywrightHost | null = null;
  let pendingLaunch: Promise<BespritedPlaywrightHost> | null = null;

  const ensureHost = async (
    filePath?: string,
    outputPath?: string,
    copyOutputPath?: string
  ): Promise<BespritedPlaywrightHost> => {
    if (host) {
      if (filePath) {
        await host.openFile(filePath, outputPath, copyOutputPath);
      }
      return host;
    }
    if (pendingLaunch) return pendingLaunch;
    const targetFile = filePath ?? opts.filePath;
    if (!targetFile) {
      throw new Error(
        "No .ase/.aseprite document is open. Call besprited_open with filePath or pass --file / BESPRITED_FILE."
      );
    }
    pendingLaunch = launchBespritedPlaywrightHost({
      filePath: targetFile,
      outputPath: outputPath ?? opts.outputPath,
      copyOutputPath: copyOutputPath ?? opts.copyOutputPath,
      captureMirrorPath: opts.mirrorPath,
      bespritedDir: opts.bespritedDir,
      headless: opts.headless,
      executablePath: opts.executablePath,
      ...(opts.viewport !== undefined ? { viewport: opts.viewport } : {}),
      ...(opts.windowSize !== undefined ? { windowSize: opts.windowSize } : {}),
      ...(opts.maximized ? { maximized: opts.maximized } : {}),
      ...(opts.deviceScaleFactor !== undefined ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
    }).then((launched) => {
      host = launched;
      pendingLaunch = null;
      return launched;
    });
    return pendingLaunch;
  };

  return {
    async executeOperation(action: EditorAction) {
      const active = await ensureHost();
      return active.executeOperation(action);
    },
    async openFile(filePath: string, outputPath?: string, copyOutputPath?: string) {
      const active = await ensureHost(filePath, outputPath, copyOutputPath);
      return active.getStatus() as unknown as Record<string, unknown>;
    },
    async getStatus() {
      if (!host) return { open: false, configuredFilePath: opts.filePath ?? null };
      return { open: true, ...host.getStatus() };
    },
    async close() {
      if (host) {
        await host.close();
        host = null;
      }
    },
  };
}

async function runMcpStdio(opts: ParsedCliArgs): Promise<void> {
  const legacy = process.argv.includes("--playwright") || process.argv.includes("--headed") ||
    process.argv.includes("--headless") || !!opts.outputPath || !!opts.copyOutputPath ||
    process.env.BESPRITED_HEADED === "1";
  const backend = process.env.BESPRITED_DOCUMENT_URL
    ? await createDocumentBackend({
        url: process.env.BESPRITED_DOCUMENT_URL,
        document: process.env.BESPRITED_DOCUMENT_ID ?? "",
        token: process.env.BESPRITED_DOCUMENT_TOKEN ?? "",
      })
    : opts.socketPath
    ? createSocketMcpBackend(opts.socketPath, { captureMirrorPath: opts.mirrorPath })
    : legacy ? createManagedPlaywrightBackend(opts) : localBackend(opts.bespritedDir);
  if (backend.createFile && opts.filePath) await backend.openFile!(opts.filePath);

  const server = new BespritedMcpServer({
    backend,
    captureMirrorPath: opts.mirrorPath,
  });
  const transport = new BespritedMcpStdioTransport({ server });
  transport.start();

  const cleanup = async () => {
    await transport.close();
    await backend.close?.();
    process.stdin.pause();
    process.exitCode = 0;
  };
  process.stdin.on("end", () => void cleanup());
  process.on("SIGINT", () => void cleanup());
  process.on("SIGTERM", () => void cleanup());
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "serve") {
    await runStandaloneServerCli(rawArgs.slice(1));
    return;
  }
  const opts = parseCliArgs(rawArgs);
  if (opts.mode === "watch") {
    await runWatchDaemon(opts);
  } else {
    await runMcpStdio(opts);
  }
}

if (typeof require !== "undefined" && require.main === module) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
