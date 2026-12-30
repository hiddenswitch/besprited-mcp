import type {
  EditorAction,
  RegionCopyRequest,
} from "./operations";

export const verifiedBytes = Symbol("verifiedBytes");
export type VerifiedPayload = { [verifiedBytes]?: Uint8Array<ArrayBuffer> };

export async function arrayBufferToPngBase64(bytes: ArrayBuffer): Promise<string> {
  // Small viewport captures can skip the Blob copy and FileReader task.
  // Keep larger images asynchronous in browsers.
  if (bytes.byteLength <= 256 * 1024) {
    const view = new Uint8Array(bytes) as Uint8Array & { toBase64?: () => string };
    if (view.toBase64) return view.toBase64();
  }
  if (typeof FileReader !== "undefined" && typeof Blob !== "undefined") {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read the editor capture."));
      reader.onload = () => {
        const result = String(reader.result);
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.readAsDataURL(new Blob([bytes], { type: "image/png" }));
    });
  }
  return Buffer.from(bytes).toString("base64");
}

export function makeUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}


export type DocumentPixel = [layer: number, x: number, y: number, color: number | { paletteIndex: number }];
export type ConflictRange = [layer: number, y: number, x: number, length: number];

export class DocumentPixelConflict extends Error {
  constructor(message: string, readonly revision: number, readonly frame: number | undefined,
              readonly conflictRanges: ConflictRange[]) {
    super(message);
  }
}

export class DocumentUndoConflict extends DocumentPixelConflict {
  constructor(message: string, readonly recoveryRevision: number, frame?: number, ranges: ConflictRange[] = []) {
    super(message, recoveryRevision, frame, ranges);
  }
}

type ReadRevision = { expectedRevision?: number; minimumRevision?: number };

export type DocumentIntent =
  | {
      action: "import-layer"; expectedRevision: number; width: number; height: number;
      zrgba: string; frame: number; x: number; y: number; mode: "overlay" | "replace";
      layer?: number; layerPath?: string; createLayer: boolean; layerName?: string;
      visible?: boolean; opacity?: number;
    }
  | { action: "history"; cursor: number; end: number }
  | { action: "recover-stroke"; draftBase: number; frame: number; pixels: DocumentPixel[];
      native: true; expectedRevision: number }
  | { action: "recover"; direction: "undo" | "redo"; expectedRevision: number }
  | { action: "discard"; expectedRevision: number; expectedSaved: number }
  | { action: "receipt"; op: string }
  | Extract<EditorAction, { action: "structure" }>
  | {
      action: "structure";
      kind: "flags";
      index: number;
      visible?: boolean;
      editable?: boolean;
      collapsed?: boolean;
      expectedRevision?: number;
    }
  | ({ action: "layers"; draftBase?: number } & ReadRevision)
  | {
      action: "paint";
      frame: number;
      pixels: DocumentPixel[];
      native: boolean;
      expectedRevision?: number;
    }
  | { action: "undo" | "redo" | "status" }
  | { action: "lua"; source: string; expectedRevision: number; layer?: number; frame?: number; params?: Record<string, string> }
  | ({ action: "save" } & ReadRevision)
  | ({
      action: "export";
      format: "psd" | "svg" | "css" | "aseprite" | "tileset-png";
      layer?: number;
    } & ReadRevision)
  | ({
      action: "export-sheet";
      sheetType?: "horizontal" | "vertical" | "rows" | "columns" | "packed";
      format?: "json-hash" | "json-array";
      trim?: boolean;
      scale?: number;
      borderPadding?: number;
      shapePadding?: number;
      innerPadding?: number;
      ignoreEmpty?: boolean;
      listLayers?: boolean;
      listTags?: boolean;
      listSlices?: boolean;
      splitLayers?: boolean;
      splitTags?: boolean;
    } & ReadRevision)
  | {
      action: "presence";
      layer?: number | null;
      frame?: number | null;
      cursor?: [number, number] | null;
      tool?: string | null;
    }
  | ({ action: "inspect"; query: Record<string, unknown> } & ReadRevision)
  | ({ action: "render"; frame: number } & ReadRevision);
