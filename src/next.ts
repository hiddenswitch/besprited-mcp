import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  createBespritedServer,
  type BespritedCoepPolicy,
  type BespritedDocumentServer,
  type BespritedServerOptions,
} from "./server";

export interface WithBespritedOptions {
  /** Routes that host a Besprited iframe and require Cross-Origin Isolation. */
  routes?: string[];
  /** Asset prefix serving besprited.{html,js,wasm,data} (default: "/static/besprited"). */
  assetPrefix?: string;
  /** Cross-Origin-Embedder-Policy value (default: "credentialless"). */
  coep?: BespritedCoepPolicy;
}

export interface NextHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

export interface NextConfigLike {
  headers?: () => Promise<NextHeaderRule[]> | NextHeaderRule[];
  serverExternalPackages?: string[];
  [key: string]: unknown;
}

/**
 * Wraps a Next.js config to add COOP/COEP isolation headers for Besprited
 * routes and static assets, and marks `@hiddenswitch/besprited-mcp` as a
 * server-external package so Node child-process/socket helpers stay unbundled.
 */
export function withBesprited<T extends NextConfigLike>(
  nextConfig: T,
  options: WithBespritedOptions = {}
): T {
  const coep = options.coep ?? "credentialless";
  const assetPrefix = (options.assetPrefix ?? "/static/besprited").replace(/\/+$/, "");
  const routeSources = [
    `${assetPrefix}/:path*`,
    ...(options.routes ?? []),
  ];
  const isolation = [
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    { key: "Cross-Origin-Embedder-Policy", value: coep },
  ];

  const existingExternal = Array.isArray(nextConfig.serverExternalPackages)
    ? nextConfig.serverExternalPackages
    : [];
  const serverExternalPackages = existingExternal.includes("@hiddenswitch/besprited-mcp")
    ? existingExternal
    : [...existingExternal, "@hiddenswitch/besprited-mcp"];

  const previousHeaders = nextConfig.headers;
  return {
    ...nextConfig,
    serverExternalPackages,
    async headers() {
      const base = previousHeaders ? await previousHeaders() : [];
      return [
        ...base,
        ...routeSources.map((source) => ({
          source,
          headers: isolation,
        })),
      ];
    },
  };
}

export interface NextAssetHandlerOptions
  extends Pick<BespritedServerOptions, "webDir" | "bridgePath" | "bespritedRoot" | "coep" | "assetPrefix"> {
  server?: BespritedDocumentServer;
}

export interface NextPagesRequest extends IncomingMessage {
  query?: Record<string, string | string[] | undefined>;
}

export interface NextAssetHandler {
  /** Pages Router API handler (e.g. `pages/api/besprited/assets/[file].ts`). */
  (req: NextPagesRequest, res: ServerResponse): Promise<void>;
  /** App Router Route Handler (`export const GET = handler.appRoute`). */
  appRoute(
    request: Request,
    context?: { params?: Promise<{ file?: string | string[] }> | { file?: string | string[] } }
  ): Promise<Response>;
}

function extractFileName(raw: string | string[] | undefined, pathname: string): string {
  if (Array.isArray(raw) && raw.length > 0) return raw[raw.length - 1];
  if (typeof raw === "string" && raw) return raw;
  const segments = pathname.split("/").filter(Boolean);
  return segments[segments.length - 1] || "";
}

/**
 * Serves the pinned Besprited WASM editor files (`besprited.{html,js,wasm,data}`,
 * `browser.js`, `manifest.json`) directly from Next.js without copying into `public/`.
 */
export function createNextAssetHandler(options: NextAssetHandlerOptions = {}): NextAssetHandler {
  const srv = options.server ?? createBespritedServer(options);

  const pagesHandler = async (req: NextPagesRequest, res: ServerResponse): Promise<void> => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const fileName = extractFileName(req.query?.file, reqUrl.pathname);
    await srv.handleAssetRequest(req, res, fileName);
  };

  const appRoute = async (
    request: Request,
    context?: { params?: Promise<{ file?: string | string[] }> | { file?: string | string[] } }
  ): Promise<Response> => {
    const reqUrl = new URL(request.url);
    const params = context?.params ? await context.params : undefined;
    const fileName = extractFileName(params?.file, reqUrl.pathname);
    const payload = await srv.getAssetResponse(
      fileName,
      request.headers.get("if-none-match") ?? undefined
    );
    if (payload.status === 304) {
      return new Response(null, { status: 304, headers: payload.headers });
    }
    if (payload.status === 404 || !payload.body) {
      return new Response("Not Found", { status: 404, headers: payload.headers });
    }
    return new Response(new Uint8Array(payload.body), {
      status: 200,
      headers: payload.headers,
    });
  };

  return Object.assign(pagesHandler, { appRoute });
}

export interface NextSessionHandler {
  /** Pages Router API handler (`export default createNextSessionHandler(server)`). */
  (req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** App Router Route Handlers (`export const { GET, POST } = handler.appRoute`). */
  appRoute: {
    GET(request: Request): Promise<Response>;
    POST(request: Request): Promise<Response>;
  };
}

/**
 * Exposes the Besprited session/grant/ticket endpoint in Next.js Pages or App Router.
 */
export function createNextSessionHandler(
  server: BespritedDocumentServer,
  options: { authenticateWebRequest?: (request: Request) => Promise<string | null> | string | null } = {}
): NextSessionHandler {
  const pagesHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    await server.handleSessionRequest(req, res);
  };

