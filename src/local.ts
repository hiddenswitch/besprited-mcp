import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import path from "node:path";
import { createDocumentBackend } from "./document-backend";
import type { BespritedMcpBackend } from "./mcp";

interface Ticket {
  origin: string;
  document: string;
  token: string;
}

export function localBackend(web?: string): BespritedMcpBackend {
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
  const actor = "mcp-" + randomUUID();
  let current: { peer: BespritedMcpBackend; file: string; origin: string } | undefined;

  async function ticket(
    file: string,
    frontend: boolean,
    size?: { width: number; height: number },
  ): Promise<Ticket> {
    const launcher = path.join(root, "server/managed.py");
    await access(launcher).catch(() => {
      throw new Error("Set BESPRITED_ROOT to the Besprited checkout containing server/managed.py");
    });
    await access(worker, constants.X_OK).catch(() => {
      throw new Error("Build besprited-document-server or set BESPRITED_WORKER to its executable");
    });
    return new Promise((resolve, reject) => {
      const child = execFile(
        process.env.BESPRITED_PYTHON || "python3",
        ["-B", launcher],
        { timeout: 15000 },
        (err, out, stderr) => {
          if (err) return reject(new Error(stderr.trim().split("\n").at(-1) || err.message));
          try {
            resolve(JSON.parse(out));
          } catch {
            reject(new Error("Invalid document launcher response"));
          }
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(
        JSON.stringify({
          file,
          worker,
          bundle: bundle && path.resolve(bundle),
          bridge: path.join(__dirname, "browser.js"),
          actor: frontend ? "browser-" + randomUUID() : actor,
          frontend,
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
      current = { peer, file: canonical, origin };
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
    async openBrowser(launch) {
      const { file, origin } = target();
      const t = await ticket(file, true);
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
