const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const { BespritedMcpServer, createDocumentBackend } = require("../dist");
const { localBackend } = require("../dist/local");
const { requestTrace } = require("../dist/telemetry");

const traceId = "a".repeat(32),
  parent = "b".repeat(16);
const meta = {
  traceparent: "00-" + traceId + "-" + parent + "-01",
  tracestate: "vendor=test",
  baggage:
    "enduser.id=A%20B,spellsource.project_id=P,spellsource.message_id=M,spellsource.thread_id=T,spellsource.tool_call_id=C,token=secret",
  returnOtelSpans: true,
};
function client(backend) {
  const server = new BespritedMcpServer({ backend });
  return async (name, args = {}, _meta = meta) => {
    const { result } = await server.handlePayload({
      jsonrpc: "2.0",
      method: "tools/call",
      id: 1,
      params: { name: "besprited_" + name, arguments: args, _meta },
    });
    assert.ok(result);
    return result;
  };
}
const attrs = (s) =>
  Object.fromEntries(
    s.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]),
  );

test("isolated carriers, bounded fields, direct OTLP JSON and zero-egress inline precedence", async (t) => {
  const received = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const b of req) text += b;
    received.push([req.url, JSON.parse(text).resourceSpans[0].scopeSpans[0].spans]);
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const env = { ...process.env };
  t.after(() => {
    process.env = env;
  });
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = base + "/";
  delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  delete process.env.BESPRITED_OTEL_INLINE;
  process.env.TRACEPARENT = meta.traceparent;
  process.env.BAGGAGE = meta.baggage;
  const call = client({
    async getStatus() {
      await new Promise((r) => setImmediate(r));
      return { ...requestTrace().carrier, token: "secret", png: "Q".repeat(4096) };
    },
  });
  const [a, b] = await Promise.all([
    call("status"),
    call("status", {}, { ...meta, traceparent: meta.traceparent.replace(traceId, "c".repeat(32)) }),
  ]);
  for (const [result, id] of [
    [a, traceId],
    [b, "c".repeat(32)],
  ]) {
    const [span] = result._meta.otelSpans;
    assert.equal(span.traceId, id);
    assert.equal(span.parentSpanId, parent);
    assert.equal(result.structuredContent.traceparent, "00-" + id + "-" + span.spanId + "-01");
    assert.equal(result.structuredContent.tracestate, "vendor=test");
    assert.equal(attrs(span)["enduser.id"], "A B");
    assert.equal(attrs(span)["spellsource.tool_call_id"], "C");
    assert.doesNotMatch(JSON.stringify(result._meta), /secret|Q{20}/);
    assert.doesNotMatch(result.structuredContent.baggage, /secret/);
  }
  process.env.BESPRITED_OTEL_INLINE = "1";
  assert.equal((await call("status", {}, {}))._meta.otelSpans[0].traceId, traceId);
  assert.equal(received.length, 0);
  delete process.env.BESPRITED_OTEL_INLINE;
  assert.equal((await call("status", {}, {}))._meta, undefined);
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = base + "/traces";
  await call("status", {}, {});
  assert.deepEqual(
    received.map((x) => x[0]),
    ["/v1/traces", "/traces"],
  );
  assert.equal(received[0][1][0].parentSpanId, parent);
  assert.doesNotMatch(JSON.stringify(received), /secret|Q{20}/);
});

test(
  "managed widget, denied edits and child spans from a real worker",
  { skip: !process.env.BESPRITED_WORKER, timeout: 30000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "otel-"));
    process.env.BESPRITED_STATE_DIR = path.join(dir, "state");
    process.env.BESPRITED_IDLE_SECONDS = "5";
    const backend = localBackend(process.env.BESPRITED_DIR);
    t.after(() => backend.close());
    const call = client(backend);
    const created = await call("create", {
      filePath: path.join(dir, "sprite.aseprite"),
      width: 16,
      height: 16,
    });
    const names = created._meta.otelSpans.map((s) => s.name);
    for (const name of ["document.acquire", "document.join", "document.status", "worker.layers"])
      assert.ok(names.includes("besprited." + name), names.join(","));
    const grant = await call("connect_widget", { readOnly: true });
    const { backend: origin, wsPath, document, token } = grant.structuredContent;
    assert.ok(!JSON.stringify([grant.content, grant._meta]).includes(token));
    const peer = await createDocumentBackend({
      url: origin.replace("http", "ws") + wsPath,
      document,
      token,
    });
    t.after(() => peer.close());
    const pixels = { frame: 0, layer: 0, pixels: [{ x: 1, y: 2, rgba: [255, 0, 0, 255] }] };
    const denied = await client(peer)("paint", pixels);
    assert.ok(denied.isError);
    assert.ok(
      denied._meta.otelSpans.some(
        (s) => s.name === "besprited.document.paint" && s.status.code === 2,
      ),
    );
    const result = await call("paint", pixels);
    const spans = result._meta.otelSpans;
    const get = (name) => spans.find((s) => s.name === "besprited." + name);
    const root = get("mcp.paint"),
      doc = get("document.paint"),
      worker = get("worker.paint");
    assert.equal(worker.parentSpanId, doc.spanId);
    assert.equal(doc.parentSpanId, root.spanId);
    assert.equal(root.parentSpanId, parent);
    for (const s of [root, doc, worker]) {
      assert.equal(s.traceId, traceId);
      assert.equal(attrs(s)["besprited.document_id"], document);
      assert.equal(attrs(s)["besprited.pixel_count"], "1");
      assert.equal(attrs(s)["besprited.revision"], "1");
      assert.equal(attrs(s)["spellsource.thread_id"], "T");
    }
    const exported = await call("save", { expectedRevision: 1 });
    assert.equal(attrs(exported._meta.otelSpans[0])["besprited.saved_revision"], "1");
    assert.equal((await peer.getStatus()).revision, 1);
  },
);