export interface DocumentEndpoint {
  url: string;
  document: string;
  token: string;
  capabilities?: string[];
  onDraft?: (draft: DocumentDraft, discard: () => Promise<void>, persisted: boolean) => void;
  onConnection?: (state: "online" | "offline", terminal?: boolean) => void;
  onProgress?: (progress: { revision: number; saved: number; pending: number }) => void;
  onPresence?: (peers: DocumentPresencePeer[]) => void;
}
export interface DocumentPresencePeer {
  clientId: string;
  actor: string;
  layer?: number;
  frame?: number;
  cursor?: [number, number] | null;
  tool?: string;
  updatedAt: number;
}
export interface DocumentCommit extends VerifiedPayload {
  chain: string;
  revision: number;
  op: string;
  body: string;
}
export interface DocumentJoin {
  rights: string[];
  capabilities?: string[];
  requiredCapabilities?: string[];
  peers?: DocumentPresencePeer[];
  snapshotRevision: number;
  snapshotHash: string;
  head: string;
  generation: string;
  revision: number;
  meta: { layers: { index: number; path: string; name?: string }[]; [key: string]: unknown };
  bytes: ArrayBuffer;
  changes: DocumentCommit[];
}
export interface DocumentReply {
  checkpoint?: string;
  changes?: DocumentCommit[];
  rawBase64?: string;
  data?: Record<string, unknown>;
  revision: number;
  saved?: number;
  png?: string;
  duplicate?: boolean;
  format?: string;
  mimeType?: string;
  extension?: string;
  byteLength?: number;
  bytesBase64?: string;
  tileWidth?: number;
  tileHeight?: number;
  tileCount?: number;
  pngBase64?: string;
  dataJson?: string;
  width?: number;
  height?: number;
  peers?: DocumentPresencePeer[];
}

// Keep WebSocket delivery off the same browser thread that presents the
// editor. Authentication, digest verification and replay stay in one place.
// This function is serialized as a standalone worker. No captured values.
function documentSocketLoop() {
  const scope = self as unknown as {
    postMessage(data: unknown, transfer?: Transferable[]): void;
    onmessage: (event: MessageEvent) => void;
  };
  let ws: WebSocket;
  let outstanding = 0;
  scope.onmessage = ({ data }) => {
    if (data === null) {
      --outstanding;
    } else if (typeof data === "string") {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    } else {
      ws = new WebSocket(data.url, "besprited.v1");
      ws.binaryType = "arraybuffer";
      ws.onopen = () => scope.postMessage({ type: "open" });
      ws.onclose = ({ code }) => scope.postMessage({ type: "close", code });
      ws.onmessage = ({ data }) => {
        // A suspended tab cannot drain its port. Bound this queue as well
        // as the verified inbox and let the usual digest resume catch up.
        if (ws.readyState !== WebSocket.OPEN) return;
        if (outstanding >= 128) {
          ws.close();
          return;
        }
        ++outstanding;
        scope.postMessage({ type: "message", data }, data instanceof ArrayBuffer ? [data] : []);
      };
    }
  };
}

interface WorkerSocket {
  readyState: number;
  send(wire: string): void;
  close(): void;
  onopen?: () => void;
  onmessage?: (event: Pick<MessageEvent, "data">) => void;
  onclose?: (event: Pick<CloseEvent, "code">) => void;
}

