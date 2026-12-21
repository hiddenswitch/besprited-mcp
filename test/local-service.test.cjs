const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");
function client(t, dir, ...args) {
  const env = { ...process.env };
  for (const key of [
    "BESPRITED_DOCUMENT_URL",
    "BESPRITED_DOCUMENT_TOKEN",
    "BESPRITED_DOCUMENT_ID",
    "BESPRITED_FILE",
    "BESPRITED_OUT",
    "BESPRITED_COPY_OUT",
    "BESPRITED_SOCKET",
    "BESPRITED_MIRROR",
    "BESPRITED_HEADED",
  ])
    delete env[key];
  const proc = spawn(process.execPath, [path.resolve(__dirname, "../dist/cli.js"), ...args], {
    cwd: dir,
    env: {
      ...env,
      PATH: dir + path.delimiter + env.PATH,
      DISPLAY: ":test",
      BESPRITED_STATE_DIR: path.join(dir, "state"),
      BESPRITED_IDLE_SECONDS: "6",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => proc.stdin.end());
  let id = 0;
  const replies = new Map();
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const r = JSON.parse(line);
    replies.get(r.id)(r.result);
    replies.delete(r.id);
  });
  proc.on("exit", () => {
    for (const cb of replies.values()) cb(null);
  });
  const call = async (name, args = {}) => {
    const result = await new Promise((resolve) => {
      replies.set(++id, resolve);
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "besprited_" + name, arguments: args },
        }) + "\n",
      );
    });
    if (!result || result.isError)
      throw Error(name + " " + (result?.content?.[0]?.text || "client closed"));
    return name === "capture" ? result.content : result.structuredContent || result.content;
  };
  call.end = () => proc.stdin.end();
  return call;
}
// Exercise messages from the active Besprited window, never the hidden host buttons.
async function tabEvent(page, action, index) {
  const id = await page.locator("[data-doc]").nth(index).getAttribute("data-doc");
  const editor = await (await page.locator("iframe:visible").elementHandle()).contentFrame();
  await editor.evaluate(({ action, id }) => {
    parent.postMessage({type:"besprited-tab",action,id},location.origin);
  }, { action, id });
}
test("local writers, editor tabs and independent clients", { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "managed-"));
  const a = client(t, dir),
    b = client(t, dir);
  const create = { filePath: "first.aseprite", width: 32, height: 32 };
  const first = await a("create", create);
  assert.equal(first.revision, 0);
  await assert.rejects(b("create", create), /already/);
  const second = await b("open", { filePath: "first.aseprite" });
  assert.equal(first.backend, second.backend);
  assert.equal(first.document, second.document);
  const paint = (x, layer = 0) => ({
    layer,
    frame: 0,
    pixels: [{ x, y: 1, rgba: [253, 12, 34, 255] }],
  });
  await a("paint", paint(1));
  assert.equal((await b("status")).saved, 1);
  await b("structure", {
    kind: "add-layer",
    expectedRevision: 1,
    parent: -1,
    after: 0,
    name: "Notes",
  });
  await a("paint", paint(2, 1));
  await b("review_notes");
  await a("save", { expectedRevision: 3 });
  const one = await a("open_browser", { launch: false });
  // Exercise desktop dispatch without opening the developer's own browser.
  fs.writeFileSync(
    path.join(dir, "xdg-open"),
    '#!/bin/sh\ncase "$1" in http://127.0.0.1:*/local#document=*) touch dispatched;; esac\n',
    { mode: 0o700 },
  );
  const other = await b("open_browser");
  assert.equal(other.launchRequested, true);
  for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, "dispatched")); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(path.join(dir, "dispatched")));
  assert.ok(one.joinUrl !== other.joinUrl);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
    args: ["--use-angle=swiftshader", "--enable-webgl"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage(),
    watch = await browser.newPage();
  const ready = async (p, n, rev) =>
    p.waitForFunction(
      ([n, rev]) =>
        sessions.size === n &&
        sessions.get(active)?.opened &&
        sessions.get(active).session.editor.getRevision() === rev,
      [n, rev],
      { timeout: 20000 },
    );
  await Promise.all(
    [
      [page, one],
      [watch, other],
    ].map(async ([p, ticket]) => {
      p.on("pageerror", (e) => console.error(e.message));
      await p.goto(ticket.joinUrl);
      await ready(p, 1, 3);
      assert.equal(new URL(p.url()).hash, "");
    }),
  );
  const next = await b("create", { ...create, filePath: "second.aseprite" });
  assert.notEqual(next.backend, one.backend);
  const two = await b("open_browser", { launch: false });
  page.once("dialog", (dialog) => dialog.accept(two.joinUrl));
  if (await page.locator("header[native]").count()) {
    assert.equal(await page.locator("header").isVisible(),false);
    await tabEvent(page, "menu", 0);
  }
  await page.click("#join");
  await ready(page, 2, 0);
  await a("paint", paint(3, 1));
  await ready(watch, 1, 4);
  await b("paint", paint(4));
  await ready(page, 2, 1);
  await tabEvent(page, "select", 0);
  await ready(page, 2, 4);
  const inspect = async (p) =>
    p.evaluate(async () => {
      const s = sessions.get(active).session;
      const r = await s.editor.executeOperation({
        action: "inspect-document",
        query: { mode: "composite", x: 0, y: 1, width: 6, height: 1 },
      });
      return Array.from(new Uint8Array(r.rawBytes)).filter((_, i) => i % 4 === 3);
    });
  assert.deepEqual(await inspect(page), [0, 255, 255, 255, 0, 0]);
  await page.evaluate(async () => {
    const s = sessions.get(active).session;
    await s.submit({ action: "paint", native: true, frame: 0, pixels: [[1, 5, 1, 0xff220cfd]] });
    await s.submit({ action: "save" });
  });
  await ready(watch, 1, 5);
  assert.equal((await a("status")).saved, 5);
  assert.equal((await b("status")).revision, 1);
  await tabEvent(page, "close", 0);
  await ready(page, 1, 1);
  assert.deepEqual(await inspect(page), [0, 0, 0, 0, 255, 0]);
  const reader = await browser.newPage();
  const readOnly = await a("open_browser", {launch:false, readOnly:true});
  await reader.goto(readOnly.joinUrl);
  await ready(reader, 1, 5);
  assert.equal(await reader.title(), "first.aseprite · Besprited");
  assert.deepEqual(await reader.evaluate(() => {
    const tab = sessions.get(active);
    return [tab.canEdit, tab.canSave];
  }), [false, false]);
  await assert.rejects(reader.evaluate(() => sessions.get(active).session.submit({action:"save"})), /Export denied/);
  await browser.close();
  await a("paint", paint(6));
  assert.equal((await a("status")).saved, 6);
  await b("open", { filePath: create.filePath });
  const r = await b("capture");
  const png = PNG.sync.read(Buffer.from(r.find((x) => x.type === "image").data, "base64"));
  assert.equal(png.data[4 * (32 + 5)], 253);
  assert.equal((await b("status")).revision, 6);
});

