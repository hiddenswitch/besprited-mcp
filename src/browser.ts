import type {
  BespritedSaveKind,
  EditorAction,
  EditorCommand,
  EditorOperationReply,
} from "./operations";

export interface BespritedSaveEvent {
  kind: BespritedSaveKind;
  id: number;
  bytes: ArrayBuffer;
}

export interface BespritedSaveOutcome {
  revision?: number;
}

export interface ConnectBespritedIframeOptions {
  onDocumentIntent?: (intent: DocumentIntent | { action: "unsupported" }) => void;
  initial: ArrayBuffer;
  origin?: string;
  operationTimeoutMs?: number;
  onReady?: () => void;
  onConversionRequired?: () => void;
  onOpenFailed?: (message: string) => void;
  onSave?: (
    event: BespritedSaveEvent
  ) => Promise<BespritedSaveOutcome | void> | BespritedSaveOutcome | void;
  onSaveError?: (error: Error, event: BespritedSaveEvent) => void;
  onWatchdogMemory?: (sharedBuffer: SharedArrayBuffer, byteOffset: number) => void;
}

export interface BespritedOperationFrame {
  png: string;
  bytes: ArrayBuffer;
  rawBytes?: ArrayBuffer;
  data?: Record<string, unknown>;
  revision?: number;
}

export interface BespritedIframeConnection {
  readonly port: MessagePort;
  getRevision(): number | undefined;
  setRevision(revision: number): void;
  isConversionRequired(): boolean;
  waitUntilReady(): Promise<void>;
  executeOperation(command: EditorAction | EditorCommand): Promise<BespritedOperationFrame>;
  close(): void;
}

export interface PollingSessionTransport<TRef extends Record<string, unknown>> {
  open(ref: TRef, signal: AbortSignal): Promise<{ session: string }>;
  poll(
    session: string,
    ref: TRef,
    signal: AbortSignal
  ): Promise<{ status: "ok"; command: EditorCommand | null } | { status: "expired" }>;
  reply(
    session: string,
    ref: TRef,
    id: string,
    reply: EditorOperationReply,
    signal: AbortSignal
  ): Promise<void>;
  close(session: string, ref: TRef): void;
}

export interface ConnectPollingEditorSessionOptions<TRef extends Record<string, unknown>> {
  target: BespritedIframeConnection | MessagePort;
  ref: TRef;
  endpoint?: string;
  transport?: PollingSessionTransport<TRef>;
  activePollMs?: number;
  idlePollMs?: number;
  onError?: (message: string) => void;
}

interface IframeLike {
  contentWindow: {
    postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
    dispatchEvent?(event: Event): boolean;
    KeyboardEvent?: typeof KeyboardEvent;
    document?: {
      getElementById?(id: string): { focus?(): void; dispatchEvent?(event: Event): boolean } | null;
    };
    Module?: {
      _pumpBrowserInput?: () => void;
    };
  } | null;
}