function workerSocket(url: URL, unavailable: () => void): WorkerSocket {
  const script = new Blob(["(", documentSocketLoop.toString(), ")();"], { type: "text/javascript" });
  const src = URL.createObjectURL(script);
  let worker: Worker;
  try {
    worker = new Worker(src, { name: "besprited-document" });
  } catch (error) {
    URL.revokeObjectURL(src);
    throw error;
  }
  function finish(code: number) {
    if (socket.readyState === WebSocket.CLOSED) return;
    socket.readyState = WebSocket.CLOSED;
    worker.terminate();
    URL.revokeObjectURL(src);
    socket.onclose?.({ code });
  }
  const socket: WorkerSocket = {
    readyState: WebSocket.CONNECTING,
    send: (wire) => worker.postMessage(wire),
    close: () => finish(1005),
  };
  worker.onerror = (event) => {
    event.preventDefault();
    if (socket.readyState === WebSocket.CONNECTING) unavailable();
    finish(1006);
  };
  worker.onmessageerror = () => finish(1006);
  worker.onmessage = ({ data }) => {
    if (socket.readyState === WebSocket.CLOSED) return;
    if (data.type === "open") {
      URL.revokeObjectURL(src);
      socket.readyState = WebSocket.OPEN;
      socket.onopen?.();
    } else if (data.type === "close") {
      finish(data.code);
    } else {
      worker.postMessage(null);
      socket.onmessage?.(data);
    }
  };
  worker.postMessage({ url: url.href });
  return socket;
}

