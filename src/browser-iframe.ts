import type {
  BespritedSaveKind,
  EditorAction,
  EditorCommand,
  EditorOperationReply,
} from "./operations";
import {
  arrayBufferToPngBase64,
  DocumentPixelConflict,
  makeUuid,
  networkOperations,
  openDocumentTransport,
  verifiedBytes,
  type DocumentCommit,
  type DocumentDraft,
  type DocumentEndpoint,
  type DocumentIntent,
  type DocumentOperation,
  type DocumentPresencePeer,
  type VerifiedPayload,
} from "./document-transport";

export interface BespritedSaveEvent {
  kind: BespritedSaveKind;
  id: number;
  bytes: ArrayBuffer;
}

export interface BespritedSaveOutcome {
  revision?: number;
}

export interface ConnectBespritedIframeOptions {
  chrome?: WorkspaceChrome;
  onDocumentIntent?: (
    intent: DocumentIntent | { action: "unsupported" },
    rejectStroke: () => void,
    slot?: number,
  ) => void;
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
  supportsPaintV4?(): boolean;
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
  let binaryCommits = false;
  let paintV4 = false;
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
      options.onDocumentIntent(data.intent, () => port.postMessage({ type: "stroke-rejected" }), data.slot);
      return;
    }
    if (data.type === "ready") {
      if (options.onDocumentIntent && data.documentProtocol !== 1) {
        rejectReady(new Error("This editor bundle does not support shared documents"));
        return;
      }
      binaryCommits = !!options.onDocumentIntent && data.binaryCommits === true;
      paintV4 = !options.onDocumentIntent && data.paintV4 === true;
      const bytes = options.initial.slice(0);
      port.postMessage({
        type: "open", bytes,
        ...(options.onDocumentIntent ? { shared: true } : {}),
        ...(options.chrome ? { chrome: options.chrome } : {}),
      }, [bytes]);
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

  const sendRawPortOperation = (command: EditorCommand & VerifiedPayload): Promise<BespritedOperationFrame> =>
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
      // A busy editor may require a retry after transfer detached the buffer.
      // The original string remains available for that and older bundles.
      const bytes = binaryCommits && command[verifiedBytes];
      if (bytes && bytes.byteLength)
        port.postMessage({ ...command, body: bytes, type: "editor-operation" }, [bytes.buffer]);
      else port.postMessage({ ...command, type: "editor-operation" });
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
    supportsPaintV4() {
      return paintV4;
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
      if (!isReady) rejectReady(new Error("Besprited editor closed."));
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


async function draftStore(endpoint: DocumentEndpoint) {
  // A shared machine can host multiple principals. Keep neither the bearer
  // token nor plaintext project pixels in persistent browser storage.
  const utf8 = new TextEncoder();
  const scope = utf8.encode(JSON.stringify([endpoint.url, endpoint.document]));
  const secret = await crypto.subtle.digest(
    "SHA-256",
    utf8.encode("besprited-drafts-v1/" + endpoint.token),
  );
  const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const prefix =
    Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new Uint8Array([...new Uint8Array(secret), ...scope]),
        ),
      ),
      (n) => n.toString(16).padStart(2, "0"),
    ).join("") + "/";
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("besprited-drafts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("strokes");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
    open.onblocked = () => reject(Error("Draft database busy"));
  });
  function transact<T>(
    mode: IDBTransactionMode,
    op: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("strokes", mode);
      const req = op(tx.objectStore("strokes"));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  }
  return {
    async put(draft: DocumentDraft) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: scope },
        key,
        utf8.encode(JSON.stringify(draft)),
      );
      await transact("readwrite", (s) => s.put({ iv, encrypted }, prefix + draft.id));
    },
    async list() {
      const values = await transact("readonly", (s) =>
        s.getAll(IDBKeyRange.bound(prefix, prefix + "\uffff")),
      );
      const drafts: DocumentDraft[] = [];
      let unreadable = 0;
      for (const value of values) {
        try {
          const bytes = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: value.iv, additionalData: scope },
            key,
            value.encrypted,
          );
          drafts.push(JSON.parse(new TextDecoder().decode(bytes)));
        } catch {
          // Keep the original record. Other strokes have independent IVs and tags.
          unreadable++;
        }
      }
      // IndexedDB orders keys by random operation ID. Older encrypted
      // records have no timestamp and keep their existing relative order.
      drafts.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0) ||
        (a.sequence ?? 0) - (b.sequence ?? 0));
      return { drafts, unreadable };
    },
    remove: (id: string) => transact("readwrite", (s) => s.delete(prefix + id)),
    close: () => db.close(),
  };
}

// The port handshake only queues the ASE open. Resolve a document connection
// once the native editor can actually service the first operation.
async function withActiveDocument(
  editor: BespritedIframeConnection,
  command: EditorAction | EditorCommand,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      await editor.executeOperation(command);
      return;
    } catch (e) {
      if (attempt >= 500 || !/Document busy|Activate the project|not open yet/.test(String(e)))
        throw e;
      await waitMs(20);
    }
  }
}

