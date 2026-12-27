import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import {
  BESPRITED_BUNDLE_FILES,
  BESPRITED_RUNTIME_REVISION,
} from "./operations";

export type BespritedCoepPolicy = "credentialless" | "require-corp";

export interface BespritedGrant {
  id: string;
  document: string;
  name: string;
  filePath?: string;
  upstreamUrl: string;
  token: string;
  readOnly: boolean;
  userSub?: string;
  createdAt: number;
  expiresAt: number;
  meta?: Record<string, unknown>;
}

export interface PublicBespritedGrant {
  sessionId: string;
  document: string;
  name: string;
  readOnly: boolean;
  wsPath: string;
  expiresAt: number;
}

export interface BespritedTicket {
  ticket: string;
  grantId: string;
  userSub?: string;
  expiresAt: number;
}

export interface BespritedGrantStore {
  getGrant(id: string): Promise<BespritedGrant | null>;
  setGrant(grant: BespritedGrant): Promise<void>;
  deleteGrant(id: string): Promise<void>;
  getTicket(ticket: string): Promise<BespritedTicket | null>;
  setTicket(ticket: BespritedTicket): Promise<void>;
  deleteTicket(ticket: string): Promise<void>;
  /**
   * Atomically fetch and remove a single-use ticket (e.g. Redis GETDEL or local nonce ring).
   * Prevents TOCTOU races when concurrent WebSocket upgrades present the same ticket.
   */
  consumeTicket?(ticket: string): Promise<BespritedTicket | null>;
  /**
   * Optional stateless grant ID encoder (e.g. AES-256-GCM capability token).
   * When present, sealGrant uses the returned opaque string as `grant.id`.
   */
  encodeGrantId?(grant: Omit<BespritedGrant, "id">): string;
  /**
   * Optional stateless ticket encoder (e.g. AES-256-GCM capability token).
   * When present, mintTicket uses the returned opaque string as `ticket`.
   */
  encodeTicketId?(ticket: Omit<BespritedTicket, "ticket">): string;
}

export class InMemoryBespritedGrantStore implements BespritedGrantStore {
  private readonly grants = new Map<string, BespritedGrant>();
  private readonly tickets = new Map<string, BespritedTicket>();

  async getGrant(id: string): Promise<BespritedGrant | null> {
    const grant = this.grants.get(id);
    if (!grant) return null;
    if (grant.expiresAt <= Date.now()) {
      this.grants.delete(id);
      return null;
    }
    return grant;
  }

  async setGrant(grant: BespritedGrant): Promise<void> {
    this.grants.set(grant.id, grant);
  }

  async deleteGrant(id: string): Promise<void> {
    this.grants.delete(id);
    for (const [key, t] of this.tickets) {
      if (t.grantId === id) this.tickets.delete(key);
    }
  }

  async getTicket(ticket: string): Promise<BespritedTicket | null> {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.tickets.delete(ticket);
      return null;
    }
    return entry;
  }

  async setTicket(ticket: BespritedTicket): Promise<void> {
    this.tickets.set(ticket.ticket, ticket);
  }

  async deleteTicket(ticket: string): Promise<void> {
    this.tickets.delete(ticket);
  }

  async consumeTicket(ticket: string): Promise<BespritedTicket | null> {
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    this.tickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) return null;
    return entry;
  }
}

/**
 * Zero-dependency embedded stateless grant & WebSocket ticket store using AES-256-GCM.
 * Works across multiple server replicas sharing the same `secret` without Redis or SQLite:
 * grants and tickets are authenticated & encrypted inside opaque `bwg_`/`bwt_` tokens,
 * with a bounded in-memory revocation/consumed-nonce map for immediate revoke & single-use safety.
 */
export class SignedBespritedGrantStore implements BespritedGrantStore {
  private readonly key: Buffer;
  private readonly revokedGrants = new Map<string, number>();
  private readonly consumedTickets = new Map<string, number>();
  private readonly maxTrackedEntries: number;

  constructor(options: { secret: string | Buffer; maxTrackedEntries?: number }) {
    if (!options.secret || options.secret.length < 16) {
      throw new Error("SignedBespritedGrantStore requires a secret of at least 16 bytes");
    }
    this.key = createHash("sha256").update(options.secret).digest();
    this.maxTrackedEntries = options.maxTrackedEntries ?? 10_000;
  }