export function openDocumentTransport(
  endpoint: DocumentEndpoint,
  onChange: (change: DocumentCommit) => void | Promise<void>,
  onDisconnect: (error: Error) => void,
  headless = false,
  trace?: () => { carrier: object; collect: (reply: Record<string, unknown>) => void } | undefined,
) {
  let joining = trace?.();
  const url = new URL(endpoint.url);
  if (
    url.protocol !== "wss:" &&
    !(url.protocol === "ws:" && ["localhost", "127.0.0.1"].includes(url.hostname))
  )
    throw new Error("Remote documents require WSS");
  let generation = "";
  let cursor = 0;
  let saved: number | undefined;
  let latestPeers: DocumentPresencePeer[] = [];
  function reportProgress(value: number) {
    if (!Number.isSafeInteger(value) || value < 0 || value > cursor || value < (saved ?? 0))
      throw new Error("Invalid exported revision");
    saved = value;
    endpoint.onProgress?.({ revision: cursor, saved, pending: cursor - saved });
  }
  let closed = false;
  let connected = false;
  let attempts = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function cancelRetry() {
    clearTimeout(retry);
    retry = undefined;
    globalThis.removeEventListener?.("online", wake);
    globalThis.document?.removeEventListener("visibilitychange", wake);
  }
  function wake() {
    if (retry !== undefined && !globalThis.document?.hidden) connect();
  }
  let socket: WebSocket | WorkerSocket;
  let useWorker = !headless && typeof Worker !== "undefined";
  function newSocket() {
    if (useWorker) {
      try {
        return workerSocket(url, () => { useWorker = false; });
      } catch {
        // A restrictive worker-src policy can reject the constructor.
        useWorker = false;
      }
    }
    const native = new WebSocket(url, "besprited.v1");
    native.binaryType = "arraybuffer";
    return native;
  }
  const pending = new Map<
    string,
    { wire: string; collect?: (reply: Record<string, unknown>) => void; resolve: (reply: DocumentReply) => void; reject: (err: Error) => void }
  >();
  let resolveJoin: (j: DocumentJoin) => void;
  let rejectJoin: (err: Error) => void;
  const ready = new Promise<DocumentJoin>((resolve, reject) => {
    resolveJoin = resolve;
    rejectJoin = reject;
  });
  function close(error?: Error) {
    if (closed) return;
    closed = true;
    connected = false;
    cancelRetry();
    socket.close();
    const cause = error ?? new Error("Document closed");
    rejectJoin(cause);
    pending.forEach((p) => p.reject(cause));
    pending.clear();
    if (error && generation) {
      endpoint.onConnection?.("offline", true);
      onDisconnect(error);
    }
  }
  let chain = "";
  let gapAt = -1;
  let incoming = Promise.resolve();
  let queued = 0;
  async function hash(bytes: Uint8Array<ArrayBuffer>) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
  }
  async function change(event: DocumentCommit, notify = true) {
    if (event.revision !== cursor + 1) throw new Error("Non-contiguous document changes");
    const encoded = new TextEncoder().encode(chain + "\n" + event.body);
    const expected = await hash(encoded);
    if (expected !== event.chain) throw new Error("Document digest mismatch");
    // Reuse the UTF-8 suffix of the digest input for large live updates.
    // Avoid retaining a second copy of the whole history on initial join.
    if (notify && !headless && event.body.length >= 16384 && /^[a-f0-9]{64}$/.test(chain))
      event[verifiedBytes] = encoded.subarray(chain.length + 1);
    chain = expected;
    cursor = event.revision;
    if (notify) await onChange(event);
  }
  function connect() {
    cancelRetry();
    if (closed) return;
    const ws = (socket = newSocket());
    let discarded = false;
    const timer = setTimeout(() => ws.close(), 15000);
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          version: 1,
          _otel: joining?.carrier,
          document: endpoint.document,
          token: endpoint.token,
          verified: true,
          headless,
          watchExports: !!endpoint.onProgress,
          watchPresence: !!endpoint.onPresence,
          ...(endpoint.capabilities ? { capabilities: endpoint.capabilities } : {}),
          resume: generation ? { generation, revision: cursor, chain } : undefined,
        }),
      );
    ws.onmessage = (event: Pick<MessageEvent, "data">) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (++queued > 128) {
        ws.close();
        return;
      }
      incoming = incoming
        .then(async () => {
          --queued;
          if (closed || discarded || ws !== socket) return;
          let data;
          if (event.data instanceof ArrayBuffer) {
            const size = new DataView(event.data).getUint32(0);
            if (connected || size > event.data.byteLength - 4)
              throw new Error("Invalid checkpoint header");
            data = JSON.parse(new TextDecoder().decode(new Uint8Array(event.data, 4, size)));
            if (data.type !== "joined") throw new Error("Unexpected binary message");
            data.bytes = event.data.slice(4 + size);
          } else data = JSON.parse(event.data);
          // The server queues each commit before any reply or export that
          // references it. Ignore the entire remaining stream after a gap,
          // including queued acknowledgments. Resume from the verified prefix
          // and let the original operation IDs reconcile pending requests.
          const announced = data.type === "commit" ? data.revision - 1
            : data.type === "exported" ? data.saved
            : data.type === "reply" ? data.revision : undefined;
          if (connected && Number.isSafeInteger(announced) && announced > cursor) {
            if (gapAt === cursor) throw new Error("Document replay did not resolve a revision gap");
            gapAt = cursor;
            discarded = true;
            connected = false;
            ws.close();
            return;
          }
          if (data.type === "joined" && !connected) {
            joining?.collect(data);
            joining = undefined;
            clearTimeout(timer);
            const resuming = !!generation;
            if (resuming) {
              if (
                generation !== data.generation ||
                cursor !== data.snapshotRevision ||
                chain !== data.chain
              )
                throw new Error("Wrong document resume point");
            } else {
              if (
                !(data.bytes instanceof ArrayBuffer) ||
                (!headless &&
                  (data.bytes.byteLength < 128 ||
                    (await hash(new Uint8Array(data.bytes))) !== data.snapshotHash))
              )
                throw new Error("Invalid document checkpoint");
              cursor = data.snapshotRevision;
              chain = data.chain;
            }
            for (const item of data.changes) {
              if (closed) return;
              await change(item, resuming);
            }
            if (cursor !== data.revision || chain !== data.head)
              throw new Error("Incomplete document replay");
            generation = data.generation;
            connected = true;
            attempts = 0;
            if (endpoint.onProgress && data.watchExports === true) reportProgress(data.saved);
            else saved = undefined;
            if (Array.isArray(data.peers)) {
              latestPeers = data.peers;
              endpoint.onPresence?.(latestPeers);
            }
            if (!resuming) resolveJoin(data);
            if (ws.readyState === WebSocket.OPEN) pending.forEach((p) => ws.send(p.wire));
            endpoint.onConnection?.("online");
          } else if (data.type === "presence" && connected && Array.isArray(data.peers)) {
            latestPeers = data.peers;
            endpoint.onPresence?.(latestPeers);
          } else if (data.type === "commit" && connected) {
            await change(data);
            if (!closed && saved !== undefined) reportProgress(saved);
          } else if (data.type === "exported" && connected && saved !== undefined) {
            reportProgress(data.saved);
          } else if (data.type === "reply" && connected) {
            const p = pending.get(data.id);
            pending.delete(data.id);
            p?.collect?.(data);
            if (data.error && Number.isSafeInteger(data.recoveryRevision))
              p?.reject(new DocumentUndoConflict(data.error, data.recoveryRevision, data.frame, data.conflictRanges));
            else if (data.error && Array.isArray(data.conflictRanges))
              p?.reject(new DocumentPixelConflict(data.error, data.revision, data.frame, data.conflictRanges));
            else if (data.error) p?.reject(new Error(data.error));
            else p?.resolve(data);
          } else throw new Error("Unexpected document message");
        })
        .catch((e) => close(e as Error));
    };
    ws.onclose = (event: Pick<CloseEvent, "code">) => {
      clearTimeout(timer);
      incoming = incoming.then(() => {
        queued = 0;
        connected = false;
        if (closed) return;
        // A second Safari tab can lose its first socket while WASM loads.
        // Retry transient joins only. Policy and protocol failures are final.
        const transientJoin = [1005, 1006, 1012, 1013].includes(event.code);
        // An established replica can spend minutes suspended or offline.
        // Bound the retry delay, keeping its verified resume point intact.
        const transientResume = transientJoin || [1000, 1001, 1011, 1014].includes(event.code);
        if (generation ? !transientResume : !transientJoin || attempts >= 2) {
          close(new Error("Document connection closed. Reopen to resync."));
          return;
        }
        endpoint.onConnection?.("offline");
        if (closed) return;
        retry = setTimeout(connect, 250 * 2 ** attempts);
        attempts = Math.min(attempts + 1, 5);
        if (generation) {
          globalThis.addEventListener?.("online", wake);
          globalThis.document?.addEventListener("visibilitychange", wake);
        }
      });
    };
  }
  connect();
  return {
    ready,
    verifiedHead: () => ({ revision: cursor, head: chain }),
    peers: () => latestPeers,
    sendPresence(state: {
      layer?: number | null;
      frame?: number | null;
      cursor?: [number, number] | null;
      tool?: string | null;
    }): Promise<DocumentReply> {
      return new Promise((resolve, reject) => {
        if (closed || !generation || !connected || socket.readyState !== WebSocket.OPEN)
          return reject(new Error("Document offline"));
        const id = makeUuid();
        const wire = JSON.stringify({ action: "presence", ...state, id, generation });
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Presence update timed out"));
        }, 5000);
        pending.set(id, {
          wire,
          resolve: (r) => {
            clearTimeout(timeout);
            if (Array.isArray(r.peers)) latestPeers = r.peers;
            resolve(r);
          },
          reject: (e) => {
            clearTimeout(timeout);
            reject(e);
          },
        });
        socket.send(wire);
      });
    },
    request(
      intent: DocumentIntent, base: number, id = makeUuid(), dependencies?: [number, string][],
    ): Promise<DocumentReply> {
      return new Promise((resolve, reject) => {
        if (closed || !generation) return reject(new Error("Document offline"));
        if (pending.has(id) || pending.size >= 64)
          return reject(new Error("Document request queue full or duplicate ID"));
        const context = trace?.();
        const wire = JSON.stringify({ ...intent, id, base, generation, dependencies, _otel: context?.carrier });
        const timeout = setTimeout(() => {
          // Expire this operation without abandoning the verified replica.
          // Never resend an expired mutation. Its receipt may still arrive.
          pending.delete(id);
          reject(new Error("Document response timed out"));
          if (connected && socket.readyState === WebSocket.OPEN) socket.close();
        }, 30000);
        pending.set(id, {
          wire, collect: context?.collect,
          resolve: (r) => {
            clearTimeout(timeout);
            resolve(r);
          },
          reject: (e) => {
            clearTimeout(timeout);
            reject(e);
          },
        });
        // Session renewal can overlap a fresh save or the next step of a
        // committed operation. Hold the original base and ID until verified
        // resume, just as for a request whose acknowledgment was lost.
        if (connected && socket.readyState === WebSocket.OPEN) socket.send(wire);
      });
    },
    close: () => close(),
  };
}

