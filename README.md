# `@hiddenswitch/besprited-mcp`

MCP opens a native shared document by default. Use it without Chromium, then attach browser editors on demand. The Playwright host, browser MessageChannel bridge, session broker and explicit remote document connections remain available.

## Install from GHCR

Use Docker Engine on Linux AMD64 (x86-64) or ARM64 (AArch64). Docker selects the native image automatically for `latest` and versions starting with `v0.1.1`. The image includes Node, the MCP server, the native Besprited worker and a matching WebAssembly editor. You can draw without a browser. No Node or Python installation is needed on the host.

```sh
docker pull ghcr.io/hiddenswitch/besprited-mcp:latest
mkdir -p "$HOME/.local/bin"
curl -fsSL https://raw.githubusercontent.com/hiddenswitch/besprited-mcp/main/packaging/besprited-mcp -o "$HOME/.local/bin/besprited-mcp"
chmod +x "$HOME/.local/bin/besprited-mcp"
```

Set your MCP client's command to the installed script and choose the directory containing the art. Replace the example paths with absolute paths on your machine.

```json
{
  "mcpServers": {
    "besprited": {
      "command": "/home/me/.local/bin/besprited-mcp",
      "env": {"BESPRITED_ART": "/home/me/art"}
    }
  }
}
```

The launcher mounts that directory read/write at its original path. Without `BESPRITED_ART` it uses the working directory. It runs with your UID, saves journals in `$XDG_STATE_HOME/besprited/container` (default `~/.local/state/besprited/container`), and uses host networking for the loopback-only editor. Mount only files you intend to edit. Keep the writer's MCP process running while using its browser tabs. Use `besprited_open_browser` with `{"launch":false}` and open the private URL on the same computer. The container has no desktop launcher. Do not share join URLs publicly.

To update, repeat the pull and restart the client. Set `BESPRITED_IMAGE` to pin a tag or digest. The native installation below also supports the legacy Playwright commands.

## Paired browsers

An optional [frontend gateway](gateway/README.md) lets a trusted local MCP operator assign documents to an HTTPS browser. Use `besprited_frontend` with a code supplied directly by the person at that screen. Use `readOnly:true` for a viewer. The default allows edits and saves. Ordinary `besprited_open` and `besprited_create` calls remain private. The gateway runs separately on the MCP host.

## Publication and rebuilds

The Container workflow builds and smoke-tests both images on native GitHub runners. After publishing, it pulls the shared tag anonymously on each architecture and repeats the smoke test. On `main` it pushes `latest` and `sha-<full commit>` to GHCR. Version tags such as `v0.3.0` also publish the matching version. Check MCP tests the client and uploads an npm tarball. The image uses the SHA-256 checked runtime in [packaging/runtime.lock](packaging/runtime.lock).