  private prune(map: Map<string, number>, now: number): void {
    if (map.size < this.maxTrackedEntries) return;
    for (const [k, exp] of map) {
      if (exp <= now) map.delete(k);
    }
    while (map.size >= this.maxTrackedEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private seal(prefix: "bwg_" | "bwt_", payload: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(prefix, "ascii"));
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${prefix}${Buffer.concat([iv, tag, ciphertext]).toString("base64url")}`;
  }

  private unseal<T>(prefix: "bwg_" | "bwt_", token: string): T | null {
    if (!token.startsWith(prefix)) return null;
    try {
      const raw = Buffer.from(token.slice(prefix.length), "base64url");
      if (raw.length < 29) return null; // 12 IV + 16 GCM tag + >=1 byte payload
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(Buffer.from(prefix, "ascii"));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      return JSON.parse(plaintext) as T;
    } catch {
      return null;
    }
  }

  encodeGrantId(grant: Omit<BespritedGrant, "id">): string {
    return this.seal("bwg_", grant);
  }

  encodeTicketId(ticket: Omit<BespritedTicket, "ticket">): string {
    return this.seal("bwt_", { ...ticket, n: randomBytes(8).toString("hex") });
  }

  async getGrant(id: string): Promise<BespritedGrant | null> {
    const now = Date.now();
    const revokedExp = this.revokedGrants.get(id);
    if (revokedExp !== undefined) {
      if (revokedExp > now) return null;
      this.revokedGrants.delete(id);
    }
    const payload = this.unseal<Omit<BespritedGrant, "id">>("bwg_", id);
    if (!payload || typeof payload.expiresAt !== "number" || payload.expiresAt <= now) {
      return null;
    }
    return { ...payload, id };
  }

  async setGrant(_grant: BespritedGrant): Promise<void> {
    // Stateless: grant state is authenticated & encrypted inside grant.id.
  }

  async deleteGrant(id: string): Promise<void> {
    const now = Date.now();
    const payload = this.unseal<Omit<BespritedGrant, "id">>("bwg_", id);
    const exp = payload && typeof payload.expiresAt === "number" ? payload.expiresAt : now + 43_200_000;
    this.prune(this.revokedGrants, now);
    this.revokedGrants.set(id, Math.max(exp, now + 1000));
  }

  async getTicket(ticket: string): Promise<BespritedTicket | null> {
    const now = Date.now();
    if (this.consumedTickets.has(ticket)) return null;
    const payload = this.unseal<Omit<BespritedTicket, "ticket"> & { n?: string }>("bwt_", ticket);
    if (!payload || typeof payload.expiresAt !== "number" || payload.expiresAt <= now) {
      return null;
    }
    if (this.revokedGrants.has(payload.grantId)) return null;
    return { ticket, grantId: payload.grantId, userSub: payload.userSub, expiresAt: payload.expiresAt };
  }

  async setTicket(_ticket: BespritedTicket): Promise<void> {
    // Stateless: ticket state is authenticated & encrypted inside ticket.ticket.
  }

  async deleteTicket(ticket: string): Promise<void> {
    const now = Date.now();
    const payload = this.unseal<Omit<BespritedTicket, "ticket">>("bwt_", ticket);
    this.prune(this.consumedTickets, now);
    this.consumedTickets.set(ticket, payload?.expiresAt ?? now + 600_000);
  }

  async consumeTicket(ticket: string): Promise<BespritedTicket | null> {
    const now = Date.now();
    if (this.consumedTickets.has(ticket)) return null;
    const payload = this.unseal<Omit<BespritedTicket, "ticket"> & { n?: string }>("bwt_", ticket);
    if (!payload || typeof payload.expiresAt !== "number" || payload.expiresAt <= now) {
      return null;
    }
    if (this.revokedGrants.has(payload.grantId)) return null;
    this.prune(this.consumedTickets, now);
    this.consumedTickets.set(ticket, payload.expiresAt);
    return { ticket, grantId: payload.grantId, userSub: payload.userSub, expiresAt: payload.expiresAt };
  }
}

export interface RedisGrantClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, exMode: "EX", seconds: number): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  getdel?(key: string): Promise<string | null>;
  eval?(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

const LUA_ATOMIC_GETDEL = "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v";

/**
 * Multi-replica Redis-backed grant and WebSocket ticket store.
 * Uses native Redis TTLs and atomic GETDEL (or Lua fallback) for single-use tickets,
 * eliminating cross-pod TOCTOU races without building a custom database.
 */
export class RedisBespritedGrantStore implements BespritedGrantStore {
  private readonly redis: RedisGrantClientLike;
  private readonly prefix: string;

  constructor(redis: RedisGrantClientLike, options: { prefix?: string } = {}) {
    this.redis = redis;
    this.prefix = (options.prefix ?? "besprited:server").replace(/:+$/, "");
  }

  private grantKey(id: string): string {
    return `${this.prefix}:grant:${id}`;
  }

  private ticketKey(ticket: string): string {
    return `${this.prefix}:ticket:${ticket}`;
  }

  private ttlSeconds(expiresAt: number): number {
    return Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
  }

  async getGrant(id: string): Promise<BespritedGrant | null> {
    const raw = await this.redis.get(this.grantKey(id));
    if (!raw) return null;
    try {
      const grant = JSON.parse(raw) as BespritedGrant;
      if (!grant || typeof grant.expiresAt !== "number" || grant.expiresAt <= Date.now()) {
        await this.redis.del(this.grantKey(id));
        return null;
      }
      return grant;
    } catch {
      return null;
    }
  }

  async setGrant(grant: BespritedGrant): Promise<void> {
    await this.redis.set(
      this.grantKey(grant.id),
      JSON.stringify(grant),
      "EX",
      this.ttlSeconds(grant.expiresAt)
    );
  }

  async deleteGrant(id: string): Promise<void> {
    await this.redis.del(this.grantKey(id));
  }

  async getTicket(ticket: string): Promise<BespritedTicket | null> {
    const raw = await this.redis.get(this.ticketKey(ticket));
    if (!raw) return null;
    try {
      const entry = JSON.parse(raw) as BespritedTicket;
      if (!entry || typeof entry.expiresAt !== "number" || entry.expiresAt <= Date.now()) {
        await this.redis.del(this.ticketKey(ticket));
        return null;
      }
      return entry;
    } catch {
      return null;
    }
  }

  async setTicket(ticket: BespritedTicket): Promise<void> {
    await this.redis.set(
      this.ticketKey(ticket.ticket),
      JSON.stringify(ticket),
      "EX",
      this.ttlSeconds(ticket.expiresAt)
    );
  }

  async deleteTicket(ticket: string): Promise<void> {
    await this.redis.del(this.ticketKey(ticket));
  }

  async consumeTicket(ticket: string): Promise<BespritedTicket | null> {
    const key = this.ticketKey(ticket);
    let raw: unknown;
    if (typeof this.redis.getdel === "function") {
      raw = await this.redis.getdel(key);
    } else if (typeof this.redis.eval === "function") {
      raw = await this.redis.eval(LUA_ATOMIC_GETDEL, 1, key);
    } else {
      raw = await this.redis.get(key);
      if (raw) await this.redis.del(key);
    }
    if (typeof raw !== "string" || !raw) return null;
    try {
      const entry = JSON.parse(raw) as BespritedTicket;
      if (!entry || typeof entry.expiresAt !== "number" || entry.expiresAt <= Date.now()) {
        return null;
      }
      return entry;
    } catch {
      return null;
    }
  }
}

export interface BespritedUpstreamBridge {
  sendText(data: string): void;
  sendBinary(data: Buffer): void;
  close(code?: number, reason?: string): void;
  onText(handler: (data: string) => void): void;
  onBinary(handler: (data: Buffer) => void): void;
  onClose(handler: (code?: number, reason?: string) => void): void;
  onError?(handler: (err: Error) => void): void;
}

export interface BespritedAssetPayload {
  status: 200 | 304 | 404;
  headers: Record<string, string>;
  body?: Buffer;
}

export interface BespritedOpenLocalOptions {
  create?: { width: number; height: number };
  readOnly?: boolean;
  userSub?: string;
  name?: string;
  grantId?: string;
  actor?: string;
  meta?: Record<string, unknown>;
}

export interface BespritedSealGrantInput {
  id?: string;
  document: string;
  name: string;
  filePath?: string;
  upstreamUrl: string;
  token: string;
  readOnly?: boolean;
  userSub?: string;
  ttlSeconds?: number;
  meta?: Record<string, unknown>;
}

export interface BespritedServerOptions {
  /** Directory containing besprited.{html,js,wasm,data}. Auto-discovered if omitted. */
  webDir?: string;
  /** Path to browser.js bridge script. Defaults to this package's dist/browser.js. */
  bridgePath?: string;
  /** Path to Besprited checkout or extracted runtime containing server/managed.py. */
  bespritedRoot?: string;
  /** Path to native besprited-document-server binary. */
  workerPath?: string;
  /** Python 3.11+ interpreter with websockets installed. */
  pythonPath?: string;
  /** Optional logical document map (docId -> .ase/.aseprite filePath) for standalone hosting. */
  documents?: Record<string, string>;
  /** WebSocket endpoint path (default: "/documents"). */
  wsPath?: string;
  /** Static web bundle asset prefix (default: "/static/besprited"). */
  assetPrefix?: string;
  /** HTTP session/grant endpoint path (default: "/api/besprited/session"). */
  sessionPath?: string;
  /** Cross-Origin-Embedder-Policy header (default: "credentialless"). */
  coep?: BespritedCoepPolicy;
  /** Grant & WS ticket store (defaults to InMemoryBespritedGrantStore). */
  grantStore?: BespritedGrantStore;
  /** Default grant TTL in seconds (default: 43200 = 12 hours). */
  grantTtlSeconds?: number;
  /** Short-lived WebSocket ticket TTL in seconds (default: 600 = 10 minutes). */
  ticketTtlSeconds?: number;
  /** Whether WS tickets are single-use (default: false so reconnects within TTL succeed). */
  singleUseTickets?: boolean;
  /** Optional request authenticator returning a stable user/principal ID (or null if unauthenticated). */
  authenticate?: (req: IncomingMessage) => Promise<string | null> | string | null;
  /** Optional custom upstream resolver (return ws:// URL or a BespritedUpstreamBridge such as a K8s pods/exec tunnel). */
  resolveUpstream?: (
    grant: BespritedGrant,
    req: IncomingMessage
  ) => Promise<string | BespritedUpstreamBridge> | string | BespritedUpstreamBridge;
  /** Optional rehydration hook called when a requested session ID is missing/expired or ?rehydrate=1 is passed. */
  onRehydrate?: (params: {
    sessionId: string;
    userSub?: string;
    query: URLSearchParams;
    req: IncomingMessage;
  }) => Promise<BespritedGrant | null>;
  /** Allow POST open/create on the HTTP session endpoint (default: false unless standalone). */
  allowHttpDocumentOpen?: boolean;
}

export interface BespritedListeningHandle {
  server: http.Server;
  host: string;
  port: number;
  origin: string;
  wsUrl: string;
  documents: Record<string, PublicBespritedGrant & { token: string }>;
  close(): Promise<void>;
}

export interface BespritedDocumentServer {
  readonly wsPath: string;
  readonly assetPrefix: string;
  readonly sessionPath: string;
  readonly coep: BespritedCoepPolicy;
  readonly grantStore: BespritedGrantStore;
  resolveWebDir(): string | undefined;
  isolationHeaders(): Record<string, string>;
  sealGrant(input: BespritedSealGrantInput): Promise<PublicBespritedGrant>;
  getGrant(id: string): Promise<BespritedGrant | null>;
  revokeGrant(id: string): Promise<void>;
  mintTicket(
    grantId: string,
    userSub?: string
  ): Promise<{
    ticket: string;
    sessionId: string;
    wsPath: string;
    token: string;
    document: string;
    name: string;
    readOnly: boolean;
    expiresAt: number;
  }>;
  openLocalDocument(
    filePath: string,
    options?: BespritedOpenLocalOptions
  ): Promise<{ grant: BespritedGrant; publicGrant: PublicBespritedGrant }>;
  getAssetResponse(fileName: string, ifNoneMatch?: string): Promise<BespritedAssetPayload>;
  handleAssetRequest(
    req: IncomingMessage,
    res: ServerResponse,
    explicitFileName?: string
  ): Promise<boolean>;
  handleSessionRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean>;
  listen(options?: { host?: string; port?: number }): Promise<BespritedListeningHandle>;
  close(): Promise<void>;
}

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_PAYLOAD_BYTES = 64 * 1024 * 1024;

const ALLOWED_ASSETS = new Set<string>([
  ...BESPRITED_BUNDLE_FILES,
  "manifest.json",
  "browser.js",
  "bridge.js",
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".data": "application/octet-stream",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function normalizePathPrefix(raw: string, fallback: string): string {
  const value = (raw || fallback).trim();
  if (!value.startsWith("/")) return "/" + value.replace(/\/+$/, "");
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function writeHttpError(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  try {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(
        message
      )}\r\n\r\n${message}`
    );
  } catch {
    // ignore socket write errors
  }
  socket.destroy();
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  payload.copy(out, headerLen);
  return out;
}

