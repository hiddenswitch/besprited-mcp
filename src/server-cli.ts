#!/usr/bin/env node
import path from "node:path";
import { createBespritedServer, type BespritedCoepPolicy } from "./server";

export async function runStandaloneServerCli(
  argv: string[],
  options: { registerSignalHandlers?: boolean } = {}
): Promise<{
  server: ReturnType<typeof createBespritedServer>;
  handle: Awaited<ReturnType<ReturnType<typeof createBespritedServer>["listen"]>>;
} | null> {
  let host = process.env.BESPRITED_HOST || "127.0.0.1";
  let port = Number(process.env.BESPRITED_PORT || "18792");
  let wsPath = process.env.BESPRITED_WS_PATH || "/documents";
  let assetPrefix = process.env.BESPRITED_ASSET_PREFIX || "/static/besprited";
  let sessionPath = process.env.BESPRITED_SESSION_PATH || "/api/besprited/session";
  let webDir = process.env.BESPRITED_DIR;
  let bespritedRoot = process.env.BESPRITED_ROOT;
  let workerPath = process.env.BESPRITED_WORKER;
  let coep: BespritedCoepPolicy =
    process.env.BESPRITED_COEP === "require-corp" ? "require-corp" : "credentialless";
  let jsonOutput = false;
  const documents: Record<string, string> = {};

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--host") host = argv[++i];
    else if (flag === "--port" || flag === "-p") port = Number(argv[++i]);
    else if (flag === "--ws-path") wsPath = argv[++i];
    else if (flag === "--asset-prefix") assetPrefix = argv[++i];
    else if (flag === "--session-path") sessionPath = argv[++i];
    else if (flag === "--web-dir" || flag === "--besprited-dir") webDir = argv[++i];
    else if (flag === "--besprited-root") bespritedRoot = argv[++i];
    else if (flag === "--worker") workerPath = argv[++i];
    else if (flag === "--coep") {
      const v = argv[++i];
      if (v !== "credentialless" && v !== "require-corp") {
        throw new Error(`Invalid --coep value '${v}' (use credentialless or require-corp)`);
      }
      coep = v;
    } else if (flag === "--file" || flag === "-f") {
      const spec = argv[++i] || "";
      const eq = spec.indexOf("=");
      if (eq > 0) {
        documents[spec.slice(0, eq)] = path.resolve(spec.slice(eq + 1));
      } else if (spec) {
        const resolved = path.resolve(spec);
        documents[path.basename(resolved, path.extname(resolved))] = resolved;
      }
    } else if (flag === "--json") {
      jsonOutput = true;
    } else if (flag === "--help" || flag === "-h") {
      console.log(
        [
          "Usage: besprited-server [options]",
          "",
          "Options:",
          "  --host <addr>           Bind address (default: 127.0.0.1)",
          "  --port, -p <port>       TCP port (default: 18792, 0 for ephemeral)",
          "  --file, -f [id=]<path>  Pre-open an .ase/.aseprite document (repeatable)",
          "  --ws-path <path>        WebSocket endpoint path (default: /documents)",
          "  --asset-prefix <path>   Static WASM bundle prefix (default: /static/besprited)",
          "  --session-path <path>   Session/grant API path (default: /api/besprited/session)",
          "  --web-dir <dir>         Directory containing besprited.{html,js,wasm,data}",
          "  --besprited-root <dir>  Besprited checkout/runtime containing server/managed.py",
          "  --worker <path>         Path to native besprited-document-server binary",
          "  --coep <policy>         credentialless (default) or require-corp",
          "  --json                  Print startup metadata as JSON to stdout",
        ].join("\n")
      );
      return null;
    }
  }

  const bespritedServer = createBespritedServer({
    webDir,
    bespritedRoot,
    workerPath,
    wsPath,
    assetPrefix,
    sessionPath,
    coep,
    documents,
    allowHttpDocumentOpen: true,
  });

  const handle = await bespritedServer.listen({ host, port });
  if (jsonOutput) {
    console.log(
      JSON.stringify({
        origin: handle.origin,
        wsUrl: handle.wsUrl,
        assetPrefix: bespritedServer.assetPrefix,
        sessionPath: bespritedServer.sessionPath,
        documents: handle.documents,
      })
    );
  } else {
    console.error(`[besprited-server] Listening on ${handle.origin}`);
    console.error(`[besprited-server] WebSocket: ${handle.wsUrl}`);
    console.error(`[besprited-server] Assets:    ${handle.origin}${bespritedServer.assetPrefix}/besprited.html`);
    console.error(`[besprited-server] Sessions:  ${handle.origin}${bespritedServer.sessionPath}`);
    for (const [alias, doc] of Object.entries(handle.documents)) {
      console.error(`[besprited-server] Document '${alias}': id=${doc.document} wsPath=${doc.wsPath}`);
    }
  }

  if (options.registerSignalHandlers !== false) {
    const shutdown = async () => {
      await handle.close();
      await bespritedServer.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  }
  return { server: bespritedServer, handle };
}

if (require.main === module) {
  void runStandaloneServerCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
