# `@hiddenswitch/besprited-mcp`

Standalone Besprited WebAssembly browser `MessageChannel` bridge, session broker, Playwright Unix-socket host, and Model Context Protocol (MCP) server for live `.ase` / `.aseprite` pixel-art editing.

Supports both:
1. **Local CLI / Game Project MCP Workflows** (Dinky Diner, Tennis Academy, Mini Golf, Claude Code, Antigravity) — launching or attaching to a live Besprited WASM editor in Chromium via Playwright + COOP/COEP HTTP + optional Unix domain socket (`bridge.sock`).
2. **Embedded Web App & Multi-Tenant Session Transport** (Spellsource Workshop) — embedding same-origin `besprited.html` in an `<iframe>`, driving `besprited:connect` over `MessageChannel`, and brokering live agent operations via `RedisEditorSessionStore` or `InMemoryEditorSessionStore`.

---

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
- **`besprited_paint`** (`action: "paint"`): Applies source-grid pixels (`[{ x, y, rgba }]` or shorthand `[[x, y], ...]` + `rgba`) on `layer` or nested `layerPath` — or multi-layer atomic `batches: [{ layerPath, pixels, rgba? }]` — inside a **single transactional undo step**, supports `expectedRevision` stale-revision guarding, commits losslessly via Besprited's native Save handshake, and returns the updated SDL viewport PNG.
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

Ideal for Tennis Academy, Mini Golf, or headless/headed agent editing where the MCP server manages Chromium directly:

```json
{
  "mcpServers": {
    "besprited": {
      "command": "node",
      "args": [
        "/home/administrator/Documents/worktrees-besprited/besprited-mcp/dist/cli.js",
        "--headless"
      ],
      "env": {
        "BESPRITED_DIR": "/home/administrator/.cache/besprited/v1.26.12-spellsource.7"
      }
    }
  }
}
```

Then call `besprited_open` with `{ "filePath": "/path/to/sprite.aseprite" }` (or pass `--file /path/to/sprite.aseprite --out /path/to/output.aseprite` in `args`). Pass `--headed` (or `BESPRITED_HEADED=1`) to watch edits live on your desktop — headed mode defaults to native window sizing (`viewport: null`) so resizing or maximizing the browser window resizes the editor cleanly (override with `--window-size WxH`, `--maximize`, `--viewport WxH`, or `--dpr <scale>`).

### Option B: Persistent Co-Editing Window + Unix Socket Daemon (Dinky Diner Workflow)

Keep a persistent headed Besprited window open so both human artist and MCP agent edit and observe the same live document across agent restarts:

```bash
# Terminal 1: Start the live headed Besprited window + Unix socket bridge
node /home/administrator/Documents/worktrees-besprited/besprited-mcp/dist/cli.js watch \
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
        "/home/administrator/Documents/worktrees-besprited/besprited-mcp/dist/cli.js",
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