function encodeWsCloseFrame(code = 1000, reason = ""): Buffer {
  const reasonBuf = Buffer.from(reason.slice(0, 123), "utf8");
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

/**
 * Minimal RFC 6455 server-side frame codec for bridging a browser WebSocket
 * to a custom message-level upstream (e.g., Kubernetes pods/exec tunnel).
 */
export function attachWsBridge(
  socket: Duplex,
  head: Buffer,
  bridge: BespritedUpstreamBridge,
  onCloseCleanup?: () => void
): { close(code?: number, reason?: string): void } {
  let closed = false;
  let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;

  const finalize = (code?: number, reason?: string, closeBridge = true) => {
    if (closed) return;
    closed = true;
    if (!socket.destroyed) {
      try {
        socket.write(encodeWsCloseFrame(code ?? 1000, reason ?? ""));
      } catch {
        // ignore
      }
      socket.end();
    }
    if (closeBridge) {
      try {
        bridge.close(code, reason);
      } catch {
        // ignore
      }
    }
    onCloseCleanup?.();
  };

  const pump = () => {
    while (!closed && buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          finalize(1009, "Message too big");
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }
      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        finalize(1009, "Message too big");
        return;
      }
      if (!masked) {
        finalize(1002, "Client frames must be masked");
        return;
      }
      const total = offset + 4 + payloadLen;
      if (buf.length < total) return;

      const mask = buf.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      const src = buf.subarray(offset + 4, total);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = src[i] ^ mask[i & 3];
      }
      buf = buf.subarray(total);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        finalize(code, reason, true);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(encodeWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }
      if (opcode === 0x0) {
        if (!fragOpcode) {
          finalize(1002, "Unexpected continuation");
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_WS_PAYLOAD_BYTES) {
          finalize(1009, "Message too big");
          return;
        }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          fragBytes = 0;
          if (op === 0x1) bridge.sendText(full.toString("utf8"));
          else if (op === 0x2) bridge.sendBinary(full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) bridge.sendText(payload.toString("utf8"));
          else bridge.sendBinary(payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else {
        finalize(1002, "Unsupported opcode");
        return;
      }
    }
  };

  bridge.onText((text) => {
    if (!closed && !socket.destroyed) {
      socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
    }
  });
  bridge.onBinary((data) => {
    if (!closed && !socket.destroyed) {
      socket.write(encodeWsFrame(0x2, data));
    }
  });
  bridge.onClose((code, reason) => {
    finalize(code ?? 1000, reason ?? "", false);
  });
  bridge.onError?.(() => {
    finalize(1011, "Upstream error", false);
  });

  socket.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    pump();
  });
  socket.on("close", () => finalize(1001, "", true));
  socket.on("error", () => finalize(1011, "", true));
  if (buf.length) pump();

  return {
    close: (code?: number, reason?: string) => finalize(code, reason, true),
  };
}