export async function arrayBufferToPngBase64(bytes: ArrayBuffer): Promise<string> {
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

function makeUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

const waitMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createSyntheticKeyEvent(
  win: NonNullable<IframeLike["contentWindow"]>,
  type: "keydown" | "keyup",
  init: {
    key: string;
    code: string;
    keyCode: number;
    ctrlKey: boolean;
  }
): Event {
  const Ctor = win.KeyboardEvent ?? globalThis.KeyboardEvent;
  if (typeof Ctor === "function") {
    const ev = new Ctor(type, {
      key: init.key,
      code: init.code,
      keyCode: init.keyCode,
      which: init.keyCode,
      ctrlKey: init.ctrlKey,
      bubbles: true,
      cancelable: true,
    });
    if (ev.keyCode !== init.keyCode) {
      Object.defineProperty(ev, "keyCode", { value: init.keyCode });
      Object.defineProperty(ev, "which", { value: init.keyCode });
    }
    return ev;
  }
  return {
    type,
    key: init.key,
    code: init.code,
    keyCode: init.keyCode,
    which: init.keyCode,
    charCode: 0,
    location: 0,
    ctrlKey: init.ctrlKey,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    bubbles: true,
    cancelable: true,
    timeStamp: Date.now(),
    preventDefault() {},
  } as unknown as Event;
}

async function dispatchCtrlShortcut(
  iframe: IframeLike,
  key: string,
  code: string,
  keyCode: number
): Promise<void> {
  const win = iframe.contentWindow;
  if (!win) throw new Error("Besprited editor window is unavailable.");
  const canvas = win.document?.getElementById?.("canvas") ?? null;
  canvas?.focus?.();
  const target =
    canvas && typeof canvas.dispatchEvent === "function"
      ? canvas
      : typeof win.dispatchEvent === "function"
        ? win
        : null;
  if (!target || typeof target.dispatchEvent !== "function") {
    throw new Error("Besprited editor window does not support keyboard dispatch.");
  }
  const pump = () => win.Module?._pumpBrowserInput?.();

  target.dispatchEvent(
    createSyntheticKeyEvent(win, "keydown", {
      key: "Control",
      code: "ControlLeft",
      keyCode: 17,
      ctrlKey: true,
    })
  );
  pump();
  target.dispatchEvent(
    createSyntheticKeyEvent(win, "keydown", { key, code, keyCode, ctrlKey: true })
  );
  pump();
  await waitMs(15);
  target.dispatchEvent(
    createSyntheticKeyEvent(win, "keyup", { key, code, keyCode, ctrlKey: true })
  );
  pump();
  target.dispatchEvent(
    createSyntheticKeyEvent(win, "keyup", {
      key: "Control",
      code: "ControlLeft",
      keyCode: 17,
      ctrlKey: false,
    })
  );
  pump();
}

export function connectBespritedIframe(
  iframe: HTMLIFrameElement,
  options: ConnectBespritedIframeOptions
): BespritedIframeConnection {
  const targetIframe = iframe as unknown as IframeLike;
  const channel = new MessageChannel();
  const port = channel.port1;
  const operationTimeoutMs = options.operationTimeoutMs ?? 30_000;
  const origin =
    options.origin ?? (typeof location !== "undefined" ? location.origin : "http://127.0.0.1");

  let revision: number | undefined;
  let conversionRequired = false;
  let closed = false;
  let isReady = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  // Prevent unhandledRejection if nobody calls waitUntilReady()
  void readyPromise.catch(() => undefined);

  const pendingOps = new Map<
    string,
    {
      resolve: (frame: BespritedOperationFrame) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const saveWaiters = new Set<{
    resolve: () => void;
    reject: (err: Error) => void;
  }>();

  let queue: Promise<unknown> = Promise.resolve();

  const onPortMessage = async (event: MessageEvent) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;

    if (data.type === "document-intent" && options.onDocumentIntent) {
      options.onDocumentIntent(data.intent);
      return;
    }
    if (data.type === "ready") {
      if (options.onDocumentIntent && data.documentProtocol !== 1) {
        rejectReady(new Error("This editor bundle does not support shared documents"));
        return;
      }
      const bytes = options.initial.slice(0);
      port.postMessage({ type: "open", bytes, ...(options.onDocumentIntent ? { shared: true } : {}) }, [bytes]);
      isReady = true;
      options.onReady?.();
      resolveReady();
      return;
    }

    if (
      data.type === "watchdog-memory" &&
      typeof SharedArrayBuffer !== "undefined" &&
      data.sharedBuffer instanceof SharedArrayBuffer &&
      typeof data.byteOffset === "number"
    ) {
      options.onWatchdogMemory?.(data.sharedBuffer, data.byteOffset >>> 0);
      return;
    }

    if (data.type === "conversion-required") {
      conversionRequired = true;
      options.onConversionRequired?.();
      return;
    }

    if (data.type === "open-failed") {
      const message = String(data.message || "This file could not be opened.");
      options.onOpenFailed?.(message);
      if (!isReady) rejectReady(new Error(message));
      return;
    }

    if ((data.type === "save" || data.type === "save-copy") && data.bytes instanceof ArrayBuffer) {
      const saveEvent: BespritedSaveEvent = {
        kind: data.type,
        id: data.id,
        bytes: data.bytes,
      };
      try {
        const outcome = await options.onSave?.(saveEvent);
        if (outcome && typeof outcome.revision === "number") {
          revision = outcome.revision;
        }
        port.postMessage({ type: "saved", id: data.id });
        for (const waiter of Array.from(saveWaiters)) {
          saveWaiters.delete(waiter);
          waiter.resolve();
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error("Could not save artwork");
        options.onSaveError?.(error, saveEvent);
        port.postMessage({ type: "save-failed", id: data.id });
        for (const waiter of Array.from(saveWaiters)) {
          saveWaiters.delete(waiter);
          waiter.reject(error);
        }
      }
      return;
    }

    if (data.type === "operation-failed" && typeof data.id === "string") {
      const entry = pendingOps.get(data.id);
      if (entry) {
        clearTimeout(entry.timer);
        pendingOps.delete(data.id);
        entry.reject(new Error(String(data.message || "Editor operation failed").slice(0, 500)));
      }
      return;
    }

    if (
      data.type === "operation-binary" &&
      typeof data.id === "string" &&
      data.bytes instanceof ArrayBuffer
    ) {
      const entry = pendingOps.get(data.id);
      if (entry) {
        clearTimeout(entry.timer);
        pendingOps.delete(data.id);
        entry.resolve({
          png: "",
          bytes: new ArrayBuffer(0),
          rawBytes: data.bytes,
          ...(data.data && typeof data.data === "object"
            ? { data: data.data as Record<string, unknown> }
            : {}),
          revision,
        });
      }
      return;
    }

    if (
      data.type === "operation-result" &&
      typeof data.id === "string" &&
      data.data &&
      typeof data.data === "object"
    ) {
      const entry = pendingOps.get(data.id);
      if (entry) {
        clearTimeout(entry.timer);
        pendingOps.delete(data.id);
        entry.resolve({
          png: "",
          bytes: new ArrayBuffer(0),
          data: data.data as Record<string, unknown>,
          revision,
        });
      }
      return;
    }

    if (
      data.type === "operation-frame" &&
      typeof data.id === "string" &&
      data.bytes instanceof ArrayBuffer
    ) {
      const entry = pendingOps.get(data.id);
      if (entry) {
        clearTimeout(entry.timer);
        pendingOps.delete(data.id);
        try {
          const png = await arrayBufferToPngBase64(data.bytes);
          const extraData =
            data.data && typeof data.data === "object"
              ? (data.data as Record<string, unknown>)
              : undefined;
          entry.resolve({
            png,
            bytes: data.bytes,
            ...(extraData ? { data: extraData } : {}),
            revision,
          });
        } catch (err) {
          entry.reject(
            err instanceof Error ? err : new Error("Could not read the editor capture.")
          );
        }
      }
    }
  };

  const portListener = (event: MessageEvent) => {
    void onPortMessage(event);
  };
  if (typeof port.addEventListener === "function") {
    port.addEventListener("message", portListener);
    port.start?.();
  } else {
    (port as unknown as { onmessage: typeof portListener }).onmessage = portListener;
  }

  targetIframe.contentWindow?.postMessage({ type: "besprited:connect" }, origin, [channel.port2]);

  const sendRawPortOperation = (command: EditorCommand): Promise<BespritedOperationFrame> =>
    new Promise<BespritedOperationFrame>((resolve, reject) => {
      if (closed) {
        reject(new Error("Besprited connection is closed."));
        return;
      }
      const timer = setTimeout(() => {
        if (pendingOps.has(command.id)) {
          pendingOps.delete(command.id);
          reject(new Error("Besprited operation timed out."));
        }
      }, operationTimeoutMs);
      pendingOps.set(command.id, { resolve, reject, timer });
      port.postMessage({ ...command, type: "editor-operation" });
    });

  const waitForNextSave = (timeoutMs: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        saveWaiters.delete(waiter);
        reject(new Error("Besprited did not complete save within timeout."));
      }, timeoutMs);
      saveWaiters.add(waiter);
    });

  const runFallbackCommandAndCapture = async (
    action: Extract<EditorAction, { action: "undo" | "redo" | "save" }>
  ): Promise<BespritedOperationFrame> => {
    if (action.action === "undo" || action.action === "redo") {
      const steps = action.steps ?? 1;
      const isUndo = action.action === "undo";
      for (let i = 0; i < steps; i++) {
        await dispatchCtrlShortcut(
          targetIframe,
          isUndo ? "z" : "y",
          isUndo ? "KeyZ" : "KeyY",
          isUndo ? 90 : 89
        );
        await waitMs(45);
      }
    }
    const saveCompleted = waitForNextSave(operationTimeoutMs);
    await dispatchCtrlShortcut(targetIframe, "s", "KeyS", 83);
    await saveCompleted;
    await waitMs(35);
    return sendRawPortOperation({ id: makeUuid(), action: "capture" });
  };

  const runSingleOperation = async (
    input: EditorAction | EditorCommand
  ): Promise<BespritedOperationFrame> => {
    await readyPromise;
    const id = "id" in input && typeof input.id === "string" ? input.id : makeUuid();
    const command: EditorCommand = { ...input, id };
    try {
      return await sendRawPortOperation(command);
    } catch (err) {
      if (
        err instanceof Error &&
        /Unknown editor operation/i.test(err.message) &&
        (command.action === "undo" || command.action === "redo" || command.action === "save")
      ) {
        return runFallbackCommandAndCapture(command);
      }
      throw err;
    }
  };

  return {
    port,
    getRevision() {
      return revision;
    },
    setRevision(value: number) {
      revision = value;
    },
    isConversionRequired() {
      return conversionRequired;
    },
    waitUntilReady() {
      return readyPromise;
    },
    executeOperation(command: EditorAction | EditorCommand): Promise<BespritedOperationFrame> {
      const next = queue.then(() => runSingleOperation(command));
      queue = next.catch(() => undefined);
      return next;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const [, entry] of pendingOps) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Besprited editor closed."));
      }
      pendingOps.clear();
      for (const waiter of saveWaiters) {
        waiter.reject(new Error("Besprited editor closed."));
      }
      saveWaiters.clear();
      if (typeof port.removeEventListener === "function") {
        port.removeEventListener("message", portListener);
      }
      port.close?.();
    },
  };
}