export interface DocumentDraft {
  id: string;
  queuedAt?: number;
  sequence?: number;
  generation: string;
  base: number;
  intent: Extract<DocumentIntent, { action: "paint" }>;
}


export type RegionCopy = Omit<RegionCopyRequest, "sourceDocument" | "sourceGeneration">;

// The source is a single authorized read, pinned before any destination
// edit. Reuse ordinary paint for replay, palette validation and author undo.
export async function copySharedRegion(
  source: (request: DocumentIntent) => Promise<DocumentReply>,
  destination: (request: DocumentIntent) => Promise<DocumentReply>,
  options: RegionCopy,
) {
  const { sourceRevision, sourceFrame, x, y, width, height, expectedRevision, frame, layer, destX, destY } = options;
  if (![sourceRevision, expectedRevision].every(v => Number.isSafeInteger(v) && v >= 0) ||
      ![sourceFrame, x, y, width, height, frame, layer, destX, destY].every(
        v => Number.isSafeInteger(v) && v >= 0 && v <= 65535
      ) || !width || !height || width * height > 32768)
    throw new Error("Invalid copy coordinates or revisions. Copy 1 to 32,768 pixels.");
  const result = await source({
    action: "inspect",
    expectedRevision: sourceRevision,
    query: { mode: "composite", frame: sourceFrame, x, y, width, height },
  });
  const rect = result.data?.rect as Record<string, unknown> | undefined;
  if (result.revision !== sourceRevision || result.data?.frame !== sourceFrame ||
      rect?.x !== x || rect.y !== y || rect.width !== width || rect.height !== height)
    throw new Error("Source revision, frame or rectangle unavailable");
  const rgba = atob(result.rawBase64 ?? "");
  if (rgba.length !== 4 * width * height) throw new Error("Incomplete source pixels");
  const pixels: DocumentPixel[] = [];
  for (let i = 0; i < width * height; i++) {
    const offset = 4 * i;
    const color = (rgba.charCodeAt(offset) | (rgba.charCodeAt(offset + 1) << 8) |
      (rgba.charCodeAt(offset + 2) << 16) | (rgba.charCodeAt(offset + 3) << 24)) >>> 0;
    pixels.push([layer, destX + i % width, destY + Math.floor(i / width), color]);
  }
  const reply = await destination({ action: "paint", expectedRevision, frame, pixels, native: false });
  return { revision: reply.revision, sourceRevision, pixels: pixels.length };
}