The [runtime releases](https://github.com/hiddenswitch/besprited-mcp/releases) include the corresponding Besprited source with its submodules and license. To upgrade the worker and editor together, run **Rebuild Besprited runtime** with a full [fork](https://github.com/hiddenswitch/forks-besprited) commit SHA. For a local rebuild run `packaging/build-runtime.sh /absolute/recursive/Besprited /absolute/build-cache` with a fresh writable cache. Publish the AMD64 runtime, source and SHA256SUMS from the release directory as `runtime-<fork SHA>`.

To build ARM64 with the same editor, run **Build ARM64 runtime with the pinned web editor** using the new fork SHA and AMD64 runtime SHA-256 as inputs. With no inputs it uses the current lock file. Upload the resulting `runtime-linux-arm64.tar.gz` and its checksum to the same release. Update `REVISION`, `SHA256` (AMD64) and `SHA256_ARM64` together in the lock file. Test with `docker build -t besprited-mcp .` and `python3 packaging/smoke.py besprited-mcp`.

## Local shared editing

Start `node dist/cli.js` for stdio MCP. With `--file /absolute/path/art.aseprite` it starts or joins that document immediately. Otherwise the first open or create starts the writer. No project manifest, daemon command, port selection or token setup is needed.

| Tool | Example arguments |
|---|---|
| `besprited_create` | `{"filePath":"sketch.aseprite","width":64,"height":64}` |
| `besprited_open` | `{"filePath":"sketch.aseprite"}` |
| `besprited_list_layers` | `{}` |
| `besprited_paint` | `{"layer":0,"pixels":[{"x":2,"y":3,"rgba":[255,80,30,255]}]}` |
| `besprited_capture_region` | `{"x":0,"y":0,"width":8,"height":8,"zoom":8}` |
| `besprited_save` | `{}` |
| `besprited_status` | `{}` |
| `besprited_open_browser` | `{}` to request desktop launch or `{"launch":false,"readOnly":true}` for a private viewer URL |

Creation exclusively writes a one-frame transparent RGBA file with a single editable layer (1–4096 pixels per axis). Paths resolve from the MCP process directory. Open accepts existing regular .ase or .aseprite files. Symlink files and hard links are refused. Shared operations save **in place**. Successful MCP mutations also request export. Read `revision`, `saved` and `pending` to check browser edits. Use `expectedRevision` for guarded writes. Pixel annotations use ordinary shared layers. For a new file after the example paint, use `besprited_structure` with `{"kind":"add-layer","parent":-1,"after":0,"name":"Notes","expectedRevision":1}`, paint with `layerPath:"Notes"` and inspect with `besprited_review_notes`.

Each stdio process targets one file. Opening a different file changes only that client. Other clients can open the original path and subscribe independently. Each browser call issues a separate author identity and returns a **private link** in `joinUrl`. Keep it out of logs, tickets and source control. On Linux with a desktop, `launchRequested` reports whether the OS opener started. Paste the link into a local browser if necessary. To combine documents, right-click the editor tab, choose **Join another file** and paste the other file’s link. Each Besprited tab shows the filename and its own storage and access icons. The linked nodes indicate a network document, the file icon indicates a local document, the pencil means writable and the lock means read-only. Close a tab with its × to disconnect just that replica. Open a fresh link for each additional author or after expiry. Local URLs work on the same machine. For access from another device use the explicit authenticated remote service.

### Native installation from source

Use Node 26 with global WebSocket, Linux, Python 3.11+ and the matching Besprited checkout. Install its `server/requirements.txt` in the interpreter selected by `BESPRITED_PYTHON` (default `python3`). Install dependencies with `corepack yarn install --immutable` and build MCP with `npm run build`. Build the native target `besprited-document-server` as described in Besprited’s `server/README.md`. Browser attachment additionally needs a matching WASM bundle built before opening the file.

- `BESPRITED_ROOT` defaults to the sibling Besprited checkout.
- `BESPRITED_WORKER` defaults to `.local-runtime/besprited-document-server` in this package if installed, otherwise `$BESPRITED_ROOT/build-native/bin/besprited-document-server`.
- `BESPRITED_DIR` selects the directory containing besprited.html, .js, .data and .wasm. Defaults to `.local-runtime/web` or `$BESPRITED_ROOT/build/web/bin`. The optional local runtime paths can be symlinks.
- Keep all clients on the same private state directory. Default `$XDG_STATE_HOME/besprited/mcp` or `~/.local/state/besprited/mcp`. Override with `BESPRITED_STATE_DIR` (0700). The directory contains project data and journals. Preserve it across restarts. Avoid other writers, including external art editors and Git checkouts while the document is managed.
- The writer exits after the last client disconnects and the idle timeout elapses (`BESPRITED_IDLE_SECONDS`, default 900). Reopening the same path restores the journal. A restart invalidates prior join URLs. Credentials expire after 24 hours. Reopen to renew.
- `BESPRITED_DOCUMENT_URL`, `BESPRITED_DOCUMENT_ID` and `BESPRITED_DOCUMENT_TOKEN` still pin the client to a remote writer. A watch socket still selects the existing bridge. Explicit `--playwright`, `--headed`, `--headless` or separate CLI output paths select the legacy browser host.

Run `node --test test/local-service.test.cjs` with the runtime installed and Chrome available. The test uses isolated files, two stdio clients, two browser pages, two backends, Notes, save, idle restart and simultaneous reopen. Desktop dispatch uses a test opener.

## Features & Supported Live Operations

### Non-Mutating Document Inspection & Review Tools
All inspection tools composite or read directly from the in-memory sprite under a read lock without saving, changing focus, scrolling/zooming the SDL viewport, pushing undo entries, or mutating layer visibility:

- **`besprited_list_layers`**: Lists the full nested layer and layer-group hierarchy (`kind: "image" | "group"`, post-order `index`, slash-separated `path` such as `"Interior outlines/In - Board"`, `visible`, `effectiveVisible`, `editable`, `collapsed`).
- **`besprited_capture_region`**: Renders native sprite composite crops and labeled comparison sheets independently of SDL viewport zoom/panels/overlays. Defaults to **`8x` nearest-neighbor integer zoom** (configurable `1..32`, keeping source coordinates native `1x`) and bounds output size (`maxDimension`, default `2048`px) either by clamping integer zoom (reporting `requestedZoom`, `actualZoom`, `zoomReduced`) or tiling (`tile: true`). Supports local `onlyLayers`, `includeLayers`, `excludeLayers` filters, batch `rects`, and `variants`.
- **`besprited_review_notes`**: Reads a hidden or visible annotation layer (default `"Notes"`), clusters nearby strokes/circles (`mergeDistance`, default `24`px) to avoid huge empty union boxes, recolors notes in memory (default `[255, 0, 255, 255]`), and returns paired `CLEAN | NOTES` `8x` crops without modifying the document.
- **`besprited_probe_pixels`**: Returns compact ASCII palette grids with absolute X/Y rulers, transparency, palette legend, histogram, and off-palette detection, plus bottom-to-top per-coordinate layer stack probes (`points: [[x, y], ...]`).
- **`besprited_audit_outlines`**: Non-destructive review candidates for `2x2`, `3x2`, `2x3` blocks, isolated pixels, dangling tips, and optional `mirrorAxisX` horizontal symmetry checks on a layer or group, with an `8x` overlay PNG.
- **`besprited_inspect_fills`**: 4- or 8-connected component and enclosed transparent hole analysis (`bounds`, `area`, `samplePoint`) for stray tiny fills and silhouette gaps.
- **`besprited_validate_groups`**: Full-document group and palette validation (mutually exclusive outline ownership across `"Interior outlines"` and `"Exterior outlines"`, forbidden palette index 0 check on interior outlines, backing-flat coverage with outlines and `"Paper"` locally excluded, and exact palette membership).
- **`besprited_snapshot` / `besprited_compare` / `besprited_preview_patch`**: Save named in-memory snapshots, preview single- or multi-layer patch alternatives purely in memory, and compare live edits with exact changed composite/per-layer pixel counts, per-layer bounds, and `8x` `BEFORE | AFTER | DIFF` sheets.

### Live Editing, Layer Groups & Viewport Operations
- **`besprited_capture`** (`action: "capture"`): Captures the live Besprited SDL editor UI viewport (including panels, zoom, and overlays) as a PNG without modifying the document.
- **`besprited_paint`** (`action: "paint"`): Applies source-grid pixels (`[{ x, y, rgba }]` or `[{ x, y, paletteIndex }]` or shorthand `[[x, y], ...]` with a default color) on `layer` or nested `layerPath` — or multi-layer atomic `batches: [{ layerPath, pixels, rgba? }]` — inside a **single transactional undo step**, supports `expectedRevision` stale-revision guarding, commits losslessly via Besprited's native Save handshake, and returns the updated SDL viewport PNG.
- **`besprited_set_layer_visibility`**: Updates `visible`, `editable`, Timeline `collapsed`, or active `select` on a layer or group by `layerPath` or `layer` index (with optional `save: true`).
- **`besprited_undo` / `besprited_redo`** (`action: "undo" | "redo"`, `steps: 1..32`): Reverts or re-applies N transactional batches, commits the updated `.aseprite` document, and returns the updated SDL viewport PNG.
- **`besprited_save`** (`action: "save"`): Explicitly triggers Besprited's native `Save` / `Save-Copy` handshake (layer groups open and save natively in read-write `save` mode; `save-copy` preserves originals only when unsupported chunks such as tilemaps require conversion).
- **`besprited_open` / `besprited_status`**: Mounts or switches `.ase`/`.aseprite` documents and inspects current paths, conversion state, and save revision.
- **Built-in Pixel-Art & 2:1 Dimetric MCP Resources**:
  - `besprited://guides/drawing` (Derek Yu pixel-art critique & 1x1 native-grid workflow)
  - `besprited://guides/dimetric` (2:1 dimetric `|dx| = 2|dy|` construction & seamless diamond tile spans)

---

## Quick Start (MCP & Game Projects)

### Option A: Single-Process Managed Playwright MCP (`.mcp.json`)

The managed host checks each mounted editor for V4 paint support. With a matching editor it validates and encodes the pixel batches in Node before sending them through Playwright. On browsers with DecompressionStream, the host gzips V4 strings of at least 16,384 characters if the encoded result is smaller. The page restores the original UTF-8 text before handing it to the editor. Older editors receive the same validated pixels as ordinary objects after a JSON transfer. Clients keep using `besprited_paint`. Revision and mount checks run before either transfer, and the editor still resolves layers and palette colors. Shared sessions continue to submit edits to the document server.

The managed host transfers checkpoints of 256 KiB or larger to a dedicated browser worker for upload. It reuses that worker for later saves. If worker creation is unavailable, the host uploads directly. The receiver verifies the current mount, save kind and ASE header. It stages checkpoints asynchronously in upload completion order and rechecks the mount immediately before atomic replacement. Opening another file and running MCP operations wait for already queued checkpoints. A failed write leaves the previous destination intact and subsequent saves can proceed. A save succeeds only after the server reports the new revision. A lost response can leave the result uncertain. Check the file and current revision before retrying. The host never automatically replays a failed upload.

This configuration lets the MCP server manage Chromium directly.

```json
{
  "mcpServers": {
    "besprited": {
      "command": "node",
      "args": [
        "/path/to/besprited-mcp/dist/cli.js",
        "--headless"
      ],
      "env": {
        "BESPRITED_DIR": "/path/to/besprited/web"
      }
    }
  }
}
```

Then call `besprited_open` with `{ "filePath": "/path/to/sprite.aseprite" }` (or pass `--file /path/to/sprite.aseprite --out /path/to/output.aseprite` in `args`). Pass `--headed` (or `BESPRITED_HEADED=1`) to watch edits live on your desktop — headed mode defaults to native window sizing (`viewport: null`) so resizing or maximizing the browser window resizes the editor cleanly (override with `--window-size WxH`, `--maximize`, `--viewport WxH`, or `--dpr <scale>`).

### Option B: Persistent Co-Editing Window + Unix Socket Daemon

Keep a persistent headed Besprited window open so both human artist and MCP agent edit and observe the same live document across agent restarts:

```bash
# Terminal 1: Start the live headed Besprited window + Unix socket bridge
node /path/to/besprited-mcp/dist/cli.js watch \
  --headed \
  --file ./current.aseprite \
  --out ./local-edits.aseprite \
  --socket ./bridge.sock \
  --mirror ./editor.png
```

Configure `.mcp.json` to attach to `./bridge.sock`:

```json
{
  "mcpServers": {
    "besprited": {
      "command": "node",
      "args": [
        "/path/to/besprited-mcp/dist/cli.js",
        "--socket",
        "/path/to/bridge.sock"
      ]
    }
  }
}
```

---

## Subpath Exports for Web Applications (Spellsource Workshop)

- `@hiddenswitch/besprited-mcp` / `@hiddenswitch/besprited-mcp/operations`:
  `editorActions`, `parseEditorAction`, `normalizePaintPixels`, `BESPRITED_RELEASE_VERSION`, `BESPRITED_RELEASE_SHA256`
- `@hiddenswitch/besprited-mcp/browser`:
  `connectBespritedIframe`, `connectPollingEditorSession`, `arrayBufferToPngBase64`
- `@hiddenswitch/besprited-mcp/session`:
  `createEditorSessionBroker`, `RedisEditorSessionStore`, `InMemoryEditorSessionStore`
- `@hiddenswitch/besprited-mcp/install`:
  `ensureBespritedBundle`, `isBespritedInstalled` (and CLI `besprited-install <target-dir>`)
- `@hiddenswitch/besprited-mcp/playwright`:
  `launchBespritedPlaywrightHost`, `callBespritedUnixSocket`
- `@hiddenswitch/besprited-mcp/mcp`:
  `BespritedMcpServer`, `BespritedMcpStdioTransport`, `createSocketMcpBackend`

## Shared documents pilot

Shared browser editors receive document traffic in a dedicated worker so large paint messages leave more time for panning. Hosts that block blob workers fall back to a direct WebSocket. Both paths verify the same checkpoint and revision chain. The worker closes its connection if 128 messages remain undelivered when another arrives. The editor resumes from its last verified revision after a disconnect or when a commit, reply or export reveals missing changes. A gap invalidates queued messages on that connection. The bridge replays the missing changes before retrying outstanding requests with their original IDs and bases. A repeated gap at the same revision, a failed digest check or a policy refusal ends automatic recovery. For large live edits, compatible iframes receive the UTF-8 bytes already verified by the revision digest. Older bundles and retries use the original text. Browserless MCP still connects directly.

Use a matching Besprited source build and follow its server/README.md for private setup. In Node with global WebSocket support, set BESPRITED_DOCUMENT_URL to ws://127.0.0.1:18792/documents or a trusted WSS URL, BESPRITED_DOCUMENT_ID to kitchen or components, and BESPRITED_DOCUMENT_TOKEN to a dedicated agent secret. Run `node dist/cli.js mcp`. This mode takes precedence over the Playwright and socket backends. Each process is scoped to one document. Give the agent read, edit and export rights for automatic save after paint or undo. Capture returns the document composite. The committed, saved and rendered revisions can differ when another peer edits concurrently.

Browser hosts call `connectDocumentIframe` with the same operation interface in both modes.

Set `endpoint.onProgress` to receive `{ revision, saved, pending }` on a shared join, verified commits, peer exports and reconnect. The server must support the optional `watchExports` join flag. The pending count covers committed changes since the last project export. Keep local drafts separate and hide cached counts when `onConnection` reports offline.

```ts
const session = await connectDocumentIframe(iframe, shared
  ? { transport: "network", endpoint: { url, document: documentId, token }, onError }
  : { transport: "in-process", options: { initial, onSave } });
const layers = await session.executeOperation({ action: "list-layers" });
session.close();
```

Each editor queues up to 64 native strokes. Rapid strokes can revisit pixels from that tab's earlier queued gestures. Each submission retains its original base and names only acknowledged predecessors, including on reconnect. A competing write still rejects the entire stroke. A full queue sends the extra gesture to draft recovery. MCP revision guards remain strict.

Shared pixel conflicts return `DocumentPixelConflict` with the current `revision`, zero-based `frame` and sorted `conflictRanges` as `[layer, y, x, length]` rows. The shared MCP backend returns the same fields in the tool error's structured content. A strict stale revision check precedes pixel conflict detection.

The workshop receives `onDraft(draft, discard, persisted)` even if the browser refuses storage. When `persisted` is false, offer the full draft for download before leaving the page. Discard releases an in-memory draft without a database operation. After reload the bridge checks receipts and restores pending strokes in submission order within each session. Timing and sequence fields are encrypted with the draft. Existing records without these fields remain readable.

For a native stroke received through `onDraft`, use `session.previewDraft(draft)` to obtain isolated before/after RGBA crops of the affected layers and their shared revision. On explicit approval call `session.recoverDraft(draft, preview.revision)` to create hidden copies. Only after success should the host invoke the draft discard callback. Keep the draft if the revision, generation or structure check fails. Preview is limited to four megapixels. Recovery uses the original operation ID for deduplication. Do not auto-retry rejected strokes.

A shared pixel undo or redo blocked by another author raises `DocumentUndoConflict`. The workshop offers to place the requested inverse on hidden layers. Custom shared iframe hosts can offer the same choice after an explicit user action with `session.submit({ action: "recover", direction: "undo", expectedRevision: error.recoveryRevision })` for undo, or `direction: "redo"` for redo. Keep the original session and direction. A later edit invalidates the offer. The server uses the author's own journal, creates independent copies of the affected frame, and leaves the live composite unchanged. This is a new structural edit with its own undo and clears the author's redo stack. The stdio MCP tools continue to return conflicts without creating layers automatically.

### Copy a shared region

The shared MCP backend exposes `besprited_copy_region`. Connect to the destination. Read the source revision and generation from `besprited_status` on a source connection. Use `besprited_list_layers` on the destination for the target layer and current revision. For example, to replace a 3 × 2 rectangle on layer 7 with the visible composite from Components, use the following arguments with the Board connection.

```json
{
  "sourceDocument": "components", "sourceRevision": 4, "sourceFrame": 0,
  "x": 0, "y": 0, "width": 3, "height": 2,
  "expectedRevision": 3, "layer": 7, "frame": 0, "destX": 4, "destY": 5
}
```

Include `sourceGeneration` from source status to reject a replaced source document even when the revision matches. The connection uses the destination server and credential, requiring read access on the source and edit access on the destination. Both frames and the layer index are zero-based. The source is read once at the exact source revision. The destination receives one guarded, undoable paint of up to 32,768 pixels. Use `besprited_save` separately to export. A later source edit has no effect on the copied pixels.

This is a flattened replacement. Transparent pixels clear ordinary layers. An indexed target requires exact palette colors and uses its own transparency slot. Duplicate source indices, layer structure and metadata are not transferred. An unavailable color or clipped rectangle rejects the entire edit.

### Shared operations

Use the session for writes. Its editor property accesses the local view. Standalone revisions come from the host save callback. Shared revisions count accepted mutations. Shared paint requires an explicit layer index or unique path. Shared undo and redo operate one transaction at a time. Use `besprited_structure` or the `structure` action for layer, group and frame operations. Refresh the layer tree and supply its revision as `expectedRevision` before sending indices. Moving a frame uses the final zero-based destination in `after`. Select the active layer locally through `session.editor` with select alone. Shared visibility and lock changes use `session.executeOperation`. After a successful join, transient outages retry with a delay capped at eight seconds. Returning online or showing the document wakes a pending retry. Each request expires after 30 seconds. A timeout leaves its outcome uncertain, so check the receipt or current revision before retrying a mutation. Expired requests are removed from automatic replay. Policy denials and invalid resume points end the connection. Browser hosts can supply endpoint.onConnection(state, terminal) for reconnect status and endpoint.onDraft to enable encrypted IndexedDB recovery. Provide a download and call the supplied discard function only when the user chooses to remove a draft.

To run the integration test, build with npm run build in a private checkout, activate the server Python environment and set absolute paths for TMPDIR, BESPRITED_DIR (web bundle), DOCUMENT_HOST (server/documents.py), DOCUMENT_WORKER (native executable), ASEPRITE and CHROMIUM. Optionally set TEST_BOARD and TEST_COMPONENTS to private project copies. Run `node test/shared-document.cjs`. The test uses a disposable workspace and loopback port 28792, overridable with TEST_DOCUMENT_PORT.


Set TEST_WEBKIT=1 for headed Playwright WebKit or TEST_MIXED=1 to run headed Chrome and WebKit together with MCP. Set SHARED_LONG_RESUME=1 to hold a peer offline for 150 commits and verify its queued save includes all 150 commits. Set SHARED_SESSION_SECONDS=30 to force frequent session renewals during a soak. Set SHARED_LATENCY_SAMPLES=100 and SHARED_LATENCY_REPORT to a private JSON path to measure a simulated 50 ms round trip with a remote WebGL pixel probe. Set SHARED_SOAK_MINUTES=72 and SHARED_REPORT to a private report path for the sustained run. The two browser replicas verify each edit while another page switches project tabs. Every 30 seconds the test reconnects a peer, checks all 2,048 painted pixels on both peers and saves all three documents. It queues two overlapping native strokes in each project tab before every save, including the hidden tab. Both files must have unexported edits. The three parallel saves must finish within four seconds. Aseprite then reopens both project copies and checks the exact indexed or RGB pixel against the second stroke. The report records the two revisions and expected pixels per round in `projectSaves`. These are disposable project copies. WebKit on Linux does not establish Safari compatibility.

Set SHARED_STARTUP_RETRY=1 to suppress the first layer response in one editor and both attempts in another. Allow at least 60 seconds. The test checks that the first editor receives an edit made during reload, and the second returns to the verified revision after an explicit tab retry.

For actual tab suspension, set SHARED_FREEZE_SECONDS=930 on a headed test display with CHROMIUM pointing to Chrome. The harness starts a separate temporary Chrome profile on loopback with focus emulation disabled. It freezes a background tab, applies two MCP changes across the default 900-second session expiry, then verifies freeze and resume events, a replacement socket, the final pixel and the saved revision. For a shorter run set SHARED_SESSION_SECONDS=30 and SHARED_FREEZE_SECONDS=38. Use a test timeout longer than the freeze plus browser setup and teardown.

### Indexed paint and preview

Run `npm run build` and use a matching Besprited web bundle via `BESPRITED_DIR`. Update both the watch daemon and the stdio client. For shared sessions use the matching worker, Python service and browser bridge. Version .7 cannot apply indexed paint.

Read `indexed`, `transparentIndex`, the target layer and the revision from `besprited_list_layers`. Send the same paint payload to `besprited_preview_patch`, then send just its `previewId` to `besprited_paint`. This example assumes an indexed document at revision 12 with transparent slot 42 and a translucent color in the active frame palette.

```json
{
  "expectedRevision": 12,
  "paletteIndex": 42,
  "batches": [
    {"layerPath": "Invite/Card", "pixels": [[0, 0], {"x": 1, "y": 0, "paletteIndex": 9}]},
    {"layer": 2, "rgba": [15, 25, 35, 85], "pixels": [[2, 0], [3, 0]]}
  ]
}
```

Legacy `edits` and `variants[].edits` compare alternatives without issuing an ID. Preview leaves the revision and undo history unchanged. A paint commits all batches in one undo step.

Set one of `paletteIndex` or `rgba` at each level. A pixel overrides its batch, which overrides the tool default. An explicit slot must exist in the frame palette and be in 0–255. This preserves duplicate slots. On ordinary layers alpha zero clears to the document’s transparent slot. Other colors require an exact RGBA match, including partial alpha. The first matching non-mask slot wins. Background layers treat the mask slot as an ordinary color. No nearest-color conversion or palette insertion occurs. RGB documents accept only RGBA. Invalid colors reject the entire paint. Prefer full paths for nested layers. Unique leaf names also work.

### Reviewing a patch before paint

Send the usual paint arguments, including either `pixels` or `batches`, to `besprited_preview_patch`. This example assumes the named layers exist and the indexed palette contains opaque black, with transparency at slot 42.

```json
{
  "batches": [
    {"layerPath":"Arcade - rear edges","paletteIndex":42,"pixels":[[735,277],[736,277]]},
    {"layerPath":"Arcade - returns","rgba":[0,0,0,255],"pixels":[[734,276],[735,276]]}
  ],
  "x":716,"y":269,"width":36,"height":16,"zoom":8,
  "whole":true,
  "crops":[{"name":"phone","x":650,"y":100,"width":350,"height":440,"zoom":1}],
  "audit":{
    "layers":["Arcade - rear edges","Arcade - returns"],
    "inks":[[0,0,0,255]],
    "diagonals":[{"from":[720,271],"to":[734,276],"rgba":[0,0,0,255]}],
    "interiors":[{"at":[729,279],"rgba":[0,0,0,255]}]
  }
}
```

The response lists inline nearest-neighbor BEFORE, AFTER and DIFF sheets in `sheets` order. The default first sheet covers the input pixels plus 12 source pixels of `padding` at 8×. An explicit rectangle must cover every edit. The whole frame at 1× follows unless `whole:false`. Named crops default to 1×. Large sheets tile at the requested scale. Limits are 65,536 edit samples, 4,194,304 source pixels, eight named crops, 16 sheets and 24 million scaled panel pixels. Use `whole:false` without named crops for a local review of larger artwork.

For an audit, supply `audit:{}` or select layers and inks. The overlay uses the combined post-patch appearance of those layers in the first crop. Omitted layers default to the paint targets. Omitted inks include every nontransparent RGBA color, up to eight. Occlusion, opacity and blending apply. Identical visible colors across layers count together. The audit crop can contain up to 524,288 source pixels. Findings are candidates for review.

- Red marks the top left of each solid 2×2. Magenta and orange mark isolated pixels and ends with one eight-connected neighbor. Crop-edge endpoints are omitted.
- Cyan marks one pixel per enclosed four-connected region outside the tested ink. Supply known interior seeds to test for leaks. Pink traces a shortest route from a leaking seed to the crop boundary. Leave enough padding to include the intended boundary.
- Green marks missing positions along specified diagonals. The check rounds the ideal minor coordinate at each major-axis step and reports the expected length of each affected run and the number of matching pixels in that run. It cannot infer artistic intent. Coordinates are zero-based sprite pixels. Each sample list is capped at 64.

Use `besprited_paint` with `{"previewId":"<returned SHA-256>"}` on the same watch socket, even from a new stdio process. Managed and shared backends require the same MCP process. An optional `expectedRevision` must equal `baseRevision`. The server keeps the last eight reviews in memory, pins frame and layer indices, checks the live and predicted composites again, and submits the stored batches as one guarded edit. Reopening a watch document invalidates earlier IDs. A changed revision requires another preview. After paint, `verified` compares the SHA-256 of a fresh 1× RGBA capture of `verifiedRect` against `afterSha256`. This checks composite appearance. Overlapping or identical-color palette entries can hide underlying changes. If verification fails, inspect `verificationError` and the saved revision before retrying. The edit may already have committed.

Use `expectedRevision` to require an exact revision or `minimumRevision` to require a lower bound on `besprited_capture`, `besprited_capture_region`, `besprited_list_layers` and `besprited_save`. Both checks reject immediately when unavailable. For example, `{"expectedRevision":7,"rects":[{"x":716,"y":269,"width":36,"height":16},{"x":734,"y":276,"width":4,"height":4}]}` captures two panels at revision 7. Crop responses include the source revision when available. Additional panels use the first panel's frame and revision. A changed revision or managed document mount invalidates the whole sheet. Retry the full request after reviewing the new revision.

Shared guards check the authoritative document. On a shared save, `saved` identifies the exported revision and `revision` identifies the returned image, which may include subsequent edits. Standalone guards check the host's checkpoint revision before execution. Unsaved local gestures do not advance that counter. Use shared mode for concurrent work requiring edit-level checks.

The watch host assigns a revision on the first successful checkpoint per mount. Later identical saves still write the file and keep the revision. Comparison includes hidden pixels, palette indices, metadata and layer structure, ignoring zlib encoding differences in ordinary compressed cels. Unsupported formats and comparisons exceeding 64 MiB of inflation conservatively advance the revision. Capture and preview do not save. Watch revisions track checkpoints, so avoid overlapping manual input with reviewed paint. Shared mode uses the authoritative document revision.

## Workshop widgets and tracing (v0.4.0)

Open or create a document with the local backend. Call `besprited_connect_widget`
with `{"readOnly":true}` for a viewer or `{"readOnly":false}` for an editor
(the default). In Node, use `await localBackendInstance.connectWidget({readOnly:true})`
on the same instance returned by `localBackend()`. The tool's `structuredContent`
contains `{backend, wsPath, document, token, name, filePath, readOnly}`.
The browser connects with subprotocol `besprited.v1` and sends the token in
the join message. Treat the entire grant as private. Keep it out of model
transcripts, URLs, logs and telemetry. A remote browser needs an authenticated
relay to the exact granted loopback backend and `/documents` path. Never let
a client choose the upstream URL. The service enforces viewer permissions.

Use `ensureBespritedRuntimeWebBundle({directory, tarballPath})` from
`@hiddenswitch/besprited-mcp/install` to extract the pinned shared editor.
The helper verifies the Linux AMD64 archive checksum and embedded revision.
In offline builds supply the checked archive via `tarballPath` or
`BESPRITED_RUNTIME_TARBALL` and set `BESPRITED_DIR` to the extracted web directory.
The helper installs web files only. The v0.5 runtime in `packaging/runtime.lock`
includes the Python service with tracing and draft discard. Use the matching
runtime or the Docker image. Start fresh document services to pick up the Python
changes. Never overlay the old v0.4 server on a v0.5 runtime.

### Trace contract

Set W3C fields on each JSON-RPC `tools/call` in `params._meta`, alongside
`arguments`. Process defaults are `TRACEPARENT`, `TRACESTATE` and `BAGGAGE`.

```json
{
  "traceparent": "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
  "tracestate": "vendor=example",
  "baggage": "enduser.id=user1,spellsource.project_id=p1,spellsource.thread_id=t1,spellsource.message_id=m1,spellsource.tool_call_id=c1",
  "returnOtelSpans": true
}
```

Only the five ID keys shown above become span attributes. Supply opaque,
non-secret identifiers. Requests propagate their own carrier over the private
launcher, gateway control socket and besprited.v1 messages. MCP assembles
`besprited.mcp.paint` → `besprited.document.paint` → `besprited.worker.paint`
and any sibling actions such as export and render. The gateway contributes
`besprited.gateway.control` on successful pairing commands. A tool may have
multiple same-named spans. Use span IDs to reconstruct the tree.

* Inline mode (`returnOtelSpans:true` or `BESPRITED_OTEL_INLINE=1`) takes precedence.
  It makes no collector request. `result._meta.otelSpans` is a flat array of OTLP
  JSON Span objects with hex trace/span IDs, decimal nanosecond strings, typed
  KeyValue attributes and numeric status codes. Relay as the `spans` array of
  an OTLP scope. Preserve the incoming parent ID.
* For direct export set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the complete
  URL or `OTEL_EXPORTER_OTLP_ENDPOINT` to the collector base URL. MCP posts
  one OTLP/HTTP JSON batch per sampled call, appending `/v1/traces` only to
  the base URL. Export is best effort with a 1.5 second timeout and no retries.
  No endpoint is required in the Python service.
* Without an endpoint or inline mode, no spans are exported. Unsampled W3C
  parents suppress recording. Each call returns at most 512 child spans.
  Fields include document ID, operation, revision, saved revision and pixel
  count where available. Arguments, pixels, PNGs, grants, file paths and
  error messages are excluded.

## One native Workshop workspace (v0.5.0)

Mount a single same-origin, cross-origin-isolated iframe with
`src="/static/besprited/besprited.html?chrome=minimal"`. Connect after its load
event. Keep the iframe mounted when changing layout. Reparenting an iframe
with ordinary DOM removal and insertion reloads it. Move the containing tray
using CSS or a browser-supported state-preserving move.

```ts
import { connectSharedWorkspaceIframe } from "@hiddenswitch/besprited-mcp/browser";

// Each endpoint is { url: authenticatedRelayWebSocketUrl, document, token }.
const workspace = await connectSharedWorkspaceIframe(iframe, firstEndpoint, {
  name: "Board.aseprite",
  chrome: "minimal",
  onActiveDocumentChange: tab => showActiveFile(tab.document, tab.name),
  onDocumentSaved: event => refreshExport(event.document, event.saved, event.trigger),
  onError: (error, document) => showDocumentError(document, error),
});
await workspace.openDocumentTab(otherEndpoint, {
  name: "Components.aseprite", activate: false,
});
await workspace.activateDocumentTab(otherEndpoint.document);
const tabs = workspace.listDocumentTabs();

async function edit() { await workspace.setChrome("full"); }
async function save() {
  await workspace.saveActiveDocument();
  await workspace.setChrome("minimal");
}
async function cancel() { await workspace.revertActiveDocumentToSaved(); }
// Call workspace.close() only when disposing the entire workspace.
```

The options override the query string. Full chrome is the default. Minimal
mode keeps native tabs, drag panning and wheel zoom. The server grant controls
write authorization in either mode. A read-only viewer needs a new writable
grant and connection before editing. For an instant toggle, use a writable
grant from the outset only for an authorized editor.

Tab IDs are the endpoint document IDs, unique within a workspace. Reopening
the same document reuses its connection. The native tab strip uses the
provided names. `activate` defaults to true. Each inactive tab retains its
verified changes in memory and replays them on selection. The optional
`onTabCloseRequest` and `onTabMenu` callbacks receive a document ID. The host
owns dismissal policy. Closing the workspace disconnects its clients.

`onDocumentSaved` (alias `onSave`) runs after an acknowledged export with
`{document, name, revision, saved, trigger: "editor" | "host"}`. It returns
metadata only. Obtain file bytes through your authorized project storage.
A save exports the shared revision, including any peer edits in it. Cancel
reverses this author's unsaved strokes through the server journal and enters
minimal mode on success. It preserves the existing file and disjoint peer
edits. The journal revision advances while `saved` remains the last actual
export. Pending count alone cannot indicate whether the pixels differ.
On overlap, structure changes or a stale revision, handle the rejected
promise and keep the editor open. Cancel cannot retract an exported edit.

Run `npm run test:workspace` with `BESPRITED_ROOT`, `BESPRITED_WORKER` and
`BESPRITED_DIR` pointing to the matching service, worker and verified web
directory. The test uses two private documents and real Chromium input.

## Lua drawing in Workshop (v0.6.0)

Use `besprited_create` or `besprited_open` and read `besprited_status`.
Call `besprited_lua` with the current revision. For example, on a new
32 × 32 RGB document send these arguments.

```json
{
  "expectedRevision": 0,
  "frame": 0,
  "layer": 0,
  "params": {"label": "outline"},
  "source": "local im = app.activeImage\nfor x = 5, 26 do im:drawPixel(x, 9, Color(39, 34, 65)) end\nprint(app.params.label)",
  "save": false
}
```

1. Inspect the first image (composite) and second image (magenta change
   mask over dimmed context). Both are nearest-neighbor **8×**. Check
   `structuredContent.stdout`, `revision`, `changedPixels`, `bounds` and
   `sourceRect` in native pixels. A hidden layer or another frame may
   change without affecting the reviewed frame.
2. For the next call pass the returned revision as `expectedRevision`.
   Change coordinates in native pixels. MCP layers and frames start at zero.
   Lua frames and layer lists start at one. For cropped cels subtract
   `app.activeCel.position` from canvas coordinates before drawing.
   If the revision is stale, capture again before deciding how to proceed.
3. Use `besprited_paint` for explicit pixels or batches. For shared sprites
   up to 128 × 128, ordinary paint, capture, save, undo and redo responses
   keep the original PNG first and append an 8× view. New shared tabs at
   these dimensions start at 8× in minimal and full mode. Returning to
   a tab preserves the user's camera.
4. Lua commits one undoable transaction per changed call. Empty scripts
   that only inspect or print leave the revision alone. Use `save: true`,
   `app.activeSprite:saveAs()` or `besprited_save` to export. If export
   fails after commit, retry only the save. Direct paint retains its usual
   automatic save behavior.

For dimensions above 256 pixels, Lua returns a crop up to 256 × 256 around
the upper-left changed bounds plus a 1× overview. Use
`besprited_capture_region` for additional 8× views. The reviewed frame must
exist before the script. Review newly appended frames on the next call.

### Drawing API and runtime

The document service runs Lua 5.4 with a drawing subset of the Aseprite API.
The named sprite is `app.activeSprite`. A new `Sprite(w,h,mode)` is scratch
space. Assign a scratch image to a live cel to publish it. Supported operations include

- `app.activeLayer`, `activeFrame`, `activeCel`, `activeImage`, `params`
  (string values), `pixelColor.rgba` and channel accessors, `app.transaction`,
  `print`, `Point`, `Rectangle`, `Color`, `ColorMode.RGB` and `ColorMode.INDEXED`.
- `Image`, `drawPixel`, `getPixel`, `pixels`, `clear`, `clone`, `shrinkBounds`,
  `drawImage` and normal-blend `drawSprite`. Use exact indices on indexed
  sprites. RGBA integers use AABBGGRR packing.
- `newLayer(group)`, `newGroup(parent)`, `layer:cel(frame)`, `newCel`,
  append-only `newFrame` and `newEmptyFrame`, frame durations in seconds,
  `newTag`, `Palette(size)`, `setColor`, `getColor` and `setPalette`.
  Allocate palette slots before addressing them. Existing tag repeat
  counts and group opacity cannot be changed.
- Image exports and sprite saves to alternate names return inline PNGs
  (up to four, each at most 65,536 pixels). No arbitrary filesystem access,
  module loading, GUI commands or external tools. Unsupported Lua object
  fields can be ordinary temporary table fields and will not persist.

Install the matching runtime and web assets together. The container includes
`liblua5.4-0`. Install that package alongside Python on standalone Linux
servers. Grant remote script clients `read`, `edit`, `script` and optionally
`export`. Managed MCP tickets already have these rights. Browser widget
grants exclude scripting. Use fresh services for the new version and keep
tenant isolation in place. Source is limited to 64 KiB, stdout to 16 KiB,
snapshot and edited cel pixels to 4,194,304 each, and the encoded transaction
to 1.9 MB. The disposable process has a 512 MiB address-space cap, four
CPU seconds and seven wall seconds. Only native edit commands enter the
journal. Clients replay them without executing scripts.

## Native journal replay (v0.7.0)

Use the matching web bundle and document service. The workspace handle owns
one playback session. A reader can replay a document without edit or export
access. Feature-detect `workspace.startReplay` on the same-origin workspace.

```ts
const workspace = await connectSharedWorkspaceIframe(iframe, endpoint, {
  onReplayStateChange({ document, state, revision, startRevision, endRevision, liveRevision }) {
    updateScrubber({ document, state, revision, startRevision, endRevision, liveRevision });
  },
});
const replay = await workspace.startReplay({
  document: endpoint.document, fromRevision: 0, toRevision: "head",
  speed: 1, autoplay: true,
});
await replay.pause();
await replay.step(1);
await replay.step(-1);
await replay.seek(0);
await replay.setSpeed(2);
await replay.play();
await replay.stop();
```

All options are optional. Defaults are the active tab and the values above.
The inclusive range freezes at start. States are `playing`, `paused`,
`seeking` and `live`. End of playback pauses on the last revision.
Step clamps to the range. Seek rejects out-of-range revisions. Both pause.
Speed is a multiplier above zero and at most 120. At 1× the player waits
100 ms between completed commits. Actual rate depends on rendering cost.
A single paint or Lua transaction appears as one step. Timing between
original author actions is unavailable.

The native viewer uses the live tab's starting zoom and pan. The journal is
verified in memory on start. Moving backward rebuilds a temporary document
from revision zero in batches, so long histories take more time and memory.
Each live tab keeps its own connection. While viewing history the widget
blocks edits, saves and discard. Other clients can keep working.
`liveRevision` tracks incoming commits independently of the scrubber.
Stop or select another tab to return to the live document, apply queued
commits, and restore the editing mode. No live undo or export is performed.

### Iframe messages

Send messages to the connected iframe from its same-origin parent. Include
the document ID on every call. The host can use the callback or listen for
messages from this iframe with type `besprited:replay-state` (same fields)
and `besprited:replay-error` (document and message).

```js
function send(action, fields = {}) {
  iframe.contentWindow.postMessage({
    type: "besprited:replay", document: endpoint.document, action, ...fields
  }, location.origin);
}
window.addEventListener("message", e => {
  if (e.origin !== location.origin || e.source !== iframe.contentWindow) return;
  if (e.data?.type === "besprited:replay-state") updateScrubber(e.data);
  if (e.data?.type === "besprited:replay-error") showError(e.data.message);
});
send("start", { fromRevision: 0, toRevision: "head", autoplay: false });
send("step", { delta: 1 });
send("seek", { revision: 0 });
send("setSpeed", { speed: 2 });
send("play");
// Later use send("pause") and send("stop").
```

## Compact embedded UI (v0.7.1)

Set the iframe URL before the editor starts. For a 510px Workshop widget use
`besprited.html?chrome=minimal&uiScale=compact`. Continue using
`workspace.setChrome("full")` and `workspace.setChrome("minimal")` on the
same iframe. Both modes share the selected native theme scale.

- `compact` uses one theme unit per CSS pixel at 1× and 2× device density.
- `normal` selects the standard web UI, twice the compact scale at those densities.
- `auto` selects compact below 768 CSS pixels of iframe width and normal otherwise.

The editor samples width and device density at startup. Resizing never
changes the theme mid-session. Omit the parameter to retain the existing
preference and default behavior. Native sprite zoom stays independent of
the UI. At 8× each sprite pixel covers eight backing pixels per axis,
including on Retina displays. Do not scale the iframe with CSS.

## Atomic image import (v0.7.2)

Open or create a shared document and pass the current revision from
`besprited_status` to `besprited_import_layer`. For example, to add a
reference on frame zero, send these arguments.

```json
{
  "filePath": "/art/reference.png",
  "createLayer": true,
  "layerName": "Reference",
  "frame": 0,
  "x": 12,
  "y": 8,
  "visible": true,
  "opacity": 160,
  "expectedRevision": 3,
  "save": true
}
```

To blend a single half-transparent red pixel over an existing layer, use

```json
{
  "rgbaBase64": "/wAAgA==",
  "width": 1,
  "height": 1,
  "layerPath": "Reference",
  "mode": "overlay",
  "x": 12,
  "y": 8,
  "expectedRevision": 4
}
```

- Choose exactly one input. `filePath` is a regular .png or .rgba file
  accessible to the MCP process, including mounted paths in a container.
  `pngBase64` accepts a PNG payload or data URL. `rgbaBase64` and .rgba
  files require width and height and use tightly packed, straight-alpha
  RGBA8 rows from top left. The client decodes the image locally. Only
  the compressed pixel plane and edit settings go to the server. Lua's
  access is unchanged. Mount only intended input files in the MCP sandbox.
- Without a target, create a new top-level layer. The name defaults to
  the file stem or Imported. To edit an existing layer specify its zero-based
  `layer` or exact, unique `layerPath`. Omit `layerName` for existing targets.
  Locked, background, group and linked-cel targets are rejected.
- Coordinates are signed, native sprite pixels. Frame, x and y default to
  zero. Replace (the default) replaces the entire selected cel including its
  position. Overlay uses normal source-over blending and preserves pixels
  outside the source. Off-canvas portions are retained. Visibility and
  opacity (0–255) affect the whole layer across frames. Omitted properties
  stay unchanged. Indexed imports require exact post-blend palette colors
  and use the transparent slot for clear pixels.
- One successful call creates one undoable journal revision, even when
  creating a layer. Check the returned layer, revision and 8× composite
  and diff. Hidden edits can have zero visible differences. The optional
  `save: true` exports that revision. Otherwise use `besprited_save` when
  ready. If export alone fails, retry only the save.
- The input file limit is 24 MiB. Source, resulting cel and canvas are each
  limited to 4,194,304 pixels. Install matching v0.7.2 server, native worker
  and web assets before importing. Older viewers cannot replay the new
  transaction. Allow 24 MiB request messages and large render/history
  responses through any WebSocket proxy.

## Embeddable & Standalone Document Server (v0.8.0)

`@hiddenswitch/besprited-mcp/server` and `@hiddenswitch/besprited-mcp/next`
package the document server backend and pinned WebAssembly assets so they can
be **launched standalone** or **mounted directly inside Next.js** (Pages Router,
App Router, or custom Node HTTP server) with zero external WebSocket dependencies.

### Standalone launch

```sh
# Via npm bin or the published GHCR container:
npx @hiddenswitch/besprited-mcp besprited-server --port 18792 --file board=./Board.aseprite
# Or using the same CLI / container entrypoint:
node dist/cli.js serve --host 127.0.0.1 --port 18792 --file ./Board.aseprite
```

Exposes:
- Static WASM editor assets at `/static/besprited/besprited.{html,js,wasm,data}` + `browser.js` with `COOP: same-origin`, configurable `COEP` (`credentialless` default, or `require-corp`), and `ETag` `304` support.
- Authenticated session & short-lived WebSocket ticket API at `/api/besprited/session`.
- `besprited.v1` WebSocket proxy at `/documents` (preserving upstream close codes `1008`/`1012`/`1013` and closing active sockets immediately on grant revocation).

### Mounting inside Next.js

```js
// next.config.js
const { withBesprited } = require("@hiddenswitch/besprited-mcp/next");
module.exports = withBesprited(
  { /* existing Next config */ },
  { routes: ["/authoring/:path*"], coep: "credentialless" }
);
```

```ts
// lib/besprited.ts
import { createBespritedServer } from "@hiddenswitch/besprited-mcp/server";

export const besprited = createBespritedServer({
  wsPath: "/api/besprited/ws",
  assetPrefix: "/static/besprited",
  sessionPath: "/api/besprited/session",
  // Plug in RedisGrantStore for multi-replica deployments and resolveUpstream
  // to bridge custom transports such as Kubernetes pods/exec WebSocket tunnels.
  authenticate: async (req) => getUserIdFromCookies(req),
  onRehydrate: async ({ sessionId, userSub }) => rehydrateGrant(sessionId, userSub),
});
```

- **App Router / Pages Router asset serving** (no `public/` copying required):
  `export const GET = createNextAssetHandler({ server: besprited }).appRoute;`
- **Session / ticket endpoint**:
  `export const { GET, POST } = createNextSessionHandler(besprited).appRoute;`
- **Custom Node server WebSocket upgrade**:
  `createBespritedNextServer({ nextApp, bespritedServer: besprited, port: 3000 })` (or `attachBespritedUpgrade(httpServer, besprited)` in `next dev`).

### Pixel-art guides & L-corner audits

- Built-in MCP resources now include `besprited://guides/drawing`, `besprited://guides/fixing`, and `besprited://guides/dimetric`, distilled from production pixel-art reviews.
- `besprited_audit_outlines` and `besprited_preview_patch` (`audit`) now flag **L-corner ("tetromino")** doubled diagonal elbows (`lCorners`, amber overlay) alongside 2×2 blocks, isolated pixels, dangling ends, enclosed holes, leak paths, and diagonal strides.
- `besprited_capture_region` accepts `frames: [0, 1, ...]` to assemble multi-frame animation contact sheets in one call.
- `besprited-install <dir>` now installs the pinned shared runtime web bundle by default (`--legacy` retains the old zip installer).