function isIframeConnection(
  target: BespritedIframeConnection | MessagePort
): target is BespritedIframeConnection {
  return typeof (target as BespritedIframeConnection).executeOperation === "function";
}

function createFetchPollingTransport<TRef extends { project: string }>(
  endpoint: string
): PollingSessionTransport<TRef> {
  const send = (body: unknown, signal?: AbortSignal, keepalive = false) =>
    fetch(endpoint, {
      method: "POST",
      keepalive,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

  return {
    async open(ref, signal) {
      const response = await send({ kind: "open", ...ref }, signal);
      if (!response.ok) throw new Error("The live editor could not connect to this project.");
      return (await response.json()) as { session: string };
    },
    async poll(session, ref, signal) {
      const response = await send({ kind: "poll", session, project: ref.project }, signal);
      if (response.status === 410) return { status: "expired" };
      if (!response.ok) throw new Error("The live editor connection was interrupted.");
      const { command } = (await response.json()) as { command: EditorCommand | null };
      return { status: "ok", command };
    },
    async reply(session, ref, id, reply, signal) {
      const response = await send(
        { kind: "reply", session, project: ref.project, id, reply },
        signal
      );
      if (!response.ok && response.status !== 409) {
        throw new Error("Could not send the editor capture.");
      }
    },
    close(session, ref) {
      void send({ kind: "close", project: ref.project, session }, undefined, true).catch(
        () => undefined
      );
    },
  };
}

/**
 * Connects a live same-origin Besprited iframe (or raw MessagePort) to a server-side polling
 * session endpoint so remote agents/tools can drive live operations without replaying historical strokes.
 */
export function connectPollingEditorSession<TRef extends { project: string }>(
  options: ConnectPollingEditorSessionOptions<TRef>
): { saved(revision: number): void; close(): void } {
  const endpoint = options.endpoint ?? "/api/authoring/besprited";
  const transport = options.transport ?? createFetchPollingTransport<TRef>(endpoint);
  const activePollMs = options.activePollMs ?? 250;
  const idlePollMs = options.idlePollMs ?? 1200;
  const controller = new AbortController();

  let session: string | undefined;
  let active: string | undefined;
  let reply: EditorOperationReply | undefined;
  let revision: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const rawPort = isIframeConnection(options.target) ? null : options.target;
  const iframeConn = isIframeConnection(options.target) ? options.target : null;

  const receiveFromRawPort = async ({ data }: MessageEvent) => {
    if (!active || data?.id !== active) return;
    if (data.type === "operation-failed") {
      reply = { error: String(data.message).slice(0, 500) };
    } else if (data.type === "operation-result" && data.data && typeof data.data === "object") {
      reply = { png: "", data: data.data as Record<string, unknown>, revision };
    } else if (data.type === "operation-frame" && data.bytes instanceof ArrayBuffer) {
      try {
        const extraData =
          data.data && typeof data.data === "object"
            ? (data.data as Record<string, unknown>)
            : undefined;
        reply = {
          png: await arrayBufferToPngBase64(data.bytes),
          ...(extraData ? { data: extraData } : {}),
          revision,
        };
      } catch {
        reply = { error: "Could not read the editor capture." };
      }
    }
  };

  async function poll() {
    try {
      if (!session) {
        const opened = await transport.open(options.ref, controller.signal);
        session = opened.session;
      }
      if (active && reply) {
        await transport.reply(session, options.ref, active, reply, controller.signal);
        active = undefined;
        reply = undefined;
      }
      const polled = await transport.poll(session, options.ref, controller.signal);
      if (polled.status === "expired") {
        session = undefined;
        return;
      }
      const { command } = polled;
      if (command && !active) {
        active = command.id;
        if (iframeConn) {
          void iframeConn
            .executeOperation(command)
            .then((frame) => {
              if (active === command.id) {
                reply = {
                  png: frame.png,
                  ...(frame.data ? { data: frame.data } : {}),
                  revision: frame.revision ?? revision,
                };
              }
            })
            .catch((err) => {
              if (active === command.id) {
                reply = {
                  error: String(err instanceof Error ? err.message : err).slice(0, 500),
                };
              }
            });
        } else if (rawPort) {
          rawPort.postMessage({ ...command, type: "editor-operation" });
        }
      } else if (!command && active) {
        active = undefined;
        reply = undefined;
      }
    } catch (error) {
      if (!controller.signal.aborted && error instanceof Error) {
        options.onError?.(error.message);
      }
    } finally {
      if (!controller.signal.aborted) {
        timer = setTimeout(poll, active ? activePollMs : idlePollMs);
      }
    }
  }

  function leave() {
    if (!session) return;
    const closingSession = session;
    session = undefined;
    transport.close(closingSession, options.ref);
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", leave);
  }
  const rawPortListener = (event: MessageEvent) => {
    void receiveFromRawPort(event);
  };
  if (rawPort) {
    rawPort.addEventListener("message", rawPortListener);
    rawPort.start?.();
  }
  void poll();

  return {
    saved(value: number) {
      revision = value;
      iframeConn?.setRevision(value);
    },
    close() {
      controller.abort();
      if (timer) clearTimeout(timer);
      if (rawPort) {
        rawPort.removeEventListener("message", rawPortListener);
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("pagehide", leave);
      }
      leave();
    },
  };
}

export type DocumentPixel = [layer: number, x: number, y: number, color: number];
export type DocumentIntent =
  | { action: "layers" }
  | {
      action: "paint";
      frame: number;
      pixels: DocumentPixel[];
      native: boolean;
      expectedRevision?: number;
    }
  | { action: "undo" | "redo" | "save" | "status" }
  | { action: "inspect"; query: Record<string, unknown> }
  | { action: "render"; frame: number };
export interface DocumentEndpoint {
  url: string;
  document: string;
  token: string;
}
interface DocumentCommit {
  revision: number;
  op: string;
  body: string;
}
interface DocumentJoin {
  generation: string;
  revision: number;
  meta: { layers: { index: number; path: string }[]; [key: string]: unknown };
  bytes: string;
  changes: DocumentCommit[];
}
interface DocumentReply {
  rawBase64?: string;
  data?: Record<string, unknown>;
  revision: number;
  saved?: number;
  png?: string;
  duplicate?: boolean;
}

export function openDocumentTransport(
  endpoint: DocumentEndpoint,
  onChange: (change: DocumentCommit) => void,
  onDisconnect: (error: Error) => void,
) {
  const url = new URL(endpoint.url);
  if (
    url.protocol !== "wss:" &&
    !(url.protocol === "ws:" && ["localhost", "127.0.0.1"].includes(url.hostname))
  )
    throw new Error("Remote documents require WSS");
  let generation = "";
  let cursor = 0;
  let closed = false;
  let connected = false;
  let attempts = 0;
  let socket: WebSocket;
  const pending = new Map<
    string,
    { wire: string; resolve: (reply: DocumentReply) => void; reject: (err: Error) => void }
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
    socket.close();
    const cause = error ?? new Error("Document closed");
    rejectJoin(cause);
    pending.forEach((p) => p.reject(cause));
    pending.clear();
    if (error && generation) onDisconnect(error);
  }
  function change(event: DocumentCommit) {
    if (event.revision !== cursor + 1) throw new Error("Non-contiguous document changes");
    cursor = event.revision;
    onChange(event);
  }
  function connect() {
    if (closed) return;
    const ws = (socket = new WebSocket(url));
    const timer = setTimeout(() => ws.close(), 15000);
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          version: 1,
          document: endpoint.document,
          token: endpoint.token,
          resume: generation ? { generation, revision: cursor } : undefined,
        }),
      );
    ws.onmessage = (event) => {
      if (closed) return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === "joined" && !connected) {
          clearTimeout(timer);
          if (generation) {
            if (generation !== data.generation) throw new Error("Shared document replaced");
            data.changes.forEach(change);
            if (cursor !== data.revision) throw new Error("Incomplete replay");
          } else {
            generation = data.generation;
            cursor = data.revision;
            resolveJoin(data);
          }
          connected = true;
          attempts = 0;
          // Operation IDs and base revisions survive lost acknowledgements.
          pending.forEach((p) => ws.send(p.wire));
        } else if (data.type === "commit" && connected) change(data);
        else if (data.type === "reply") {
          const p = pending.get(data.id);
          pending.delete(data.id);
          if (data.error) p?.reject(new Error(data.error));
          else p?.resolve(data);
        } else throw new Error("Unexpected document message");
      } catch (e) {
        close(e as Error);
      }
    };
    ws.onclose = (event) => {
      clearTimeout(timer);
      connected = false;
      if (closed) return;
      if (!generation || event.code === 1008 || attempts >= 5) {
        close(new Error("Document connection closed. Reopen to resync."));
        return;
      }
      setTimeout(connect, 250 * 2 ** attempts++);
    };
  }
  connect();
  return {
    ready,
    request(intent: DocumentIntent, base: number, id = makeUuid()): Promise<DocumentReply> {
      return new Promise((resolve, reject) => {
        if (closed || !connected || socket.readyState !== WebSocket.OPEN || pending.has(id))
          return reject(new Error("Document offline"));
        const wire = JSON.stringify({ ...intent, id, base, generation });
        const timeout = setTimeout(() => close(new Error("Document response timed out")), 30000);
        pending.set(id, {
          wire,
          resolve: (r) => {
            clearTimeout(timeout);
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
    close: () => close(),
  };
}

// One subscription per iframe. The bridge serializes commits on the editor event queue.
export async function connectSharedIframe(
  iframe: HTMLIFrameElement,
  endpoint: DocumentEndpoint,
  onError: (error: Error, draft?: DocumentIntent) => void,
) {
  let revision = 0;
  let closed = false;
  let queue = Promise.resolve();
  let editor: BespritedIframeConnection;
  const stop = (err: Error) => {
    if (closed) return;
    closed = true;
    transport.close();
    iframe.inert = true;
    onError(err);
  };
  const apply = (change: DocumentCommit) => {
    queue = queue
      .then(async () => {
        if (closed) return;
        if (change.revision !== revision + 1)
          throw new Error("Missing document revision. Reopen to resync.");
        for (let attempt = 0; ; attempt++) {
          try {
            await editor.executeOperation({
              action: "apply-commit",
              body: change.body,
            } as unknown as EditorCommand);
            break;
          } catch (e) {
            if (
              attempt >= 500 ||
              !/Document busy|Activate the project|not open yet/.test(String(e))
            )
              throw e;
            await waitMs(20);
          }
        }
        editor.setRevision((revision = change.revision));
      })
      .catch(stop);
  };
  const transport = openDocumentTransport(endpoint, apply, stop);
  const initial = await transport.ready;
  const bytes = Uint8Array.from(atob(initial.bytes), (c) => c.charCodeAt(0)).buffer;
  let submitted = Promise.resolve();
  function submit(intent: DocumentIntent) {
    const base = revision;
    const run = submitted.then(async () => {
      if (intent.action === "paint" && intent.pixels.length > 32768)
        throw new Error("Shared strokes are limited to 32,768 changed pixels");
      const reply = await transport.request(intent, intent.action === "paint" ? base : revision);
      await queue;
      return reply;
    });
    submitted = run.then(
      () => {},
      (e) => onError(e, intent),
    );
    return run;
  }
  editor = connectBespritedIframe(iframe, {
    initial: bytes,
    onOpenFailed: (message) => stop(new Error(message)),
    onDocumentIntent: (intent) => {
      if (intent.action === "unsupported")
        onError(new Error("This tool is unavailable in a shared document"));
      else void submit(intent);
    },
  });
  try {
    initial.changes.forEach(apply);
    await editor.waitUntilReady();
    await queue;
    editor.setRevision(revision);
    if (closed) throw new Error("Failed to synchronize");
  } catch (e) {
    transport.close();
    editor.close();
    throw e;
  }
  return {
    editor,
    executeOperation: networkOperations(endpoint, initial.meta, submit),
    submit,
    close() {
      closed = true;
      transport.close();
      editor.close();
    },
  };
}

type DocumentOperation = (action: EditorAction) => Promise<{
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
    let frame = 0;
    let committed: number | undefined;
    let saved: number | undefined;
    switch (action.action) {
      case "list-layers": {
        const reply = await request({ action: "layers" });
        return { png: "", data: reply.data, revision: reply.revision };
      }
      case "inspect-document": {
        const reply = await request({ action: "inspect", query: action.query });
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
      case "paint": {
        frame = action.frame ?? 0;
        const pixels: DocumentPixel[] = [];
        for (const b of action.batches ?? [action]) {
          const matches = meta.layers.filter((l) => l.path === b.layerPath);
          if (b.layerPath && matches.length !== 1)
            throw new Error("Unknown or ambiguous layer path");
          const layer = b.layerPath ? matches[0].index : b.layer;
          if (layer === undefined) throw new Error("Specify a shared document layer");
          for (const {
            x,
            y,
            rgba: [r, g, blue, a],
          } of b.pixels ?? [])
            pixels.push([layer, x, y, (r | (g << 8) | (blue << 16) | (a << 24)) >>> 0]);
        }
        committed = (
          await request({
            action: "paint",
            frame,
            pixels,
            native: false,
            expectedRevision: action.expectedRevision,
          })
        ).revision;
        break;
      }
      default:
        throw new Error("Unsupported shared document operation: " + action.action);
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
      rendered = await request({ action: "render", frame });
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

export async function connectDocumentIframe(
  iframe: HTMLIFrameElement,
  options:
    | { transport: "in-process"; options: Omit<ConnectBespritedIframeOptions, "onDocumentIntent"> }
    | {
        transport: "network";
        endpoint: DocumentEndpoint;
        onError: (error: Error, draft?: DocumentIntent) => void;
      },
): Promise<{
  editor: BespritedIframeConnection;
  executeOperation: DocumentOperation;
  close(): void;
}> {
  if (options.transport === "network")
    return connectSharedIframe(iframe, options.endpoint, options.onError);
  const editor = connectBespritedIframe(iframe, options.options);
  try {
    await editor.waitUntilReady();
  } catch (e) {
    editor.close();
    throw e;
  }
  return {
    editor,
    close: () => editor.close(),
    async executeOperation(action) {
      if (
        action.action === "paint" &&
        action.expectedRevision !== undefined &&
        action.expectedRevision !== editor.getRevision()
      )
        throw new Error("Stale revision");
      const result = await editor.executeOperation(action);
      return {
        png: result.png,
        revision: result.revision,
        data: result.data,
        rawBase64: result.rawBytes ? await arrayBufferToPngBase64(result.rawBytes) : undefined,
      };
    },
  };
}