export type DocumentOperation = (action: EditorAction) => Promise<{
  png: string;
  rawBase64?: string;
  data?: Record<string, unknown>;
  revision?: number;
}>;

// Use the same action API for a local iframe, a subscribed replica and headless MCP.
export function networkOperations(
  endpoint: DocumentEndpoint,
  meta: DocumentJoin["meta"],
  request: (intent: DocumentIntent) => Promise<DocumentReply>,
): DocumentOperation {
  return async (action) => {
    const bounds: ReadRevision = {};
    if ("minimumRevision" in action) bounds.minimumRevision = action.minimumRevision;
    if ("expectedRevision" in action) bounds.expectedRevision = action.expectedRevision;
    let frame = 0;
    let committed: number | undefined;
    let saved: number | undefined;
    switch (action.action) {
      case "list-layers": {
        const reply = await request({ action: "layers", ...bounds });
        return { png: "", data: reply.data, revision: reply.revision };
      }
      case "inspect-document": {
        const reply = await request({ action: "inspect", query: action.query, ...bounds });
        return {
          png: "",
          data: reply.data,
          rawBase64: reply.rawBase64,
          revision: reply.revision,
        };
      }
      case "capture":
        break;
      case "save":
        saved = (await request(action)).saved;
        break;
      case "undo":
      case "redo":
        if (action.steps !== 1) throw new Error("Shared undo is one transaction at a time");
        committed = (await request({ action: action.action })).revision;
        break;
      case "structure":
        committed = (await request(action)).revision;
        break;
      case "set-layer-visibility": {
        if (action.select) throw new Error("Selection belongs to each local view");
        const tree = await request({ action: "layers" });
        const layers = (tree.data as DocumentJoin["meta"]).layers;
        const matches = layers.filter((l) =>
          action.layerPath ? l.path === action.layerPath : l.index === action.layer,
        );
        if (matches.length !== 1) throw new Error("Unknown or ambiguous layer");
        committed = (
          await request({
            action: "structure",
            kind: "flags",
            index: matches[0].index,
            visible: action.visible,
            editable: action.editable,
            collapsed: action.collapsed,
            expectedRevision: tree.revision,
          })
        ).revision;
        break;
      }
      case "paint": {
        frame = action.frame ?? 0;
        let expectedRevision = action.expectedRevision;
        if ((action.batches ?? [action]).some((b) => b.layerPath)) {
          const tree = await request({ action: "layers" });
          meta = tree.data as DocumentJoin["meta"];
          expectedRevision ??= tree.revision;
        }
        const pixels: DocumentPixel[] = [];
        for (const b of action.batches ?? [action]) {
          let matches = meta.layers.filter((l) => l.path === b.layerPath);
          if (!matches.length && b.layerPath)
            matches = meta.layers.filter((l) => l.name === b.layerPath);
          if (b.layerPath && matches.length !== 1)
            throw new Error("Unknown or ambiguous layer path");
          const layer = b.layerPath ? matches[0].index : b.layer;
          if (layer === undefined) throw new Error("Specify a shared document layer");
          for (const point of b.pixels ?? []) {
            const { x, y, paletteIndex } = point;
            if (paletteIndex !== undefined) pixels.push([layer, x, y, { paletteIndex }]);
            else {
              const [r, g, blue, a] = point.rgba;
              pixels.push([layer, x, y, (r | (g << 8) | (blue << 16) | (a << 24)) >>> 0]);
            }
          }
        }
        committed = (
          await request({
            action: "paint",
            frame,
            pixels,
            native: false,
            expectedRevision,
          })
        ).revision;
        break;
      }
    }
    if (committed !== undefined) {
      try {
        saved = (await request({ action: "save" })).saved;
      } catch (e) {
        throw new Error(
          "Edit committed at revision " + committed + ". Retry save only. " + String(e),
        );
      }
    }
    let rendered: DocumentReply;
    try {
      // The image accompanying a write can be newer than the saved edit.
      // Only an explicit capture constrains the render itself.
      rendered = await request({ action: "render", frame, ...(action.action === "capture" ? bounds : {}) });
    } catch (error) {
      if (saved === undefined) throw error;
      throw new Error(`Saved revision ${saved}. Retry capture only. ${String(error)}`);
    }
    return {
      png: rendered.png!,
      revision: rendered.revision,
      data: { committed, saved, document: endpoint.document },
    };
  };
}