test(
  "parallel cold open, private browser launch and journal restart",
  { timeout: 45000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "managed-"));
    const filePath = "restart.ase";
    const seed = client(t, dir);
    const created = await seed("create", { filePath, width: 16, height: 16 });
    await seed("paint", { layer: 0, pixels: [{ x: 0, y: 0, rgba: [12, 34, 56, 255] }] });
    seed.end();
    await new Promise((r) => setTimeout(r, 8500));
    await assert.rejects(fetch(created.backend + "/local"));
    const a = client(t, dir),
      b = client(t, dir, "--file", filePath);
    const [left, right] = await Promise.all([a("open", { filePath }), b("status")]);
    assert.equal(left.saved, 1);
    assert.equal(right.revision, 1);
    assert.equal(left.backend, right.backend);
    assert.equal(left.generation, created.generation);
    assert.equal(left.document, created.document);
    assert.equal(
      (await fetch(left.backend + "/local", { headers: { origin: "https://example.invalid" } }))
        .status,
      403,
    );
    await assert.rejects(a("open", { filePath: "missing.ase" }));
    assert.equal((await a("status")).document, created.document);
    await assert.rejects(a("create", { filePath: "new.ase", width: 0, height: 10 }));
    assert.equal(fs.existsSync(path.join(dir, "new.ase")), false);
    const first = await a("open_browser", { launch: false });
    assert.equal(new URL(first.joinUrl).origin, left.backend);
    assert.equal(new URL(first.joinUrl).search, "");
  },
);

test("paired screen receives only selected files", {
  skip: !process.env.BESPRITED_FRONTEND_TEST,
  timeout: 90000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || process.cwd(), "screen-"));
  const call = client(t, dir);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/google-chrome",
    args: ["--use-angle=swiftshader", "--enable-webgl"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on("pageerror", err => console.error(err.message));
  await page.goto(process.env.BESPRITED_FRONTEND_TEST);
  await page.waitForFunction(() => document.querySelector("section strong")?.textContent.length === 12);
  const code = await page.locator("section strong").textContent();
  const spectator = await browser.newPage();
  await spectator.goto(process.env.BESPRITED_FRONTEND_TEST);
  await spectator.waitForFunction(() => document.querySelector("section strong")?.textContent.length === 12);
  assert.equal(await page.locator("[data-doc]").count(), 0);
  const create = filePath => call("create", {filePath, width: 16, height: 16});
  await create("one.aseprite");
  const {frontend} = await call("frontend", {frontend: code, readOnly:true});
  await assert.rejects(call("frontend", {frontend}), /before changing/);
  await assert.rejects(call("frontend", {frontend: code}), /unavailable/);
  const ready = (count, rev) => page.waitForFunction(([n, r]) =>
    sessions.size === n && sessions.get(active)?.opened &&
    sessions.get(active).session.editor.getRevision() === r, [count, rev], {timeout: 20000});
  await ready(1, 0);
  assert.equal(await page.title(), "one.aseprite · Besprited");
  assert.equal(await page.locator("header").isVisible(), false);
  assert.equal(await page.evaluate(() => sessions.get(active).canEdit), false);
  await call("paint", {frame: 0, layer: 0, pixels: [{x: 1, y: 2, rgba: [255, 0, 0, 255]}]});
  await ready(1, 1);
  await create("two.aseprite");
  await call("frontend", {frontend});
  await ready(2, 0);
  assert.equal(await page.title(), "two.aseprite · Besprited");
  assert.equal(await page.evaluate(() => sessions.get(active).canEdit), true);
  assert.equal(await spectator.locator("[data-doc]").count(), 0);
  await page.evaluate(async () => {
    const s = sessions.get(active).session;
    await s.submit({ action: "paint", native: true, frame: 0, pixels: [[0, 5, 1, 0xff220cfd]] });
    await s.submit({ action: "save" });
  });
  assert.equal((await call("status")).saved, 1);
  await call("frontend", {frontend, action: "close"});
  await ready(1, 1);
  assert.deepEqual(await page.locator("[data-doc]").allTextContents(), ["one.aseprite"]);
  await call("frontend", {frontend, action: "disconnect"});
  await page.getByText(/Disconnected ·/).waitFor();
  await assert.rejects(call("frontend", {frontend}), /unavailable/);
});
