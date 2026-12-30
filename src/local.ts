import { requestTrace } from "./telemetry";
import { request } from "node:http";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import path from "node:path";
import { createDocumentBackend } from "./document-backend";
import type { BespritedMcpBackend } from "./mcp";

interface Ticket {
  readOnly: boolean;
  origin: string;
  document: string;
  token: string;
}

export function localBackend(web = process.env.BESPRITED_DIR): BespritedMcpBackend {
  const root = path.resolve(process.env.BESPRITED_ROOT || path.join(__dirname, "../../Besprited"));
  const runtime = path.resolve(__dirname, "../.local-runtime");
  const installed = path.join(runtime, "besprited-document-server");
  const worker = path.resolve(
    process.env.BESPRITED_WORKER ||
      (existsSync(installed)
        ? installed
        : path.join(root, "build-native/bin/besprited-document-server")),
  );
  const bundle = (web ? [web] : [path.join(runtime, "web"), path.join(root, "build/web/bin")]).find(
    (p) =>
      ["html", "js", "wasm", "data"].every((ext) => existsSync(path.join(p, "besprited." + ext))),
  );
  const socketPath = process.env.BESPRITED_CONTROL ||
    (process.env.XDG_RUNTIME_DIR && path.join(process.env.XDG_RUNTIME_DIR, "besprited/control.sock"));
  const actor = "mcp-" + randomUUID();
  let current: { document: string; peer: BespritedMcpBackend; file: string; origin: string } | undefined;

  async function ticket(
    file: string,
    frontend: boolean,
    size?: { width: number; height: number },
    readOnly = false,
  ): Promise<Ticket> {
    const launcher = path.join(root, "server/managed.py");
    await access(launcher).catch(() => {
      throw new Error("Set BESPRITED_ROOT to the Besprited checkout containing server/managed.py");
    });
    await access(worker, constants.X_OK).catch(() => {
      throw new Error("Build besprited-document-server or set BESPRITED_WORKER to its executable");
    });
    return new Promise((resolve, reject) => {
      const trace = requestTrace();
      const child = execFile(
        process.env.BESPRITED_PYTHON || "python3",
        ["-B", launcher],
        { timeout: 15000 },
        (err, out, stderr) => {
          if (err) return reject(new Error(stderr.trim().split("\n").at(-1) || err.message));
          try {
            const result = JSON.parse(out);
            trace?.collect(result);
            if (readOnly && result.readOnly !== true)
              return reject(new Error("This document launcher does not support read-only access."));
            resolve(result);
          } catch {
            reject(new Error("Invalid document launcher response"));
          }
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(
        JSON.stringify({
          file,
          _otel: trace?.carrier,
          worker,
          bundle: bundle && path.resolve(bundle),
          bridge: path.join(__dirname, "browser.js"),
          actor: frontend ? "browser-" + randomUUID() : actor,
          frontend,
          readOnly,
          ...size,
        }),
      );
    });
  }

  function target() {
    if (!current) throw new Error("Call besprited_open or besprited_create first");
    return current;
  }

  async function mount(filePath: string, size?: { width: number; height: number }) {
    const file = path.resolve(filePath);
    const { origin, document, token } = await ticket(file, false, size);
    const peer = await createDocumentBackend({
      url: origin.replace(/^http/, "ws") + "/documents",
      document,
      token,
    });
    try {
      const status = await peer.getStatus!();
      const canonical = await realpath(file);
      const previous = current;
      current = { peer, file: canonical, origin, document };
      await previous?.peer.close?.();
      return { open: true, filePath: canonical, backend: origin, ...status };
    } catch (e) {
      await peer.close?.();
      throw e;
    }
  }

  return {
    openFile(file, output, copy) {
      if ((output && path.resolve(output) !== path.resolve(file)) || copy)
        throw new Error(
          "Shared files save in place. Open a private copy or use --playwright for separate output paths.",
        );
      return mount(file);
    },
    createFile(file, width, height) {
      return mount(file, { width, height });
    },
    frontend: socketPath && existsSync(socketPath) ? async (frontend, action, readOnly) => {
      const trace = requestTrace();
      const body: Record<string, unknown> = { frontend, action, _otel: trace?.carrier };
      if (action !== "disconnect") {
        const { file, origin, document } = target();
        body.document = document;
        if (action === "show") {
          const grant = await ticket(file, true, undefined, readOnly);
          if (grant.origin !== origin || grant.document !== document)
            throw new Error("Document service changed. Reopen the file first.");
          Object.assign(body, grant, { name: path.basename(file) });
        }
      }
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = request({
          socketPath, method: "POST", path: "/control",
          headers: { "Content-Type": "application/json" },
        }, res => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", chunk => { text += chunk; });
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode !== 200) return reject(new Error(text || "Screen unavailable"));
            try {
              const result = JSON.parse(text);
              trace?.collect(result);
              resolve(result);
            } catch {
              reject(new Error("Invalid frontend response"));
            }
          });
        });
        req.on("error", reject);
        req.setTimeout(5000, () => req.destroy(new Error("Frontend timed out")));
        req.end(JSON.stringify(body));
      });
    } : undefined,
    async openBrowser(launch, readOnly) {
      const { file, origin } = target();
      const t = await ticket(file, true, undefined, readOnly);
      if (t.origin !== origin)
        throw new Error("Document service restarted. Reopen the file first.");
      const url = new URL("/local", origin);
      url.hash = new URLSearchParams({
        document: t.document,
        name: path.basename(file),
        token: t.token,
      }).toString();
      const joinUrl = url.href;
      let launchRequested = false;
      if (launch && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
        launchRequested = await new Promise<boolean>((resolve) => {
          const proc = spawn("xdg-open", [joinUrl], { stdio: "ignore", detached: true });
          proc.once("error", () => resolve(false));
          proc.once("spawn", () => {
            proc.unref();
            resolve(true);
          });
        });
      }
      return { joinUrl, launchRequested, backend: origin, document: t.document };
    },
    async importLayer(request) {
      const { peer } = target();
      if (!peer.importLayer) throw Error("Import requires edit permission");
      return peer.importLayer(request);
    },
    async runLua(request) {
      const { peer } = target();
      if (!peer.runLua) throw Error("Lua requires a v0.6 runtime and script permission");
      return peer.runLua(request);
    },
    async exportDocument(options) {
      const { peer } = target();
      if (!peer.exportDocument) throw Error("Export requires export permission");
      return peer.exportDocument(options);
    },
    async exportSheet(options) {
      const { peer } = target();
      if (!peer.exportSheet) throw Error("Sprite-sheet export requires export permission");
      return peer.exportSheet(options);
    },
    async connectWidget(options) {
      const readOnly = options?.readOnly === true;
      const { file, origin, document } = target();
      const t = await ticket(file, true, undefined, readOnly);
      if (t.origin !== origin || t.document !== document)
        throw new Error("Document service restarted. Reopen the file first.");
      return {
        backend: origin,
        wsPath: "/documents" as const,
        document: t.document,
        token: t.token,
        name: path.basename(file),
        filePath: file,
        readOnly,
      };
    },
    async getStatus() {
      if (!current) return { open: false };
      const { file, peer, origin } = current;
      return { open: true, filePath: file, backend: origin, ...(await peer.getStatus!()) };
    },
    executeOperation(action) {
      return target().peer.executeOperation(action);
    },
    async close() {
      await current?.peer.close?.();
      current = undefined;
    },
  };
}