class ReplicaStartupTimeout extends Error {}

async function duringStartup<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReplicaStartupTimeout("Editor startup timed out.")), 30_000);
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function reloadReplica(iframe: HTMLIFrameElement) {
  const loaded = new AbortController();
  try {
    await duringStartup(() => new Promise<void>((resolve, reject) => {
      iframe.addEventListener("load", () => resolve(), { signal: loaded.signal });
      iframe.addEventListener("error", () => reject(new Error("Editor reload failed.")), { signal: loaded.signal });
      iframe.contentWindow!.location.reload();
    }));
  } finally {
    loaded.abort();
  }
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
  let startupError: Error | undefined;
  const stop = (err: Error) => {
    if (closed) return;
    closed = true;
    transport.close();
    iframe.inert = true;
    if (opened) onError(err);
    else startupError = err;
  };
  const applyOne = async (change: DocumentCommit) => {
    if (closed) return;
    if (change.revision !== revision + 1)
      throw new Error("Missing document revision. Reopen to resync.");
    await withActiveDocument(editor, {
      action: "apply-commit",
      body: change.body,
      [verifiedBytes]: change[verifiedBytes],
    } as unknown as EditorCommand);
    editor.setRevision((revision = change.revision));
  };
  // Backpressure is applied at the bounded socket inbox. Reconnect can replay
  // a long suffix without enqueueing the entire history on the iframe.
  const apply = (change: DocumentCommit) => {
    queue = queue.then(() => applyOne(change)).catch(stop);
    return queue;
  };
  iframe.inert = true;
  let opened = false;
  let online = false;
  const transport = openDocumentTransport(
    {
      ...endpoint,
      onConnection(state, terminal) {
        online = state === "online";
        if (!online) iframe.inert = true;
        else if (opened)
          void queue.then(() => {
            if (online && !closed) iframe.inert = false;
          });
        endpoint.onConnection?.(state, terminal);
      },
    },
    apply,
    stop,
  );
  const initial = await transport.ready;
  revision = initial.snapshotRevision;
  const bytes = initial.bytes;
  let drafts: Awaited<ReturnType<typeof draftStore>> | undefined;
  let warned = false;
  const unavailable = () => {
    if (warned) return;
    warned = true;
    onError(new Error("Draft storage unavailable. Download rejected strokes before closing."));
  };
  const restoreDrafts = async () => {
    if (!endpoint.onDraft) return;
    try {
      drafts = await draftStore(endpoint);
      const records = await drafts.list();
      if (records.unreadable)
        onError(new Error(`Unreadable drafts retained in browser storage: ${records.unreadable}`));
      for (const draft of records.drafts) {
        if (draft.generation === initial.generation) {
          const receipt = await transport.request({ action: "receipt", op: draft.id }, revision);
          if (receipt.duplicate) {
            await drafts.remove(draft.id);
            continue;
          }
        }
        endpoint.onDraft(draft, async () => {
          await drafts?.remove(draft.id);
        }, true);
      }
    } catch {
      unavailable();
    }
  };
  let submitted = Promise.resolve();
  let sequence = 0;
  const strokes = new Set<{ id: string; revision?: number }>();
  function enqueue(intent: DocumentIntent, id: string) {
    const base = revision;
    const draft = intent.action === "paint" ? {
      id, base, intent, generation: initial.generation,
      queuedAt: performance.timeOrigin + performance.now(), sequence: ++sequence,
    } : undefined;
    // A blocked database or failed transaction leaves a usable in-memory
    // draft. Only delete a record after its write transaction completed.
    let persisted = false;
    const stored = draft && drafts
      ? drafts.put(draft).then(() => { persisted = true; }, unavailable)
      : undefined;
    // Only this replica's pending gestures can be predecessors. Keep the
    // original base even when a remote edit arrives before transmission.
    const native = intent.action === "paint" && intent.native && intent.expectedRevision === undefined;
    const full = native && strokes.size >= 64;
    const predecessors = native && !full ? [...strokes] : [];
    const stroke: { id: string; revision?: number } | undefined =
      native && !full ? { id } : undefined;
    if (stroke) strokes.add(stroke);
    const run = (full ? Promise.resolve() : submitted).then(async () => {
      await stored;
      if (full) throw new Error("Shared stroke queue full. Recover the draft after syncing.");
      if (intent.action === "paint" && intent.pixels.length > 32768)
        throw new Error("Shared strokes are limited to 32,768 changed pixels");
      const dependencies: [number, string][] = [];
      for (const prior of predecessors)
        if (prior.revision !== undefined && prior.revision > base)
          dependencies.push([prior.revision, prior.id]);
      const reply = await transport.request(
        intent,
        intent.action === "paint" || intent.action === "structure" ? base : revision,
        id,
        dependencies.length ? dependencies : undefined,
      );
      if (stroke) stroke.revision = reply.revision;
      if (persisted) await drafts?.remove(id).catch(unavailable);
      await queue;
      return reply;
    });
    const settled = run.then(
      () => { if (stroke) strokes.delete(stroke); },
      (e) => {
        if (stroke) strokes.delete(stroke);
        if (draft && endpoint.onDraft) {
          onError(e);
          endpoint.onDraft(draft, async () => {
            if (persisted) await drafts?.remove(id);
          }, persisted);
        } else onError(e, intent);
      },
    );
    if (!full) submitted = settled;
    return run;
  }
  const submit = (intent: DocumentIntent) => enqueue(intent, makeUuid());
  const attach = () => connectBespritedIframe(iframe, {
    initial: bytes,
    onOpenFailed: (message) => stop(new Error(message)),
    onDocumentIntent: (intent, rejectStroke) => {
      if (intent.action === "save" ? !initial.rights.includes("export") : !initial.rights.includes("edit")) {
        if (intent.action === "paint") rejectStroke();
        onError(new Error("This document is read only"));
        return;
      }
      if (intent.action === "unsupported")
        onError(new Error("This tool is unavailable in a shared document"));
      // A rejected stroke gets no replica commit to replace the local preview.
      else if (intent.action === "paint") void submit(intent).catch(rejectStroke);
      else void submit(intent);
    },
  });
  editor = attach();
  try {
    queue = queue
      .then(async () => {
        // No edits have been enabled or replayed. Keep the verified
        // checkpoint and subscription while replacing one stalled iframe.
        const probe = () => duringStartup(() => withActiveDocument(editor, { action: "list-layers" }));
        try {
          await probe();
        } catch (error) {
          if (!(error instanceof ReplicaStartupTimeout) || closed || !iframe.isConnected || !iframe.contentWindow)
            throw error;
          editor.close();
          await reloadReplica(iframe);
          if (closed) return;
          editor = attach();
          await probe();
        }
        for (const change of initial.changes) {
          if (closed) return;
          await applyOne(change);
        }
        initial.changes.length = 0;
      })
      .catch(stop);
    await restoreDrafts();
    await queue;
    if (closed) throw startupError ?? new Error("Failed to synchronize");
    editor.setRevision(revision);
    opened = true;
    iframe.inert = !online;
  } catch (e) {
    drafts?.close();
    transport.close();
    editor.close();
    throw e;
  }
  return {
    editor,
    canEdit: initial.rights.includes("edit"),
    async previewDraft(draft: DocumentDraft) {
      if (draft.generation !== initial.generation || !draft.intent.native)
        throw new Error("Preview requires a native stroke from this document generation");
      // Resolve native indices using current topology only if no structural
      // change intervened. Pin both composites to the same committed image.
      const tree = await transport.request({ action: "layers", draftBase: draft.base }, revision);
      const expectedRevision = tree.revision;
      const { frame, pixels } = draft.intent;
      if (!pixels.length || pixels.length > 32768) throw new Error("Invalid draft size");
      const layers = new Map<number, Record<string, number | number[]>[]>();
      let x = Infinity, y = Infinity, right = 0, bottom = 0;
      for (const [layer, px, py, color] of pixels) {
        if (typeof color !== "number") throw new Error("Invalid native draft color");
        x = Math.min(x, px);
        y = Math.min(y, py);
        right = Math.max(right, px);
        bottom = Math.max(bottom, py);
        const batch = layers.get(layer) ?? [];
        batch.push(tree.data?.indexed ? { x: px, y: py, paletteIndex: color } :
          { x: px, y: py, rgba: [color & 255, color >>> 8 & 255, color >>> 16 & 255, color >>> 24] });
        layers.set(layer, batch);
      }
      x = Math.max(0, x - 2);
      y = Math.max(0, y - 2);
      const width = Math.min(Number(tree.data?.width), right + 3) - x;
      const height = Math.min(Number(tree.data?.height), bottom + 3) - y;
      if (width * height > 4194304) throw new Error("Draft preview exceeds four megapixels");
      const onlyLayers = [...layers.keys()];
      const query = { mode: "composite", x, y, width, height, frame, onlyLayers };
      const read = async (patchBatches: unknown[]) => {
        const result = await transport.request({
          action: "inspect", expectedRevision, query: { ...query, patchBatches },
        }, expectedRevision);
        if (result.revision !== expectedRevision) throw new Error("Stale revision");
        const bytes = atob(result.rawBase64 ?? "");
        if (bytes.length !== width * height * 4) throw new Error("Incomplete draft preview");
        const data = new Uint8ClampedArray(bytes.length);
        for (let i = 0; i < bytes.length; i++) data[i] = bytes.charCodeAt(i);
        return data;
      };
      const before = await read([]);
      const after = await read([...layers].map(([layer, pixels]) => ({ layer, pixels })));
      return { x, y, width, height, before, after, onlyLayers, frame, revision: expectedRevision };
    },
    async recoverDraft(draft: DocumentDraft, expectedRevision: number) {
      if (draft.generation !== initial.generation || !draft.intent.native) {
        const error = new Error("Recovery requires a native stroke from this document generation");
        onError(error);
        throw error;
      }
      // Reuse the original ID. A lost acknowledgment of either the original
      // stroke or the recovery cannot cause a second edit on reconnect.
      return enqueue({
        action: "recover-stroke", draftBase: draft.base, expectedRevision,
        frame: draft.intent.frame, native: true, pixels: draft.intent.pixels,
      }, draft.id);
    },
    canSave: initial.rights.includes("export"),
    executeOperation: networkOperations(endpoint, initial.meta, submit),
    submit,
    close() {
      closed = true;
      drafts?.close();
      transport.close();
      editor.close();
    },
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
    await withActiveDocument(editor, { action: "list-layers" });
  } catch (e) {
    editor.close();
    throw e;
  }
  return {
    editor,
    close: () => editor.close(),
    async executeOperation(action) {
      if (
        "expectedRevision" in action &&
        action.expectedRevision !== undefined &&
        action.expectedRevision !== editor.getRevision()
      )
        throw new Error("Stale revision");
      if ("minimumRevision" in action && action.minimumRevision !== undefined &&
          (editor.getRevision() ?? -1) < action.minimumRevision)
        throw new Error("Minimum revision unavailable");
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

export type WorkspaceChrome = "minimal" | "full";
export interface WorkspaceTab {
  document: string;
  name: string;
  revision: number;
  saved: number;
  writable: boolean;
  active: boolean;
}
export interface WorkspaceSave {
  document: string;
  name: string;
  revision: number;
  saved: number;
  trigger: "editor" | "host";
}
export interface ReplayOptions {
  document?: string;
  fromRevision?: number;
  toRevision?: number | "head";
  speed?: number;
  autoplay?: boolean;
}
export interface ReplayState {
  document: string;
  state: "playing" | "paused" | "seeking" | "live";
  revision: number;
  startRevision: number;
  endRevision: number;
  liveRevision: number;
}
export interface ReplayHandle {
  play(): Promise<void>;
  pause(): Promise<void>;
  step(delta?: number): Promise<void>;
  seek(revision: number): Promise<void>;
  setSpeed(speed: number): Promise<void>;
  stop(): Promise<void>;
}
export interface WorkspaceOptions {
  onReplayStateChange?: (state: ReplayState) => void;
  name?: string;
  chrome?: WorkspaceChrome;
  onError?: (error: Error, document: string) => void;
  onConflict?: (error: DocumentPixelConflict, document: string) => void;
  onDraft?: (
    draft: DocumentDraft,
    discard: () => Promise<void>,
    persisted: boolean,
    document: string,
  ) => void;
  onPresence?: (peers: DocumentPresencePeer[], document: string) => void;
  onDocumentSaved?: (event: WorkspaceSave) => void;
  onSave?: (event: WorkspaceSave) => void;
  onActiveDocumentChange?: (tab: WorkspaceTab) => void;
  onTabCloseRequest?: (document: string) => void;
  onTabMenu?: (document: string) => void;
}

// A single native window owns the view for each mounted document. Only the
// selected document can consume the shared native operation slot. Socket
// callbacks never await that slot: a submission may itself be waiting for
// the reply immediately following the commit on the same socket.
export async function connectSharedWorkspaceIframe(
  iframe: HTMLIFrameElement,
  endpoint: DocumentEndpoint,
  options: WorkspaceOptions = {},
) {
  type Tab = {
    slot: number;
    document: string;
    name: string;
    url: string;
    generation: string;
    transport: ReturnType<typeof openDocumentTransport>;
    drafts?: Awaited<ReturnType<typeof draftStore>>;
    draftSeq: number;
    onDraft?: (draft: DocumentDraft, discard: () => Promise<void>, persisted: boolean) => void;
    rights: string[];
    online: boolean;
    mounted: boolean;
    bytes?: ArrayBuffer;
    revision: number;
    rendered: number;
    saved: number;
    changes: DocumentCommit[];
    strokes: Map<string, number | undefined>;
    failed?: Error;
  };
  const tabs = new Map<string, Tab>();
  let selected: Tab;
  let editor: BespritedIframeConnection;
  let closed = false;
  let switching = false;
  let chrome: WorkspaceChrome =
    options.chrome ??
    (new URL(iframe.src, location.href).searchParams.get("chrome") === "minimal"
      ? "minimal"
      : "full");
  let queue = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = queue.then(() => {
      if (closed) throw Error("Workspace closed");
      return fn();
    });
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const report = (error: Error, tab: Tab) => options.onError?.(error, tab.document);
  const describe = (tab: Tab): WorkspaceTab => ({
    document: tab.document,
    name: tab.name,
    active: selected === tab,
    revision: tab.revision,
    saved: tab.saved,
    writable: playback?.tab !== tab && tab.rights.includes("edit"),
  });
  const listDocumentTabs = () => Array.from(tabs.values(), describe);
  const syncTabs = () => {
    const win = iframe.contentWindow as
      | (Window & { bespritedSetTabs?: (tabs: object[], id: string) => boolean })
      | null;
    if (
      !win?.bespritedSetTabs?.(
        listDocumentTabs().map((t) => ({ ...t, id: t.document })),
        selected.document,
      )
    )
      throw Error("Expected a same-origin Besprited workspace bundle");
  };
  function updateInput() {
    iframe.inert = closed || switching || !selected?.online || !!selected.failed;
  }
  const command = (params: object) =>
    editor.executeOperation({ action: "workspace", ...params } as unknown as EditorCommand);
  async function drain(tab: Tab) {
    if (playback || selected !== tab || !tab.mounted || closed) return;
    if (tab.failed) throw tab.failed;
    try {
      const batch = tab.changes;
      tab.changes = [];
      for (const change of batch) {
        if (closed) return;
        if (change.revision !== tab.rendered + 1) throw Error("Missing workspace revision");
        await withActiveDocument(editor, {
          action: "apply-commit",
          body: change.body,
          [verifiedBytes]: change[verifiedBytes],
        } as unknown as EditorCommand);
        tab.rendered = change.revision;
        editor.setRevision(tab.rendered);
      }
    } catch (error) {
      tab.failed = error as Error;
      updateInput();
      throw error;
    }
  }
  async function join(ep: DocumentEndpoint, name?: string) {
    if (
      tabs.size >= 512 ||
      !ep.document ||
      (!name?.trim() && ep.document.length > 1024) ||
      (name && name.length > 1024)
    )
      throw Error("Invalid workspace tab");
    const tabOnDraft =
      ep.onDraft ??
      (options.onDraft
        ? (draft: DocumentDraft, discard: () => Promise<void>, persisted: boolean) =>
            options.onDraft!(draft, discard, persisted, ep.document)
        : undefined);
    const tab: Tab = {
      slot: tabs.size,
      name: name?.trim() || ep.document,
      document: ep.document,
      url: ep.url,
      generation: "",
      draftSeq: 0,
      onDraft: tabOnDraft,
      rendered: 0,
      revision: 0,
      saved: 0,
      rights: [],
      online: false,
      mounted: false,
      changes: [],
      strokes: new Map(),
      transport: openDocumentTransport(
        {
          ...ep,
          onProgress(p) {
            tab.saved = p.saved;
            tab.revision = p.revision;
            ep.onProgress?.(p);
          },
          onConnection(state, terminal) {
            tab.online = state === "online";
            if (selected === tab) updateInput();
            ep.onConnection?.(state, terminal);
          },
          onPresence(peers) {
            ep.onPresence?.(peers);
            options.onPresence?.(peers, tab.document);
            iframe.contentWindow?.postMessage(
              { type: "besprited:presence", document: tab.document, peers },
              location.origin,
            );
          },
        },
        (change) => {
          tab.changes.push(change);
          tab.revision = change.revision;
          if (playback?.tab === tab) announce(playback);
          else if (tab === selected) void serial(() => drain(tab)).catch((e) => report(e, tab));
        },
        (error) => {
          tab.failed = error;
          updateInput();
          report(error, tab);
        },
      ),
    };
    try {
      const initial = await tab.transport.ready;
      if (closed) throw Error("Workspace closed");
      tab.generation = initial.generation;
      tab.changes = initial.changes.concat(tab.changes);
      tab.rights = initial.rights;
      tab.bytes = initial.bytes;
      tab.rendered = initial.snapshotRevision;
      tab.revision = Math.max(initial.revision, tab.revision);
      if (tab.onDraft) {
        try {
          tab.drafts = await draftStore(ep);
          const records = await tab.drafts.list();
          if (records.unreadable)
            report(Error(`Unreadable drafts retained in browser storage: ${records.unreadable}`), tab);
          for (const draft of records.drafts) {
            if (draft.generation === initial.generation) {
              const receipt = await tab.transport.request(
                { action: "receipt", op: draft.id },
                tab.revision,
              );
              if (receipt.duplicate) {
                await tab.drafts.remove(draft.id);
                continue;
              }
            }
            tab.onDraft(
              draft,
              async () => {
                await tab.drafts?.remove(draft.id);
              },
              true,
            );
          }
        } catch {
          report(Error("Draft storage unavailable. Save or download rejected strokes before closing."), tab);
        }
      }
      tabs.set(tab.document, tab);
      return tab;
    } catch (error) {
      tab.drafts?.close();
      tab.transport.close();
      throw error;
    }
  }
  async function activate(tab: Tab) {
    if (playback) await restore(playback);
    if (tab.failed) throw tab.failed;
    switching = true;
    updateInput();
    try {
      if (!editor) {
        selected = tab;
        editor = connectBespritedIframe(iframe, {
          initial: tab.bytes!,
          chrome,
          onDocumentIntent: handleIntent,
          onOpenFailed: (message) => {
            tab.failed = Error(message);
            updateInput();
          },
        });
        await duringStartup(() => withActiveDocument(editor, { action: "list-layers" }));
        // Older bundles ignore the initial chrome flag. Verify support
        // before making the iframe interactive.
        await changeChrome(chrome);
      } else if (selected !== tab) {
        await command({ slot: tab.slot, bytes: tab.bytes });
        selected = tab;
      }
      tab.bytes = undefined;
      tab.mounted = true;
      editor.setRevision(tab.rendered);
      syncTabs();
      await drain(tab);
    } finally {
      switching = false;
      updateInput();
    }
    options.onActiveDocumentChange?.(describe(tab));
  }
  const activateDocumentTab = (document: string) =>
    serial(async () => {
      const tab = tabs.get(document);
      if (!tab) throw Error("Unknown workspace tab");
      await activate(tab);
      return describe(tab);
    });
  const openDocumentTab = (
    ep: DocumentEndpoint,
    opts: { name?: string; activate?: boolean } = {},
  ) =>
    serial(async () => {
      const existing = tabs.get(ep.document);
      if (existing && existing.url !== ep.url)
        throw Error("Document ID already belongs to another backend");
      const tab = existing ?? (await join(ep, opts.name));
      if (opts.activate !== false || !selected) await activate(tab);
      else syncTabs();
      return describe(tab);
    });
  async function changeChrome(mode: WorkspaceChrome) {
    if (mode !== "minimal" && mode !== "full") throw Error("Invalid workspace chrome");
    if (!playback) await command({ chrome: mode });
    chrome = mode;
  }
  async function save(tab: Tab, trigger: WorkspaceSave["trigger"]) {
    if (playback) throw Error("Stop replay before saving");
    if (!tab.rights.includes("export")) throw Error("This document is read only");
    await drain(tab);
    const result = await tab.transport.request(
      { action: "save", expectedRevision: tab.rendered },
      tab.rendered,
    );
    if (result.saved !== result.revision) throw Error("Export not confirmed");
    const event = {
      document: tab.document,
      name: tab.name,
      revision: result.revision,
      saved: result.saved,
      trigger,
    };
    tab.saved = result.saved;
    (options.onDocumentSaved ?? options.onSave)?.(event);
    return event;
  }
  function handleIntent(
    intent: DocumentIntent | { action: "unsupported" },
    reject: () => void,
    slot?: number,
  ) {
    const tab = selected;
    const stroke = intent.action === "paint";
    if (playback || !tab || chrome === "minimal" || slot !== tab.slot || switching || closed) {
      if (stroke) reject();
      return;
    }
    const id = makeUuid(),
      base = tab.rendered;
    const previous = stroke ? [...tab.strokes.keys()] : [];
    if (stroke && previous.length >= 64) {
      reject();
      report(Error("Shared stroke queue full"), tab);
      return;
    }
    if (stroke) tab.strokes.set(id, undefined);
    const draft: DocumentDraft | undefined =
      stroke && tab.onDraft
        ? {
            id,
            base,
            intent,
            generation: tab.generation,
            queuedAt: performance.timeOrigin + performance.now(),
            sequence: ++tab.draftSeq,
          }
        : undefined;
    void serial(async () => {
      if (tab.failed) throw tab.failed;
      if (playback || tab !== selected || chrome !== "full") throw Error("Active tab changed");
      if (intent.action === "unsupported") throw Error("Unsupported shared action");
      if (intent.action === "save") return void (await save(tab, "editor"));
      if (!tab.rights.includes("edit")) throw Error("This document is read only");
      let persisted = false;
      if (draft && tab.drafts) {
        try {
          await tab.drafts.put(draft);
          persisted = true;
        } catch {
          // Proceed even if browser storage quota is exhausted.
        }
      }
      const dependencies: [number, string][] = [];
      for (const op of previous) {
        const rev = tab.strokes.get(op);
        if (rev !== undefined && rev > base) dependencies.push([rev, op]);
      }
      try {
        const reply = await tab.transport.request(
          intent,
          base,
          id,
          dependencies.length ? dependencies : undefined,
        );
        if (stroke) tab.strokes.set(id, reply.revision);
        if (draft && persisted) await tab.drafts?.remove(draft.id).catch(() => undefined);
        await drain(tab);
      } catch (e) {
        if (e instanceof DocumentPixelConflict) {
          options.onConflict?.(e, tab.document);
        }
        if (draft && tab.onDraft) {
          tab.onDraft(
            draft,
            async () => {
              await tab.drafts?.remove(draft.id);
            },
            persisted,
          );
        }
        throw e;
      }
    })
      .catch((e) => {
        if (stroke) {
          tab.strokes.delete(id);
          reject();
        }
        report(e, tab);
      })
      .finally(() => {
        if (stroke && !Array.from(tab.strokes.values()).includes(undefined)) tab.strokes.clear();
      });
  }
  type Playback = {
    tab: Tab;
    history: DocumentCommit[];
    checkpoint: ArrayBuffer;
    start: number;
    end: number;
    at: number;
    speed: number;
    state: ReplayState["state"];
    mounted: boolean;
    alternate?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    handle?: ReplayHandle;
  };
  let playback: Playback | undefined;
  function announce(p: Playback) {
    const state: ReplayState = {
      document: p.tab.document,
      state: p.state,
      revision: p.at,
      startRevision: p.start,
      endRevision: p.end,
      liveRevision: p.tab.revision,
    };
    iframe.contentWindow?.postMessage({ type: "besprited:replay-state", ...state }, location.origin);
    try {
      options.onReplayStateChange?.(state);
    } catch (e) {
      console.error(e);
    }
  }
  function cancelTick(p: Playback) {
    clearTimeout(p.timer);
    p.timer = undefined;
  }
  async function restore(p: Playback) {
    cancelTick(p);
    switching = true;
    updateInput();
    try {
      if (p.mounted) await command({ slot: p.tab.slot });
      p.mounted = false;
      playback = undefined;
      p.history = [];
      p.checkpoint = new ArrayBuffer(0);
      editor.setRevision(p.tab.rendered);
      // A status reply is ordered after all preceding live commits.
      try {
        if (p.tab.online) await p.tab.transport.request({ action: "status" }, p.tab.revision);
        await drain(p.tab);
      } finally {
        await command({ chrome });
        syncTabs();
      }
      p.at = p.tab.rendered;
      p.state = "live";
      announce(p);
    } finally {
      switching = false;
      updateInput();
    }
  }
  async function position(p: Playback, target: number) {
    let reset = !p.mounted || target < p.at;
    if (reset) {
      p.alternate = p.mounted && !p.alternate;
      p.at = 0;
    }
    // A scrub can cross many commits. Present only the end of each bounded
    // batch. A backward seek opens an alternate native view, never live HEAD.
    while (reset || p.at < target) {
      if (closed) throw Error("Workspace closed");
      const batch: string[] = [];
      let size = 0;
      while (p.at + batch.length < target && batch.length < 64 && size < 524288) {
        const body = p.history[p.at + batch.length].body;
        batch.push(body);
        size += body.length;
      }
      p.mounted = true;
      await command({
        replay: true, batch,
        ...(reset ? { bytes: p.checkpoint, alternate: p.alternate } : {}),
      });
      reset = false;
      p.at += batch.length;
    }
    editor.setRevision(p.at);
  }
  function tick(p: Playback) {
    cancelTick(p);
    if (p.state !== "playing" || playback !== p || closed) return;
    if (p.at >= p.end) {
      p.state = "paused";
      announce(p);
      return;
    }
    p.timer = setTimeout(() => {
      void serial(async () => {
        if (playback !== p || p.state !== "playing") return;
        try {
          await position(p, p.at + 1);
          if (p.at === p.end) p.state = "paused";
          announce(p);
          tick(p);
        } catch (e) {
          await restore(p);
          throw e;
        }
      }).catch((e) => report(e, p.tab));
    }, 100 / p.speed);
  }
  function validSpeed(value: number) {
    if (!Number.isFinite(value) || value <= 0 || value > 120) throw Error("Invalid replay speed");
    return value;
  }
  async function loadHistory(tab: Tab) {
    await tab.transport.request({ action: "status" }, tab.revision);
    const { revision: end, head } = tab.transport.verifiedHead();
    const history: DocumentCommit[] = [];
    let checkpoint = new ArrayBuffer(0),
      chain = "";
    const digest = async (bytes: Uint8Array<ArrayBuffer>) =>
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    do {
      const page = await tab.transport.request(
        { action: "history", cursor: history.length, end },
        end,
      );
      if (page.revision !== end || !page.changes || (!page.changes.length && history.length < end))
        throw Error("Incomplete replay history");
      if (!history.length) {
        if (!page.checkpoint) throw Error("Missing replay checkpoint");
        const raw = atob(page.checkpoint);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        checkpoint = bytes.buffer;
        chain = await digest(bytes);
      }
      for (const change of page.changes) {
        if (change.revision !== history.length + 1 || change.revision > end)
          throw Error("Invalid replay revision");
        chain = await digest(new TextEncoder().encode(chain + "\n" + change.body));
        if (chain !== change.chain) throw Error("Invalid replay digest");
        history.push(change);
      }
    } while (history.length < end);
    if (chain !== head) throw Error("Replay does not match the live journal");
    return { history, checkpoint };
  }
  const startReplay = (opts: ReplayOptions = {}): Promise<ReplayHandle> =>
    serial(async () => {
      if (playback) throw Error("Stop the current replay first");
      const tab = opts.document === undefined ? selected : tabs.get(opts.document);
      if (!tab || !tab.online || tab.failed) throw Error("Replay requires a connected document");
      const speed = validSpeed(opts.speed ?? 1);
      const { history, checkpoint } = await loadHistory(tab);
      const start = opts.fromRevision ?? 0,
        end =
          opts.toRevision === undefined || opts.toRevision === "head"
            ? history.length
            : opts.toRevision;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        end > history.length
      )
        throw Error("Invalid replay range");
      if (tab !== selected) await activate(tab);
      await drain(tab);
      const p: Playback = {
        tab,
        history,
        checkpoint,
        start,
        end,
        speed,
        state: "seeking",
        at: 0,
        mounted: false,
      };
      const control = (fn: () => Promise<void> | void) =>
        serial(async () => {
          if (playback !== p) throw Error("Replay has ended");
          await fn();
        });
      async function seek(target: number) {
        if (!Number.isSafeInteger(target) || target < p.start || target > p.end)
          throw Error("Revision outside replay range");
        cancelTick(p);
        p.state = "seeking";
        announce(p);
        try {
          await position(p, target);
        } catch (e) {
          await restore(p);
          throw e;
        }
        p.state = "paused";
        announce(p);
      }
      p.handle = {
        play: () =>
          control(() => {
            if (p.at < p.end) {
              p.state = "playing";
              announce(p);
              tick(p);
            }
          }),
        pause: () =>
          control(() => {
            cancelTick(p);
            p.state = "paused";
            announce(p);
          }),
        step: (n = 1) =>
          control(() => {
            if (!Number.isSafeInteger(n)) throw Error("Expected an integer step");
            return seek(Math.max(p.start, Math.min(p.end, p.at + n)));
          }),
        seek: (revision) => control(() => seek(revision)),
        setSpeed: (value) =>
          control(() => {
            p.speed = validSpeed(value);
            tick(p);
          }),
        stop: () =>
          serial(async () => {
            if (playback === p) await restore(p);
          }),
      };
      switching = true;
      updateInput();
      try {
        await command({ chrome: "minimal" });
        playback = p;
        syncTabs();
        await position(p, start);
        p.state = opts.autoplay !== false && start < end ? "playing" : "paused";
        announce(p);
        tick(p);
        return p.handle;
      } catch (e) {
        if (playback === p) await restore(p);
        throw e;
      } finally {
        switching = false;
        updateInput();
      }
    });
  let replayMessages = Promise.resolve();
  async function replayMessage(data: Record<string, unknown>) {
    if (typeof data.document !== "string" || !tabs.has(data.document))
      throw Error("Unknown replay document");
    if (data.action === "start") {
      await startReplay(data as unknown as ReplayOptions);
      return;
    }
    const h = playback?.handle;
    if (!h || data.document !== playback?.tab.document) throw Error("No matching replay");
    switch (data.action) {
      case "play":
        return h.play();
      case "pause":
        return h.pause();
      case "stop":
        return h.stop();
      case "step":
        return h.step((data.delta ?? 1) as number);
      case "seek":
        return h.seek(data.revision as number);
      case "setSpeed":
        return h.setSpeed(data.speed as number);
      default:
        throw Error("Unknown replay action");
    }
  }
  const listener = (e: MessageEvent) => {
    if (e.origin === location.origin && e.source === iframe.contentWindow &&
        e.data?.type === "besprited:replay-request") {
      replayMessages = replayMessages.then(() => replayMessage(e.data)).catch((error) => {
        iframe.contentWindow?.postMessage({ type: "besprited:replay-error", document: e.data.document,
          message: String(error) }, location.origin);
        report(error, selected);
      });
      return;
    }
    if (
      e.origin !== location.origin ||
      e.source !== iframe.contentWindow ||
      e.data?.type !== "besprited-tab" ||
      !tabs.has(e.data.id)
    )
      return;
    const { action, id } = e.data;
    if (action === "select")
      void activateDocumentTab(id).catch((error) => report(error, tabs.get(id)!));
    if (action === "close") options.onTabCloseRequest?.(id);
    if (action === "menu") options.onTabMenu?.(id);
  };
  function close() {
    if (playback) cancelTick(playback);
    closed = true;
    iframe.inert = true;
    window.removeEventListener("message", listener);
    for (const tab of tabs.values()) {
      tab.drafts?.close();
      tab.transport.close();
    }
    editor?.close();
  }
  iframe.inert = true;
  window.addEventListener("message", listener);
  try {
    await openDocumentTab(endpoint, { name: options.name });
  } catch (error) {
    close();
    throw error;
  }
  return {
    startReplay,
    openDocumentTab,
    activateDocumentTab,
    listDocumentTabs,
    listPresence: (document?: string) => {
      const tab = document === undefined ? selected : tabs.get(document);
      return tab ? tab.transport.peers() : [];
    },
    sendPresence: (
      state: {
        layer?: number | null;
        frame?: number | null;
        cursor?: [number, number] | null;
        tool?: string | null;
      },
      document?: string,
    ) => {
      const tab = document === undefined ? selected : tabs.get(document);
      if (!tab) return Promise.reject(Error("Unknown workspace tab"));
      return tab.transport.sendPresence(state);
    },
    close,
    setChrome: (mode: WorkspaceChrome) => serial(() => changeChrome(mode)),
    saveActiveDocument: () => serial(() => save(selected, "host")),
    revertActiveDocumentToSaved: () =>
      serial(async () => {
        if (playback) throw Error("Stop replay before discarding");
        const tab = selected;
        await drain(tab);
        if (tab.rendered !== tab.saved) {
          if (!tab.rights.includes("edit")) throw Error("This document is read only");
          await tab.transport.request(
            { action: "discard", expectedRevision: tab.rendered, expectedSaved: tab.saved },
            tab.rendered,
          );
          await drain(tab);
        }
        await changeChrome("minimal");
        return describe(tab);
      }),
  };
}