/**
 * Proxies a raw HTTP/1.1 WebSocket upgrade directly to an upstream ws:// or unix socket
 * endpoint, preserving `besprited.v1`, binary frames, and exact WebSocket close codes.
 */
function proxyRawTcpWebSocket(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  upstreamUrl: string,
  onTrack?: (closeFn: () => void) => void,
  onCleanup?: () => void
): void {
  const parsed = new URL(upstreamUrl);
  const host = parsed.hostname;
  const port = Number(parsed.port || (parsed.protocol === "wss:" ? 443 : 80));
  const upstreamPath = `${parsed.pathname || "/documents"}${parsed.search || ""}`;
  const originHeader = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;

  const upstream = net.connect({ host, port });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (!upstream.destroyed) upstream.destroy();
    if (!clientSocket.destroyed) clientSocket.destroy();
    onCleanup?.();
  };
  onTrack?.(cleanup);

  upstream.on("connect", () => {
    const key = req.headers["sec-websocket-key"];
    const version = req.headers["sec-websocket-version"] || "13";
    const protocols = req.headers["sec-websocket-protocol"];
    const lines = [
      `GET ${upstreamPath} HTTP/1.1`,
      `Host: ${parsed.host}`,
      `Origin: ${originHeader}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${Array.isArray(key) ? key[0] : key ?? ""}`,
      `Sec-WebSocket-Version: ${Array.isArray(version) ? version[0] : version}`,
    ];
    if (protocols) {
      lines.push(
        `Sec-WebSocket-Protocol: ${Array.isArray(protocols) ? protocols.join(", ") : protocols}`
      );
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  upstream.on("error", () => {
    if (!clientSocket.destroyed) {
      writeHttpError(clientSocket, 502, "Bad Gateway");
    }
    cleanup();
  });
  clientSocket.on("error", cleanup);
  upstream.on("close", cleanup);
  clientSocket.on("close", cleanup);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

export function createBespritedServer(
  options: BespritedServerOptions = {}
): BespritedDocumentServer {
  const wsPath = normalizePathPrefix(options.wsPath ?? "/documents", "/documents");
  const assetPrefix = normalizePathPrefix(
    options.assetPrefix ?? "/static/besprited",
    "/static/besprited"
  );
  const sessionPath = normalizePathPrefix(
    options.sessionPath ?? "/api/besprited/session",
    "/api/besprited/session"
  );
  const coep: BespritedCoepPolicy = options.coep ?? "credentialless";
  const grantStore: BespritedGrantStore = options.grantStore ?? new InMemoryBespritedGrantStore();
  const grantTtlMs = (options.grantTtlSeconds ?? 43_200) * 1000;
  const ticketTtlMs = (options.ticketTtlSeconds ?? 600) * 1000;
  const singleUseTickets = options.singleUseTickets === true;
  const bridgePath = path.resolve(options.bridgePath ?? path.join(__dirname, "browser.js"));

  const rootDir = path.resolve(
    options.bespritedRoot || process.env.BESPRITED_ROOT || path.join(__dirname, "../../Besprited")
  );
  const runtimeDir = path.resolve(__dirname, "../.local-runtime");
  const installedWorker = path.join(runtimeDir, "besprited-document-server");
  const workerPath = path.resolve(
    options.workerPath ||
      process.env.BESPRITED_WORKER ||
      (existsSync(installedWorker)
        ? installedWorker
        : path.join(rootDir, "build-native/bin/besprited-document-server"))
  );
  const pythonPath = options.pythonPath || process.env.BESPRITED_PYTHON || "python3";

  const activeSocketsByGrant = new Map<string, Set<() => void>>();
  const activeServers = new Set<http.Server>();
  const localDocuments = new Map<string, { grant: BespritedGrant; filePath: string }>();
  let standaloneMode = false;

  const resolveWebDir = (): string | undefined => {
    const candidates = [
      options.webDir,
      process.env.BESPRITED_DIR,
      path.join(runtimeDir, "web"),
      path.join(rootDir, "web"),
      path.join(rootDir, "build/web/bin"),
    ].filter((v): v is string => Boolean(v && v.trim()));

    return candidates.find((dir) =>
      ["html", "js", "wasm", "data"].every((ext) => existsSync(path.join(dir, `besprited.${ext}`)))
    );
  };

  const isolationHeaders = (): Record<string, string> => ({
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": coep,
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });

  const trackSocket = (grantId: string, closeFn: () => void): (() => void) => {
    let bucket = activeSocketsByGrant.get(grantId);
    if (!bucket) {
      bucket = new Set();
      activeSocketsByGrant.set(grantId, bucket);
    }
    bucket.add(closeFn);
    return () => {
      bucket?.delete(closeFn);
      if (bucket && bucket.size === 0) activeSocketsByGrant.delete(grantId);
    };
  };

  const acquireLocalManagedTicket = async (
    filePath: string,
    opts: { create?: { width: number; height: number }; readOnly?: boolean; actor?: string }
  ): Promise<{ origin: string; document: string; token: string; readOnly: boolean }> => {
    const launcher = path.join(rootDir, "server/managed.py");
    await access(launcher).catch(() => {
      throw new Error(
        `Cannot locate Besprited document launcher at ${launcher}. Set bespritedRoot or BESPRITED_ROOT.`
      );
    });
    await access(workerPath, constants.X_OK).catch(() => {
      throw new Error(
        `Cannot execute besprited-document-server at ${workerPath}. Set workerPath or BESPRITED_WORKER.`
      );
    });
    const bundle = resolveWebDir();
    return new Promise((resolve, reject) => {
      const child = execFile(
        pythonPath,
        ["-B", launcher],
        { timeout: 15_000 },
        (err, stdout, stderr) => {
          if (err) {
            return reject(new Error(stderr.trim().split("\n").at(-1) || err.message));
          }
          try {
            const parsed = JSON.parse(stdout);
            if (!parsed.origin || !parsed.document || !parsed.token) {
              return reject(new Error("Invalid response from managed.py"));
            }
            resolve(parsed);
          } catch {
            reject(new Error("Failed to parse managed.py response"));
          }
        }
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(
        JSON.stringify({
          file: path.resolve(filePath),
          worker: workerPath,
          ...(bundle ? { bundle: path.resolve(bundle), bridge: bridgePath } : {}),
          actor: opts.actor || `server-${randomUUID()}`,
          frontend: true,
          readOnly: opts.readOnly === true,
          ...(opts.create ? { width: opts.create.width, height: opts.create.height } : {}),
        })
      );
    });
  };

  const toPublicGrant = (grant: BespritedGrant): PublicBespritedGrant => ({
    sessionId: grant.id,
    document: grant.document,
    name: grant.name,
    readOnly: grant.readOnly,
    wsPath: `${wsPath}?session=${encodeURIComponent(grant.id)}`,
    expiresAt: grant.expiresAt,
  });

  const sealGrant = async (input: BespritedSealGrantInput): Promise<PublicBespritedGrant> => {
    const now = Date.now();
    const body: Omit<BespritedGrant, "id"> = {
      document: input.document,
      name: input.name,
      filePath: input.filePath,
      upstreamUrl: input.upstreamUrl,
      token: input.token,
      readOnly: input.readOnly === true,
      userSub: input.userSub,
      createdAt: now,
      expiresAt: now + (input.ttlSeconds ? input.ttlSeconds * 1000 : grantTtlMs),
      meta: input.meta,
    };
    const id = input.id || grantStore.encodeGrantId?.(body) || `bwg_${randomBytes(16).toString("hex")}`;
    const grant: BespritedGrant = { id, ...body };
    await grantStore.setGrant(grant);
    return toPublicGrant(grant);
  };

  const getGrant = (id: string) => grantStore.getGrant(id);

  const revokeGrant = async (id: string): Promise<void> => {
    await grantStore.deleteGrant(id);
    const bucket = activeSocketsByGrant.get(id);
    if (bucket) {
      for (const closeFn of Array.from(bucket)) {
        try {
          closeFn();
        } catch {
          // ignore
        }
      }
      activeSocketsByGrant.delete(id);
    }
  };

  const mintTicket = async (grantId: string, userSub?: string) => {
    const grant = await grantStore.getGrant(grantId);
    if (!grant) throw new Error("Unknown or expired Besprited session");
    if (grant.userSub && userSub !== grant.userSub) {
      throw new Error("Forbidden");
    }
    const expiresAt = Math.min(grant.expiresAt, Date.now() + ticketTtlMs);
    const ticketBody: Omit<BespritedTicket, "ticket"> = {
      grantId: grant.id,
      userSub: grant.userSub,
      expiresAt,
    };
    const ticket = grantStore.encodeTicketId?.(ticketBody) || `bwt_${randomBytes(16).toString("hex")}`;
    await grantStore.setTicket({ ticket, ...ticketBody });
    return {
      ticket,
      sessionId: grant.id,
      wsPath: `${wsPath}?session=${encodeURIComponent(grant.id)}&ticket=${encodeURIComponent(ticket)}`,
      token: grant.token,
      document: grant.document,
      name: grant.name,
      readOnly: grant.readOnly,
      expiresAt,
    };
  };

  const openLocalDocument = async (
    filePath: string,
    openOpts: BespritedOpenLocalOptions = {}
  ): Promise<{ grant: BespritedGrant; publicGrant: PublicBespritedGrant }> => {
    const absPath = path.resolve(filePath);
    const acquired = await acquireLocalManagedTicket(absPath, {
      create: openOpts.create,
      readOnly: openOpts.readOnly,
      actor: openOpts.actor,
    });
    const upstreamUrl = acquired.origin.replace(/^http/, "ws") + "/documents";
    const publicGrant = await sealGrant({
      id: openOpts.grantId,
      document: acquired.document,
      name: openOpts.name || path.basename(absPath),
      filePath: absPath,
      upstreamUrl,
      token: acquired.token,
      readOnly: acquired.readOnly,
      userSub: openOpts.userSub,
      meta: openOpts.meta,
    });
    const grant = (await grantStore.getGrant(publicGrant.sessionId))!;
    localDocuments.set(grant.document, { grant, filePath: absPath });
    return { grant, publicGrant };
  };

  const getAssetResponse = async (
    fileName: string,
    ifNoneMatch?: string
  ): Promise<BespritedAssetPayload> => {
    const clean = path.posix.basename(fileName.split("?")[0]);
    if (!clean || clean !== fileName.split("?")[0] || !ALLOWED_ASSETS.has(clean)) {
      return { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } };
    }
    let resolvedPath: string | undefined;
    if (clean === "browser.js" || clean === "bridge.js") {
      if (existsSync(bridgePath)) resolvedPath = bridgePath;
    } else {
      const webDir = resolveWebDir();
      if (webDir) {
        const candidate = path.join(webDir, clean);
        if (existsSync(candidate)) resolvedPath = candidate;
      }
    }
    if (!resolvedPath) {
      return { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } };
    }
    const info = await stat(resolvedPath);
    const etag = `"${createHash("sha256")
      .update(`${BESPRITED_RUNTIME_REVISION}:${clean}:${info.size}:${info.mtimeMs}`)
      .digest("hex")
      .slice(0, 24)}"`;
    const ext = path.extname(clean);
    const headers: Record<string, string> = {
      ...isolationHeaders(),
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      ETag: etag,
      "Cache-Control": "public, max-age=300, must-revalidate",
    };
    if (ifNoneMatch && ifNoneMatch.trim() === etag) {
      return { status: 304, headers };
    }
    const body = await readFile(resolvedPath);
    headers["Content-Length"] = String(body.length);
    return { status: 200, headers, body };
  };

  const handleAssetRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    explicitFileName?: string
  ): Promise<boolean> => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    let fileName = explicitFileName;
    if (!fileName) {
      if (!reqUrl.pathname.startsWith(assetPrefix + "/")) return false;
      fileName = reqUrl.pathname.slice(assetPrefix.length + 1);
    }
    const payload = await getAssetResponse(
      fileName,
      typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"] : undefined
    );
    res.writeHead(payload.status, payload.headers);
    if (payload.status === 200 && payload.body && req.method !== "HEAD") {
      res.end(payload.body);
    } else {
      res.end();
    }
    return true;
  };

  const handleSessionRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    let userSub: string | undefined;
    if (options.authenticate) {
      const authed = await options.authenticate(req);
      if (!authed) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      userSub = authed;
    }

    if (req.method === "GET") {
      const sessionId = reqUrl.searchParams.get("session") || "";
      const rehydrate = reqUrl.searchParams.get("rehydrate") === "1";
      if (!sessionId) {
        sendJson(res, 400, { error: "Missing session parameter" });
        return;
      }
      let grant = rehydrate ? null : await grantStore.getGrant(sessionId);
      if (!grant && options.onRehydrate) {
        grant = await options.onRehydrate({
          sessionId,
          userSub,
          query: reqUrl.searchParams,
          req,
        });
        if (grant) await grantStore.setGrant(grant);
      }
      if (!grant) {
        sendJson(res, 404, { error: "Session not found or expired" });
        return;
      }
      if (grant.userSub && userSub !== grant.userSub) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }
      const minted = await mintTicket(grant.id, userSub);
      sendJson(res, 200, { session: minted });
      return;
    }

    if (req.method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
        return;
      }
      const action = typeof body.action === "string" ? body.action : "";
      if (action === "revoke" && typeof body.sessionId === "string") {
        const grant = await grantStore.getGrant(body.sessionId);
        if (grant && grant.userSub && userSub !== grant.userSub) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        await revokeGrant(body.sessionId);
        sendJson(res, 200, { revoked: true, sessionId: body.sessionId });
        return;
      }
      if (
        (action === "open" || action === "create") &&
        (options.allowHttpDocumentOpen || standaloneMode)
      ) {
        if (typeof body.filePath !== "string" || !body.filePath.trim()) {
          sendJson(res, 400, { error: "Missing filePath" });
          return;
        }
        try {
          const create =
            action === "create"
              ? { width: Number(body.width || 64), height: Number(body.height || 64) }
              : undefined;
          const { publicGrant } = await openLocalDocument(body.filePath, {
            create,
            readOnly: body.readOnly === true,
            userSub,
            name: typeof body.name === "string" ? body.name : undefined,
          });
          const minted = await mintTicket(publicGrant.sessionId, userSub);
          sendJson(res, 200, { session: minted });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      sendJson(res, 400, { error: "Unsupported session action" });
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  };

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<boolean> => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        revision: BESPRITED_RUNTIME_REVISION,
        webBundleReady: Boolean(resolveWebDir()),
        documents: [...localDocuments.values()].map((d) => ({
          document: d.grant.document,
          name: d.grant.name,
        })),
      });
      return true;
    }
    if (reqUrl.pathname === sessionPath) {
      await handleSessionRequest(req, res);
      return true;
    }
    if (reqUrl.pathname.startsWith(assetPrefix + "/")) {
      return handleAssetRequest(req, res);
    }
    return false;
  };

  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<boolean> => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname !== wsPath) return false;

    const sessionId = reqUrl.searchParams.get("session") || "";
    const ticketParam = reqUrl.searchParams.get("ticket") || "";
    const documentParam = reqUrl.searchParams.get("document") || "";

    let grant: BespritedGrant | null = null;
    if (sessionId) {
      grant = await grantStore.getGrant(sessionId);
      if (!grant) {
        writeHttpError(socket, 404, "Session Not Found");
        return true;
      }
      if (ticketParam) {
        let ticketRecord: BespritedTicket | null;
        if (singleUseTickets) {
          if (grantStore.consumeTicket) {
            ticketRecord = await grantStore.consumeTicket(ticketParam);
          } else {
            ticketRecord = await grantStore.getTicket(ticketParam);
            if (ticketRecord) await grantStore.deleteTicket(ticketParam);
          }
        } else {
          ticketRecord = await grantStore.getTicket(ticketParam);
        }
        if (!ticketRecord || ticketRecord.grantId !== grant.id) {
          writeHttpError(socket, 401, "Invalid Ticket");
          return true;
        }
      } else if (options.authenticate) {
        const userSub = await options.authenticate(req);
        if (!userSub || (grant.userSub && userSub !== grant.userSub)) {
          writeHttpError(socket, 401, "Unauthorized");
          return true;
        }
      } else if (grant.userSub) {
        writeHttpError(socket, 401, "Ticket Required");
        return true;
      }
    } else if (documentParam && localDocuments.has(documentParam)) {
      grant = localDocuments.get(documentParam)!.grant;
    } else if (localDocuments.size === 1) {
      grant = [...localDocuments.values()][0].grant;
    } else {
      writeHttpError(socket, 400, "Missing session or document");
      return true;
    }

    let upstreamTarget: string | BespritedUpstreamBridge;
    try {
      upstreamTarget = options.resolveUpstream
        ? await options.resolveUpstream(grant, req)
        : grant.upstreamUrl;
    } catch {
      writeHttpError(socket, 502, "Upstream Unavailable");
      return true;
    }

    // Re-check grant validity after async upstream resolution to close revokeGrant TOCTOU races.
    if (sessionId) {
      const stillValid = await grantStore.getGrant(grant.id);
      if (!stillValid) {
        if (typeof upstreamTarget !== "string") {
          try {
            upstreamTarget.close(1008, "Grant revoked");
          } catch {
            // ignore
          }
        }
        writeHttpError(socket, 401, "Session Revoked");
        return true;
      }
    }

    if (typeof upstreamTarget === "string") {
      let untrack: (() => void) | undefined;
      proxyRawTcpWebSocket(
        req,
        socket,
        head,
        upstreamTarget,
        (closeFn) => {
          untrack = trackSocket(grant!.id, closeFn);
        },
        () => untrack?.()
      );
      return true;
    }

    const wsKey = req.headers["sec-websocket-key"];
    const keyValue = Array.isArray(wsKey) ? wsKey[0] : wsKey;
    if (!keyValue) {
      writeHttpError(socket, 400, "Missing Sec-WebSocket-Key");
      return true;
    }
    const accept = createHash("sha1")
      .update(keyValue + WS_MAGIC_GUID)
      .digest("base64");
    const requestedProtocols = (
      Array.isArray(req.headers["sec-websocket-protocol"])
        ? req.headers["sec-websocket-protocol"].join(",")
        : req.headers["sec-websocket-protocol"] || ""
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const chosenProtocol = requestedProtocols.includes("besprited.v1")
      ? "besprited.v1"
      : undefined;

    const responseLines = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(chosenProtocol ? [`Sec-WebSocket-Protocol: ${chosenProtocol}`] : []),
    ];
    socket.write(responseLines.join("\r\n") + "\r\n\r\n");

    const cleanup = { fn: undefined as (() => void) | undefined };
    const handle = attachWsBridge(socket, head, upstreamTarget, () => cleanup.fn?.());
    cleanup.fn = trackSocket(grant.id, () => handle.close(1008, "Grant revoked"));
    return true;
  };

  const listen = async (
    listenOpts: { host?: string; port?: number } = {}
  ): Promise<BespritedListeningHandle> => {
    standaloneMode = true;
    const host = listenOpts.host ?? "127.0.0.1";
    const port = listenOpts.port ?? 0;

    const mountedDocs: Record<string, PublicBespritedGrant & { token: string }> = {};
    if (options.documents) {
      for (const [alias, filePath] of Object.entries(options.documents)) {
        const { grant, publicGrant } = await openLocalDocument(filePath, {
          name: path.basename(filePath),
        });
        mountedDocs[alias] = { ...publicGrant, token: grant.token };
      }
    }

    const server = http.createServer((req, res) => {
      void handleHttpRequest(req, res).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
        }
      });
    });

    server.on("upgrade", (req, socket, head) => {
      void handleUpgrade(req, socket, head).then((handled) => {
        if (!handled && !socket.destroyed) {
          writeHttpError(socket, 404, "Not Found");
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    activeServers.add(server);

    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    const origin = `http://${displayHost}:${boundPort}`;

    return {
      server,
      host,
      port: boundPort,
      origin,
      wsUrl: `ws://${displayHost}:${boundPort}${wsPath}`,
      documents: mountedDocs,
      async close() {
        activeServers.delete(server);
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  };

  const close = async (): Promise<void> => {
    for (const grantId of Array.from(activeSocketsByGrant.keys())) {
      await revokeGrant(grantId);
    }
    for (const srv of Array.from(activeServers)) {
      activeServers.delete(srv);
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };

  return {
    wsPath,
    assetPrefix,
    sessionPath,
    coep,
    grantStore,
    resolveWebDir,
    isolationHeaders,
    sealGrant,
    getGrant,
    revokeGrant,
    mintTicket,
    openLocalDocument,
    getAssetResponse,
    handleAssetRequest,
    handleSessionRequest,
    handleHttpRequest,
    handleUpgrade,
    listen,
    close,
  };
}