  const handleWebRequest = async (request: Request): Promise<Response> => {
    const reqUrl = new URL(request.url);
    let userSub: string | undefined;
    if (options.authenticateWebRequest) {
      const authed = await options.authenticateWebRequest(request);
      if (!authed) return Response.json({ error: "Unauthorized" }, { status: 401 });
      userSub = authed;
    }

    if (request.method === "GET") {
      const sessionId = reqUrl.searchParams.get("session") || "";
      if (!sessionId) return Response.json({ error: "Missing session parameter" }, { status: 400 });
      const grant = await server.getGrant(sessionId);
      if (!grant) return Response.json({ error: "Session not found or expired" }, { status: 404 });
      if (grant.userSub && userSub !== grant.userSub) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const minted = await server.mintTicket(grant.id, userSub);
      return Response.json({ session: minted }, { status: 200 });
    }

    if (request.method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400 });
      }
      if (body.action === "revoke" && typeof body.sessionId === "string") {
        const grant = await server.getGrant(body.sessionId);
        if (grant && grant.userSub && userSub !== grant.userSub) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        await server.revokeGrant(body.sessionId);
        return Response.json({ revoked: true, sessionId: body.sessionId }, { status: 200 });
      }
      return Response.json({ error: "Unsupported session action" }, { status: 400 });
    }

    return Response.json({ error: "Method not allowed" }, { status: 405 });
  };

  return Object.assign(pagesHandler, {
    appRoute: {
      GET: handleWebRequest,
      POST: handleWebRequest,
    },
  });
}

const ATTACHED_KEY = Symbol.for("besprited.next.upgradeAttached");

/**
 * Idempotently attaches Besprited's WebSocket upgrade handler to a Node HTTP server
 * (compatible with both custom Next.js servers and `next dev` `req.socket.server`).
 */
export function attachBespritedUpgrade(
  httpServer: http.Server,
  bespritedServer: BespritedDocumentServer,
  options: { wsPath?: string } = {}
): () => void {
  const targetPath = (options.wsPath ?? bespritedServer.wsPath).replace(/\/+$/, "") || "/documents";
  const tagged = httpServer as unknown as Record<symbol, Map<string, () => void>>;
  let registry = tagged[ATTACHED_KEY];
  if (!registry) {
    registry = new Map();
    tagged[ATTACHED_KEY] = registry;
  }
  const existing = registry.get(targetPath);
  if (existing) existing();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname.replace(/\/+$/, "");
    if (pathname !== targetPath) return;
    void bespritedServer.handleUpgrade(req, socket, head);
  };

  httpServer.prependListener("upgrade", onUpgrade);
  const detach = () => {
    httpServer.off("upgrade", onUpgrade);
    if (registry?.get(targetPath) === detach) registry.delete(targetPath);
  };
  registry.set(targetPath, detach);
  return detach;
}

export interface NextAppLike {
  prepare(): Promise<void>;
  getRequestHandler(): (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  getUpgradeHandler?: () => (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void> | void;
  didWebSocketSetup?: boolean;
}

/**
 * Creates a production-ready custom Node HTTP server hosting a Next.js app
 * alongside a mounted Besprited document server (assets, session API, and WebSocket proxy).
 */
export async function createBespritedNextServer(options: {
  nextApp: NextAppLike;
  bespritedServer: BespritedDocumentServer;
  host?: string;
  port?: number;
  serveAssets?: boolean;
  serveSession?: boolean;
}): Promise<{
  server: http.Server;
  listen: () => Promise<{ host: string; port: number; origin: string }>;
  close: () => Promise<void>;
}> {
  const { nextApp, bespritedServer } = options;
  await nextApp.prepare();
  const nextHandler = nextApp.getRequestHandler();
  const nextUpgrade = nextApp.getUpgradeHandler?.();

  // Prevent Next.js from attaching a duplicate upgrade listener that races Besprited WS upgrades.
  if (typeof nextApp.didWebSocketSetup === "boolean") {
    nextApp.didWebSocketSetup = true;
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (options.serveAssets !== false && reqUrl.pathname.startsWith(bespritedServer.assetPrefix + "/")) {
        const handled = await bespritedServer.handleAssetRequest(req, res);
        if (handled) return;
      }
      if (options.serveSession !== false && reqUrl.pathname === bespritedServer.sessionPath) {
        await bespritedServer.handleSessionRequest(req, res);
        return;
      }
      await nextHandler(req, res);
    })().catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(err instanceof Error ? err.message : "Internal Server Error");
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    void bespritedServer.handleUpgrade(req, socket, head).then((handled) => {
      if (!handled) {
        if (nextUpgrade) {
          void nextUpgrade(req, socket, head);
        } else if (!socket.destroyed) {
          socket.destroy();
        }
      }
    });
  });

  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;

  return {
    server,
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
      return { host, port: boundPort, origin: `http://${displayHost}:${boundPort}` };
    },
    async close() {
      await bespritedServer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
