import { AsyncLocalStorage } from "node:async_hooks";
import { hasControlChars } from "./operations";
import { randomBytes } from "node:crypto";

type Fields = Record<string, string | number>;
type Carrier = { traceparent: string; tracestate?: string; baggage?: string };
type Trace = { carrier: Carrier; collect: (reply: Record<string, unknown>) => void };
const active = new AsyncLocalStorage<Trace>();
export const requestTrace = () => active.getStore();
const id = (bytes: number) => randomBytes(bytes).toString("hex");
const now = () =>
  (
    BigInt(Math.floor(performance.timeOrigin * 1000)) * 1000n +
    BigInt(Math.floor(performance.now() * 1e6))
  ).toString();
const keys = new Set([
  "enduser.id",
  "spellsource.project_id",
  "spellsource.thread_id",
  "spellsource.message_id",
  "spellsource.tool_call_id",
]);
function baggage(raw: unknown): Fields {
  const fields: Fields = {};
  if (typeof raw === "string" && raw.length <= 8192)
    for (const piece of raw.split(",")) {
      const [key, value] = piece
        .split(";")[0]
        .split("=", 2)
        .map((x) => x.trim());
      if (!keys.has(key) || !value) continue;
      try {
        const decoded = decodeURIComponent(value);
        if (
          encodeURIComponent(decoded).length <= 512 &&
          decoded.length <= 128 &&
          !hasControlChars(decoded, true)
        )
          fields[key] = decoded;
      } catch {
        /* Ignore malformed percent escapes. */
      }
    }
  return fields;
}
function attributes(fields: Fields) {
  return Object.entries(fields).map(([key, v]) => ({
    key,
    value: typeof v === "number" ? { intValue: String(v) } : { stringValue: v },
  }));
}
const childName =
  /^besprited\.(document\.(acquire|join|status|layers|receipt|paint|structure|lua|import-layer|discard|undo|redo|recover|recover-stroke|inspect|render|save|history|unknown)|worker\.(S1|luau|lua-state|layers|inspect|render-rgba|save|paint|ping|unknown)|gateway\.control)$/;
export async function tracedTool(
  tool: string,
  metadata: unknown,
  run: () => Promise<Record<string, unknown>>,
) {
  const meta = (metadata || {}) as Record<string, unknown>;
  const inline = meta.returnOtelSpans === true || process.env.BESPRITED_OTEL_INLINE === "1";
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const endpoint =
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    (base && base.replace(/\/+$/, "") + "/v1/traces");
  const raw = meta.traceparent ?? process.env.TRACEPARENT;
  if (!inline && !endpoint && !raw) return run();
  const match =
    typeof raw === "string" &&
    /^00-(?!0{32}-)([0-9a-f]{32})-(?!0{16}-)([0-9a-f]{16})-([a-f0-9]{2})$/.exec(raw);
  const traceId = match ? match[1] : id(16);
  const parent = match ? match[2] : undefined;
  const flags = match ? parseInt(match[3], 16) : 1;
  const state = meta.tracestate ?? (meta.traceparent ? undefined : process.env.TRACESTATE);
  const traceState =
    match && typeof state === "string" && /^[\x20-\x7e]{1,512}$/.test(state) ? state : undefined;
  const tags = baggage(meta.baggage ?? process.env.BAGGAGE);
  const root = id(8),
    start = now();
  const carrier: Carrier = {
    traceparent: `00-${traceId}-${root}-${match ? match[3] : "01"}`,
    tracestate: traceState,
    baggage:
      Object.entries(tags)
        .map(([k, v]) => k + "=" + encodeURIComponent(v))
        .join(",") || undefined,
  };
  const span = (
    name: string,
    spanId: string,
    parentSpanId: string | undefined,
    startTimeUnixNano: string,
    endTimeUnixNano: string,
    fields: Fields,
    error: boolean,
  ) => ({
    traceId,
    spanId,
    parentSpanId,
    flags,
    name,
    kind: 1,
    startTimeUnixNano,
    endTimeUnixNano,
    attributes: attributes({ ...tags, ...fields, "besprited.operation": name.split(".").at(-1)! }),
    status: { code: error ? 2 : 1 },
  });
  const spans: ReturnType<typeof span>[] = [];
  const summary: Fields = {};
  // Only reconstruct known timing fields. Never serialize arbitrary peer data,
  // arguments, grants, errors, URLs or image bytes into either exporter.
  const collect = (reply: Record<string, unknown>) => {
    const records = reply._otel;
    delete reply._otel;
    if (!Array.isArray(records) || !(flags & 1)) return;
    const info: Fields = {};
    let owner = root;
    for (const [index, row] of records.slice(0, 128).entries()) {
      if (
        !row ||
        typeof row.name !== "string" ||
        !childName.test(row.name) ||
        typeof row.spanId !== "string" ||
        !/^[0-9a-f]{16}$/.test(row.spanId) ||
        typeof row.startTimeUnixNano !== "string" ||
        !/^\d{19}$/.test(row.startTimeUnixNano) ||
        typeof row.endTimeUnixNano !== "string" ||
        !/^\d{19}$/.test(row.endTimeUnixNano)
      )
        continue;
      if (index === 0) {
        if (typeof row.document === "string" && /^[\w.:-]{1,128}$/.test(row.document))
          info["besprited.document_id"] = row.document;
        for (const [src, key] of [
          ["revision", "revision"],
          ["saved", "saved_revision"],
          ["pixels", "pixel_count"],
        ]) {
          if (Number.isSafeInteger(row[src]) && row[src] >= 0) info["besprited." + key] = row[src];
        }
        Object.assign(summary, info);
      }
      if (spans.length < 512)
        spans.push(
          span(
            row.name,
            row.spanId,
            owner,
            row.startTimeUnixNano,
            row.endTimeUnixNano,
            info,
            row.error === true,
          ),
        );
      if (index === 0) owner = row.spanId;
    }
  };
  const result = await active.run({ carrier, collect }, run);
  if (flags & 1)
    spans.unshift(
      span("besprited.mcp." + tool, root, parent, start, now(), summary, result.isError === true),
    );
  if (inline) return { ...result, _meta: { ...(result._meta as object), otelSpans: spans } };
  if (endpoint && spans.length) {
    const body = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: attributes({ "service.name": "besprited-mcp" }) },
          scopeSpans: [{ scope: { name: "besprited" }, spans }],
        },
      ],
    });
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(1500),
      });
      await response.body?.cancel();
    } catch {
      /* Telemetry must not fail an edit or retry a mutation. */
    }
  }
  return result;
}
