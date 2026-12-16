import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { EditorAction, EditorCommand, EditorOperationReply } from "./operations";

export interface EditorSessionRef {
  project: string;
  asset: string;
  card?: string;
  texture?: string;
}

export type RegisteredEditor<TRef extends EditorSessionRef = EditorSessionRef> = TRef & {
  session: string;
};

export interface EditorSessionStore<TRef extends EditorSessionRef = EditorSessionRef> {
  open(owner: string, ref: TRef, ttlSeconds: number): Promise<string>;
  close(owner: string, project: string, session: string): Promise<void>;
  poll(
    owner: string,
    project: string,
    session: string,
    ttlSeconds: number
  ): Promise<EditorCommand | null | undefined>;
  answer(
    owner: string,
    project: string,
    session: string,
    id: string,
    reply: EditorOperationReply,
    resultTtlSeconds: number
  ): Promise<boolean>;
  listLive(owner: string, project: string, ttlSeconds: number): Promise<Array<RegisteredEditor<TRef>>>;
  enqueuePending(
    owner: string,
    project: string,
    session: string,
    command: EditorCommand,
    commandTtlSeconds: number
  ): Promise<boolean>;
  consumeResult(
    owner: string,
    project: string,
    session: string,
    id: string
  ): Promise<EditorOperationReply | null>;
}

export interface RedisPipelineLike {
  set(key: string, value: string, exMode: "EX", seconds: number): this;
  zadd(key: string, score: number, member: string): this;
  expire(key: string, seconds: number): this;
  del(key: string): this;
  zrem(key: string, member: string): this;
  zremrangebyscore(key: string, min: number, max: number): this;
  exec(): Promise<unknown>;
}

export interface RedisLike {
  multi(): RedisPipelineLike;
  expire(key: string, seconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    exMode: "EX",
    seconds: number,
    nxMode: "NX"
  ): Promise<string | null>;
  getdel(key: string): Promise<string | null>;
  zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]>;
  mget(...keys: string[]): Promise<Array<string | null>>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

interface InMemoryLease<TRef> {
  ref: TRef;
  expiresAt: number;
  updatedAt: number;
  pending?: { command: EditorCommand; expiresAt: number };
  results: Map<string, { reply: EditorOperationReply; expiresAt: number }>;
}

export class InMemoryEditorSessionStore<TRef extends EditorSessionRef = EditorSessionRef>
  implements EditorSessionStore<TRef>
{
  private readonly roots = new Map<string, Map<string, InMemoryLease<TRef>>>();

  private rootKey(owner: string, project: string): string {
    return `${owner}:${project}`;
  }

  private getLease(owner: string, project: string, session: string): InMemoryLease<TRef> | undefined {
    const group = this.roots.get(this.rootKey(owner, project));
    if (!group) return undefined;
    const entry = group.get(session);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      group.delete(session);
      return undefined;
    }
    return entry;
  }

  async open(owner: string, ref: TRef, ttlSeconds: number): Promise<string> {
    const session = randomUUID();
    const key = this.rootKey(owner, ref.project);
    let group = this.roots.get(key);
    if (!group) {
      group = new Map();
      this.roots.set(key, group);
    }
    const now = Date.now();
    group.set(session, {
      ref,
      updatedAt: now,
      expiresAt: now + ttlSeconds * 1000,
      results: new Map(),
    });
    return session;
  }

  async close(owner: string, project: string, session: string): Promise<void> {
    this.roots.get(this.rootKey(owner, project))?.delete(session);
  }

  async poll(
    owner: string,
    project: string,
    session: string,
    ttlSeconds: number
  ): Promise<EditorCommand | null | undefined> {
    const entry = this.getLease(owner, project, session);
    if (!entry) return undefined;
    const now = Date.now();
    entry.updatedAt = now;
    entry.expiresAt = now + ttlSeconds * 1000;
    if (entry.pending && entry.pending.expiresAt <= now) {
      entry.pending = undefined;
    }
    return entry.pending ? entry.pending.command : null;
  }

  async answer(
    owner: string,
    project: string,
    session: string,
    id: string,
    reply: EditorOperationReply,
    resultTtlSeconds: number
  ): Promise<boolean> {
    const entry = this.getLease(owner, project, session);
    if (!entry || !entry.pending) return false;
    const now = Date.now();
    if (entry.pending.expiresAt <= now || entry.pending.command.id !== id) {
      return false;
    }
    entry.pending = undefined;
    entry.results.set(id, { reply, expiresAt: now + resultTtlSeconds * 1000 });
    return true;
  }

  async listLive(
    owner: string,
    project: string,
    ttlSeconds: number
  ): Promise<Array<RegisteredEditor<TRef>>> {
    const group = this.roots.get(this.rootKey(owner, project));
    if (!group) return [];
    const now = Date.now();
    const minUpdated = now - ttlSeconds * 1000;
    const live: Array<RegisteredEditor<TRef>> = [];
    for (const [session, entry] of group.entries()) {
      if (entry.expiresAt <= now || entry.updatedAt < minUpdated) {
        if (entry.expiresAt <= now) group.delete(session);
        continue;
      }
      live.push({ ...entry.ref, session });
    }
    return live;
  }

  async enqueuePending(
    owner: string,
    project: string,
    session: string,
    command: EditorCommand,
    commandTtlSeconds: number
  ): Promise<boolean> {
    const entry = this.getLease(owner, project, session);
    if (!entry) return false;
    const now = Date.now();
    if (entry.pending && entry.pending.expiresAt > now) {
      return false;
    }
    entry.pending = { command, expiresAt: now + commandTtlSeconds * 1000 };
    return true;
  }

  async consumeResult(
    owner: string,
    project: string,
    session: string,
    id: string
  ): Promise<EditorOperationReply | null> {
    const group = this.roots.get(this.rootKey(owner, project));
    const entry = group?.get(session);
    if (!entry) return null;
    const stored = entry.results.get(id);
    if (!stored) return null;
    entry.results.delete(id);
    if (stored.expiresAt <= Date.now()) return null;
    return stored.reply;
  }
}

const REDIS_ANSWER_LUA =
  "local p=redis.call('get',KEYS[1]); if not p or cjson.decode(p).id~=ARGV[1] then return 0 end; " +
  "redis.call('set',KEYS[2],ARGV[2],'EX',tonumber(ARGV[3])); redis.call('del',KEYS[1]); return 1";

export class RedisEditorSessionStore<TRef extends EditorSessionRef = EditorSessionRef>
  implements EditorSessionStore<TRef>
{
  constructor(
    private readonly redis: RedisLike,
    private readonly keyPrefix = "workshop:besprited"
  ) {}

  private home(owner: string, project: string): string {
    return `${this.keyPrefix}:${owner}:${project}`;
  }

  private lease(root: string, session: string): string {
    return `${root}:session:${session}`;
  }

  async open(owner: string, ref: TRef, ttlSeconds: number): Promise<string> {
    const root = this.home(owner, ref.project);
    const session = randomUUID();
    await this.redis
      .multi()
      .set(this.lease(root, session), JSON.stringify(ref), "EX", ttlSeconds)
      .zadd(root, Date.now(), session)
      .expire(root, ttlSeconds)
      .exec();
    return session;
  }

  async close(owner: string, project: string, session: string): Promise<void> {
    const root = this.home(owner, project);
    await this.redis.multi().del(this.lease(root, session)).zrem(root, session).exec();
  }

  async poll(
    owner: string,
    project: string,
    session: string,
    ttlSeconds: number
  ): Promise<EditorCommand | null | undefined> {
    const root = this.home(owner, project);
    const key = this.lease(root, session);
    if (!(await this.redis.expire(key, ttlSeconds))) return undefined;
    await this.redis
      .multi()
      .zremrangebyscore(root, 0, Date.now() - 1000 * ttlSeconds)
      .zadd(root, Date.now(), session)
      .expire(root, ttlSeconds)
      .exec();
    const packet = await this.redis.get(`${key}:pending`);
    return packet ? (JSON.parse(packet) as EditorCommand) : null;
  }

  async answer(
    owner: string,
    project: string,
    session: string,
    id: string,
    reply: EditorOperationReply,
    resultTtlSeconds: number
  ): Promise<boolean> {
    const key = this.lease(this.home(owner, project), session);
    return (
      (await this.redis.eval(
        REDIS_ANSWER_LUA,
        2,
        `${key}:pending`,
        `${key}:result:${id}`,
        id,
        JSON.stringify(reply),
        String(resultTtlSeconds)
      )) === 1
    );
  }

  async listLive(
    owner: string,
    project: string,
    ttlSeconds: number
  ): Promise<Array<RegisteredEditor<TRef>>> {
    const root = this.home(owner, project);
    const sessions = await this.redis.zrangebyscore(root, Date.now() - 1000 * ttlSeconds, "+inf");
    if (!sessions.length) return [];
    const refs = await this.redis.mget(...sessions.map((id) => this.lease(root, id)));
    return refs.flatMap((raw, i) =>
      raw ? [{ ...(JSON.parse(raw) as TRef), session: sessions[i]! }] : []
    );
  }

  async enqueuePending(
    owner: string,
    project: string,
    session: string,
    command: EditorCommand,
    commandTtlSeconds: number
  ): Promise<boolean> {
    const key = this.lease(this.home(owner, project), session);
    return Boolean(
      await this.redis.set(
        `${key}:pending`,
        JSON.stringify(command),
        "EX",
        commandTtlSeconds,
        "NX"
      )
    );
  }

  async consumeResult(
    owner: string,
    project: string,
    session: string,
    id: string
  ): Promise<EditorOperationReply | null> {
    const key = this.lease(this.home(owner, project), session);
    const raw = await this.redis.getdel(`${key}:result:${id}`);
    return raw ? (JSON.parse(raw) as EditorOperationReply) : null;
  }
}

export interface EditorSessionBrokerOptions {
  liveSeconds?: number;
  commandSeconds?: number;
  pollIntervalMs?: number;
}

export function createEditorSessionBroker<TRef extends EditorSessionRef = EditorSessionRef>(
  store: EditorSessionStore<TRef>,
  options?: EditorSessionBrokerOptions
) {
  const liveSeconds = options?.liveSeconds ?? 30;
  const commandSeconds = options?.commandSeconds ?? 60;
  const pollIntervalMs = options?.pollIntervalMs ?? 300;

  return {
    openEditor(owner: string, ref: TRef): Promise<string> {
      return store.open(owner, ref, liveSeconds);
    },
    closeEditor(owner: string, project: string, session: string): Promise<void> {
      return store.close(owner, project, session);
    },
    pollEditor(
      owner: string,
      project: string,
      session: string
    ): Promise<EditorCommand | null | undefined> {
      return store.poll(owner, project, session, liveSeconds);
    },
    answerEditor(
      owner: string,
      project: string,
      session: string,
      id: string,
      reply: EditorOperationReply
    ): Promise<boolean> {
      return store.answer(owner, project, session, id, reply, commandSeconds);
    },
    async runEditorOperation(
      owner: string,
      project: string,
      card: string,
      asset: string | undefined,
      action: EditorAction
    ): Promise<{ editor: RegisteredEditor<TRef>; id: string; png: string; revision?: number }> {
      const editors = await store.listLive(owner, project, liveSeconds);
      const matches = editors.filter((editor) =>
        asset ? editor.asset === asset : card === "active" || editor.card === card
      );
      if (!matches.length) {
        throw new Error("Open the artwork in Besprited to edit or capture its live viewport.");
      }
      if (matches.length !== 1) {
        throw new Error(
          "Several editors match. Choose an asset key or close the other view of this artwork: " +
            matches.map((m) => m.asset).join(", ")
        );
      }
      const editor = matches[0]!;
      const id = randomUUID();
      const command: EditorCommand = { ...action, id };
      if (!(await store.enqueuePending(owner, project, editor.session, command, commandSeconds))) {
        throw new Error("An editor operation is already in progress.");
      }
      const deadline = Date.now() + commandSeconds * 1000;
      while (Date.now() < deadline) {
        const reply = await store.consumeResult(owner, project, editor.session, id);
        if (reply) {
          if ("error" in reply) throw new Error(reply.error);
          return { editor, id, ...reply };
        }
        await delay(pollIntervalMs);
      }
      throw new Error(
        "Besprited did not acknowledge the operation. Reopen the document to inspect its saved state before retrying."
      );
    },
  };
}
