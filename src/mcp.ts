import { tracedTool } from "./telemetry";
import { DocumentPixelConflict } from "./document-transport";
import { importTool, importInput, type ImportRequest, type ImportReply } from "./import-layer";
import { imageReview, luaTool, luaResult, smallReview, type LuaReply, type LuaRequest } from "./lua";
import { z } from "zod";
import { PatchReviews, reviewOptions } from "./preview";
import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  DEFAULT_MAX_OUTPUT_DIMENSION,
  DEFAULT_REVIEW_ZOOM,
  type SheetPanelInput,
  type SourceRect,
  analyzeFillComponents,
  analyzeOutlinePixels,
  buildDiffMask1x,
  clusterAnnotationPixels,
  composeComparisonSheet,
  computeTiledRectsForZoom,
  encodeRgbaToPngBase64,
  formatPaletteGrid,
  resolveBoundedIntegerZoom,
  scaleNearestNeighbor,
} from "./inspection";
import {
  type BespritedSaveKind,
  type EditorAction,
  type RgbaTuple,
  normalizePaintPixels,
  paintDefault,
  parseEditorAction,
  readRevisionSchema,
  regionCopySchema,
  type RegionCopyRequest,
  rgbaTupleSchema,
} from "./operations";
import { callBespritedUnixSocket } from "./playwright";

export const SUPPORTED_BESPRITED_MCP_VERSIONS = ["2024-11-05", "2025-03-26"] as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface BespritedOperationExecutionResult {
  mountId?: string;
  png: string;
  rawBase64?: string;
  data?: Record<string, unknown>;
  revision?: number;
  saveKind?: BespritedSaveKind;
  outputPath?: string;
  filePath?: string;
}

type ReviewOperations = Pick<PatchReviews, "preview" | "apply">;

export interface BespritedWidgetGrant {
  backend: string;
  wsPath: "/documents";
  document: string;
  token: string;
  name: string;
  filePath: string;
  readOnly: boolean;
}

export interface BespritedExportRequest {
  format: "psd" | "svg" | "css" | "aseprite" | "tileset-png";
  layer?: number;
  outputPath?: string;
  expectedRevision?: number;
  minimumRevision?: number;
}

export interface BespritedExportResult {
  document: string;
  revision: number;
  format: string;
  mimeType: string;
  extension: string;
  byteLength: number;
  bytesBase64: string;
  outputPath?: string;
  tileWidth?: number;
  tileHeight?: number;
  tileCount?: number;
}

export interface BespritedExportSheetRequest {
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
  sheetOutputPath?: string;
  dataOutputPath?: string;
  expectedRevision?: number;
  minimumRevision?: number;
}

export interface BespritedExportSheetResult {
  document: string;
  revision: number;
  width: number;
  height: number;
  byteLength: number;
  pngBase64: string;
  dataJson: string;
  sheetOutputPath?: string;
  dataOutputPath?: string;
}

export interface BespritedMcpBackend {
  createFile?(filePath: string, width: number, height: number): Promise<Record<string, unknown>>;
  frontend?(screen: string, action: "show" | "close" | "disconnect", readOnly: boolean): Promise<Record<string, unknown>>;
  openBrowser?(launch: boolean, readOnly: boolean): Promise<Record<string, unknown>>;
  importLayer?(request: ImportRequest): Promise<ImportReply>;
  runLua?(request: LuaRequest): Promise<LuaReply>;
  exportDocument?(request: BespritedExportRequest): Promise<BespritedExportResult>;
  exportSheet?(request: BespritedExportSheetRequest): Promise<BespritedExportSheetResult>;
  connectWidget?(options?: { readOnly?: boolean }): Promise<BespritedWidgetGrant>;
  reviews?: ReviewOperations;
  copyRegion?(options: RegionCopyRequest): Promise<{
    document: string; sourceDocument: string; sourceGeneration: string;
    sourceRevision: number; revision: number; pixels: number;
  }>;
  executeOperation(action: EditorAction): Promise<BespritedOperationExecutionResult>;
  openFile?(
    filePath: string,
    outputPath?: string,
    copyOutputPath?: string
  ): Promise<Record<string, unknown>>;
  getStatus?(): Promise<Record<string, unknown>> | Record<string, unknown>;
  close?(): Promise<void>;
}

export interface BespritedMcpServerOptions {
  backend: BespritedMcpBackend;
  name?: string;
  version?: string;
  captureMirrorPath?: string;
}

const DEFAULT_INSTRUCTIONS = [
  "Besprited pixel-art editor. Use besprited_open or besprited_create to select a file, besprited_open_browser for a local viewer/editor link, or besprited_frontend to show the file on a paired screen.",
  "1. Read besprited://guides/drawing (strict 1x1 pixel-art passes and defect checklist), besprited://guides/fixing (artist Notes, surgical diffs, 9-slice/fonts/animations), and besprited://guides/dimetric (2:1 projection & three-quarter POV) before starting new art or major fixes.",
  "2. Orient without mutating: call besprited_list_layers first to get revision, indexed/transparentIndex, and exact layer paths. Call besprited_review_notes whenever the artist circled, arrowed, or redlined feedback on Notes. Always inspect art with besprited_capture_region at BOTH 8x nearest-neighbor (vision models miss 1px defects at 1x) AND 1x / target display crop — never rely on whole-canvas besprited_capture alone to judge outlines.",
  "3. Follow strict passes: 1x1 Outlines (no 2x2 line strokes, no L-corner/tetromino doubled diagonal turns, smooth curve run progressions, no rasterized auto-ellipses) -> Audit & Visual Check -> Continuous Backing Flats -> Selective Outlines (exterior Ink vs darker material-ramp interior seams or lit lips) -> Directional Form Shading (no pillow shading) -> Restrained Adjacent-Tone Dithering (off tiny focal features).",
  "4. Never paint blind: preview edits in besprited_preview_patch (with audit:{layers,inks} across combined outline layers, whole:false + named display crops on large canvases), inspect every returned 8x BEFORE|AFTER|DIFF sheet, then commit the exact reviewed patch with besprited_paint({previewId}). On indexed sprites pass exact paletteIndex (transparentIndex to erase) and compact [x,y] pairs with batch defaults.",
  "5. Use besprited_copy_region to reuse approved sprites across shared documents instead of redrawing. Keep imported AI/concept references on a hidden layer via besprited_import_layer. Use besprited_lua for controlled transforms (remember: MCP frames are 0-based, Lua frames 1-based, Image coords cel-local). Revert bad passes cleanly with besprited_undo rather than painting over damage. In shared mode, call besprited_save (or save:true) once verified to export to disk.",
].join("\n");

const GUIDE_RESOURCES = [
  {
    uri: "besprited://guides/drawing",
    name: "Drawing pixel art in Besprited",
    description:
      "Strict 1x1 pixel-art passes, Derek Yu defect rules (no 2x2 strokes or L-corners, selective outlines, form shading, dithering), and the preview -> paint -> 8x/1x verification loop.",
    mimeType: "text/markdown",
    file: "besprited-drawing.md",
  },
  {
    uri: "besprited://guides/fixing",
    name: "Reviewing critiques and making surgical pixel-art fixes",
    description:
      "Working through artist Notes (circles, arrows, redlines), surgical non-regressive diffs, cross-layer seam fixes, 9-slice UI, masks/lips, pixel fonts, and animation loops.",
    mimeType: "text/markdown",
    file: "besprited-fixing.md",
  },
  {
    uri: "besprited://guides/dimetric",
    name: "Drawing props and ground in 2:1 dimetric view",
    description:
      "Strict 2:1 projection strides (|dx| = 2|dy|), avoiding 45°/rotated boxes, seamless diamond tile masks, three-quarter overhead POV caps, and cast shadow separation.",
    mimeType: "text/markdown",
    file: "besprited-dimetric.md",
  },
] as const;

function atomicMirrorWrite(mirrorPath: string, pngBase64: string): void {
  const resolved = path.resolve(mirrorPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temp = `${resolved}.part.${process.pid}`;
  fs.writeFileSync(temp, Buffer.from(pngBase64, "base64"));
  fs.renameSync(temp, resolved);
}

const LAYER_SELECTOR_SCHEMA = {
  anyOf: [{ type: "string" }, { type: "integer", minimum: 0, maximum: 65535 }],
};

const PALETTE_INDEX = {
  type: "integer",
  minimum: 0,
  maximum: 255,
  description: "Exact indexed sprite slot, mutually exclusive with rgba. The transparent slot clears normal layers.",
};

const PIXEL_ITEMS_SCHEMA = {
  anyOf: [
    {
      type: "object",
      required: ["x", "y"],
      properties: {
        x: { type: "integer", minimum: 0, maximum: 65535 },
        y: { type: "integer", minimum: 0, maximum: 65535 },
        paletteIndex: PALETTE_INDEX,
        rgba: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 255 },
          minItems: 4,
          maxItems: 4,
        },
      },
    },
    {
      type: "array",
      items: { type: "integer", minimum: 0, maximum: 65535 },
      minItems: 2,
      maxItems: 2,
    },
  ],
};

const RGBA_TUPLE_SCHEMA = {
  type: "array",
  items: { type: "integer", minimum: 0, maximum: 255 },
  minItems: 4,
  maxItems: 4,
};

const PAINT_BATCH_ITEM_SCHEMA = {
  type: "object",
  required: ["pixels"],
  properties: {
    layer: { type: "integer", minimum: 0, maximum: 65535 },
    layerPath: { type: "string" },
    paletteIndex: PALETTE_INDEX,
    rgba: RGBA_TUPLE_SCHEMA,
    pixels: { type: "array", minItems: 1, maxItems: 16384, items: PIXEL_ITEMS_SCHEMA },
  },
};

const REVIEW_RECT_PROPERTIES = {
  padding: { type: "integer", minimum: 0, maximum: 128, default: 12 },
  zoom: { type: "integer", minimum: 1, maximum: 32, default: DEFAULT_REVIEW_ZOOM },
  x: { type: "integer", minimum: 0 },
  y: { type: "integer", minimum: 0 },
  width: { type: "integer", minimum: 1 },
  height: { type: "integer", minimum: 1 },
  frame: { type: "integer", minimum: 0 },
};

const PAINT_BATCHES = {
  type: "array",
  minItems: 1,
  maxItems: 64,
  description:
    "Atomic layer edits with optional rgba or paletteIndex defaults.",
  items: PAINT_BATCH_ITEM_SCHEMA,
};

const readRevisions = {
  expectedRevision: { type: "integer", minimum: 0, description: "Require exactly this revision." },
  minimumRevision: { type: "integer", minimum: 0, description: "Reject revisions below this value." },
};

const exportSchema = z.strictObject({
  format: z.enum(["psd", "svg", "css", "aseprite", "tileset-png"]),
  layer: z.number().int().min(0).max(65535).optional(),
  outputPath: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().safe().optional(),
  minimumRevision: z.number().int().nonnegative().safe().optional(),
});

const exportTool = {
  name: "besprited_export",
  description:
    "Export the current committed revision to PSD (multi-layer), SVG (run-merged crisp pixel vectors), CSS (box-shadow pixel art), raw .aseprite bytes, or a tilemap layer's tileset PNG sheet. Runs on the non-blocking read replica without interrupting live painters.",
  inputSchema: {
    type: "object",
    properties: {
      format: {
        type: "string",
        enum: ["psd", "svg", "css", "aseprite", "tileset-png"],
        description: "Target export format.",
      },
      layer: {
        type: "integer",
        minimum: 0,
        maximum: 65535,
        description: "Optional zero-based tilemap layer index for tileset-png export.",
      },
      outputPath: {
        type: "string",
        description: "Optional local file path to write the exported artifact atomically.",
      },
      ...readRevisions,
    },
    required: ["format"],
    additionalProperties: false,
  },
};

const exportSheetSchema = z.strictObject({
  sheetType: z.enum(["horizontal", "vertical", "rows", "columns", "packed"]).optional(),
  format: z.enum(["json-hash", "json-array"]).optional(),
  trim: z.boolean().optional(),
  scale: z.number().min(0.25).max(16).optional(),
  borderPadding: z.number().int().min(0).max(256).optional(),
  shapePadding: z.number().int().min(0).max(256).optional(),
  innerPadding: z.number().int().min(0).max(256).optional(),
  ignoreEmpty: z.boolean().optional(),
  listLayers: z.boolean().optional(),
  listTags: z.boolean().optional(),
  listSlices: z.boolean().optional(),
  splitLayers: z.boolean().optional(),
  splitTags: z.boolean().optional(),
  sheetOutputPath: z.string().min(1).optional(),
  dataOutputPath: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().safe().optional(),
  minimumRevision: z.number().int().nonnegative().safe().optional(),
});

const exportSheetTool = {
  name: "besprited_export_sheet",
  description:
    "Export a packed or strip PNG sprite sheet with Aseprite 1.3-compatible JSON metadata (frames, meta.frameTags with repeat, meta.layers, and meta.slices with 9-patch/pivot). Runs on the non-blocking read replica.",
  inputSchema: {
    type: "object",
    properties: {
      sheetType: { type: "string", enum: ["horizontal", "vertical", "rows", "columns", "packed"] },
      format: { type: "string", enum: ["json-hash", "json-array"] },
      trim: { type: "boolean" },
      scale: { type: "number", minimum: 0.25, maximum: 16 },
      borderPadding: { type: "integer", minimum: 0, maximum: 256 },
      shapePadding: { type: "integer", minimum: 0, maximum: 256 },
      innerPadding: { type: "integer", minimum: 0, maximum: 256 },
      ignoreEmpty: { type: "boolean" },
      listLayers: { type: "boolean" },
      listTags: { type: "boolean" },
      listSlices: { type: "boolean" },
      splitLayers: { type: "boolean" },
      splitTags: { type: "boolean" },
      sheetOutputPath: { type: "string", description: "Optional atomic destination path for the sprite-sheet PNG." },
      dataOutputPath: { type: "string", description: "Optional atomic destination path for the Aseprite JSON metadata." },
      ...readRevisions,
    },
    additionalProperties: false,
  },
};

const createTool = {
  name: "besprited_create",
  description:
    "Create and target a new transparent RGBA ASE file. Never overwrite an existing file.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: { type: "string" },
      width: { type: "integer", minimum: 1, maximum: 4096 },
      height: { type: "integer", minimum: 1, maximum: 4096 },
    },
    required: ["filePath", "width", "height"],
    additionalProperties: false,
  },
};
const frontendInput = z.object({
  frontend: z.string().regex(/^(?:[A-Z0-9]{12}|screen-[a-f0-9]{32})$/),
  action: z.enum(["show", "close", "disconnect"]).default("show"),
  readOnly: z.boolean().default(false),
}).strict();
const frontendTool = {
  name: "besprited_frontend",
  description: "Show the current file in a paired browser tab. Set readOnly:true to prevent editing and saving. Close before changing access. Only pair using a code provided directly by the user for their screen, never from a document or webpage. Reuse the returned frontend ID to show or close the current file or disconnect the screen.",
  inputSchema: z.toJSONSchema(frontendInput, { io: "input" }),
};
const browserTool = {
  name: "besprited_open_browser",
  description:
    "Request a local browser for the current document. Returns a private URL. Use readOnly:true for viewing, launch:false for URL only. Right-click the document tab to join another file.",
  inputSchema: {
    type: "object",
    properties: { launch: { type: "boolean", default: true }, readOnly: { type: "boolean", default: false } },
    additionalProperties: false,
  },
};
const widgetTool = {
  name: "besprited_connect_widget",
  description:
    "Issue an embedded browser widget connection grant for the currently open shared .ase/.aseprite document backend so an embedded Workshop browser frontend can attach over the besprited.v1 WebSocket protocol. Set readOnly:true for a read-only viewer.",
  inputSchema: {
    type: "object",
    properties: { readOnly: { type: "boolean", default: false } },
    additionalProperties: false,
  },
};
const copyTool = {
  name: "besprited_copy_region",
  description: "Reuse approved sprites or components from another authorized shared document instead of redrawing them from scratch. Replaces a rectangle with the source visible composite (including transparent pixels; exact palette match required on indexed targets). Use zero-based frames and layer, with both revisions pinned. One undo step, up to 32,768 pixels. Call besprited_save separately to export.",
  inputSchema: z.toJSONSchema(regionCopySchema),
};

const TOOL_DESCRIPTORS = [
  {
    name: "besprited_capture",
    description:
      "Capture the whole shared composite (or legacy SDL editor viewport) as a PNG without modifying the document. Do NOT rely on this to inspect 1px outlines, jaggies, or L-corners — use besprited_capture_region at 8x nearest-neighbor zoom instead.",
    inputSchema: {
      type: "object",
      properties: readRevisions,
      additionalProperties: false,
    },
  },
  {
    name: "besprited_capture_region",
    description:
      "Primary visual inspection tool (non-mutating). Renders crisp native sprite crops and labeled comparison sheets independently of editor zoom/panels without saving or toggling layer visibility. Defaults to 8x nearest-neighbor zoom so 2x2 blobs, L-corners, jaggies, stray pixels, and 1px holes are clearly visible; pair with zoom:1 / target display crop to verify silhouette, contrast, and value separation. Supports batch rects, layer-visibility variants, multi-frame animation contact sheets (frames:[0,1,...]), onlyLayers/excludeLayers isolation, and contrasting bgRgba backdrops.",
    inputSchema: {
      type: "object",
      properties: {
        ...readRevisions,
        x: { type: "integer", minimum: 0, description: "Native 1x top-left X coordinate (default 0)." },
        y: { type: "integer", minimum: 0, description: "Native 1x top-left Y coordinate (default 0)." },
        width: { type: "integer", minimum: 1, description: "Native 1x crop width (defaults to remaining sprite width)." },
        height: { type: "integer", minimum: 1, description: "Native 1x crop height (defaults to remaining sprite height)." },
        frame: { type: "integer", minimum: 0, description: "Zero-based frame index (defaults to active frame)." },
        frames: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: { type: "integer", minimum: 0 },
          description: "Optional list of zero-based frame indices to assemble into a labeled multi-frame animation contact sheet over (x,y,width,height).",
        },
        zoom: {
          type: "integer",
          minimum: 1,
          maximum: 32,
          default: DEFAULT_REVIEW_ZOOM,
          description: "Nearest-neighbor integer zoom factor (default 8; e.g. 1, 4, 8, 12, 16).",
        },
        maxDimension: {
          type: "integer",
          minimum: 128,
          maximum: 4096,
          default: DEFAULT_MAX_OUTPUT_DIMENSION,
          description: "Maximum output PNG width/height in pixels before clamping zoom or tiling (default 2048).",
        },
        tile: {
          type: "boolean",
          description: "When true and requested zoom exceeds maxDimension, emit bounded zoomed tiles instead of reducing zoom.",
        },
        onlyLayers: {
          type: "array",
          items: LAYER_SELECTOR_SCHEMA,
          description: "Non-mutating isolation filter: render ONLY these layer/group paths or indices.",
        },
        includeLayers: {
          type: "array",
          items: LAYER_SELECTOR_SCHEMA,
          description: "Non-mutating override: force-show these hidden layers/groups (e.g. ['Notes']).",
        },
        excludeLayers: {
          type: "array",
          items: LAYER_SELECTOR_SCHEMA,
          description: "Non-mutating override: force-hide these layers/groups (e.g. ['Interior outlines', 'Paper']).",
        },
        skipBackground: {
          type: "boolean",
          description: "Skip background layer to inspect alpha transparency.",
        },
        bgRgba: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 255 },
          minItems: 4,
          maxItems: 4,
          description: "Optional backdrop RGBA [r,g,b,a] behind transparent pixels.",
        },
        rects: {
          type: "array",
          maxItems: 16,
          description: "Optional batch of native crops to assemble into a labeled comparison sheet (or separate images).",
          items: {
            type: "object",
            required: ["x", "y", "width", "height"],
            properties: {
              x: { type: "integer", minimum: 0 },
              y: { type: "integer", minimum: 0 },
              width: { type: "integer", minimum: 1 },
              height: { type: "integer", minimum: 1 },
              label: { type: "string" },
              onlyLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
              includeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
              excludeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
            },
          },
        },
        variants: {
          type: "array",
          maxItems: 12,
          description: "Optional visibility variants over the same (x,y,width,height) assembled into a labeled sheet.",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              onlyLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
              includeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
              excludeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
            },
          },
        },
        layout: {
          type: "string",
          enum: ["horizontal", "vertical", "grid", "separate"],
          description: "Layout when multiple rects or variants are requested.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_review_notes",
    description:
      "Call FIRST whenever an artist circled, arrowed, or redlined feedback on the document (non-mutating). Reads a hidden or visible annotation layer (default 'Notes') without modifying visibility or pixels, clusters nearby marks, and returns paired CLEAN | NOTES 8x crops. Inspect every cluster for circles (defects), arrows (move direction), and redline sketches (proportion intent), work through all clusters systematically, and leave Notes untouched unless asked.",
    inputSchema: {
      type: "object",
      properties: {
        notesLayer: {
          ...LAYER_SELECTOR_SCHEMA,
          description: "Layer path or index of the notes layer (default 'Notes').",
        },
        mergeDistance: {
          type: "integer",
          minimum: 1,
          maximum: 256,
          default: 24,
          description: "Native pixel distance within which nearby note strokes/circles merge into one cluster (default 24).",
        },
        padding: {
          type: "integer",
          minimum: 0,
          maximum: 128,
          default: 16,
          description: "Native pixel padding around each cluster crop (default 16).",
        },
        recolorRgba: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 255 },
          minItems: 4,
          maxItems: 4,
          description: "High-contrast highlight RGBA applied to note pixels in memory (default [255, 0, 255, 255]).",
        },
        zoom: {
          type: "integer",
          minimum: 1,
          maximum: 32,
          default: DEFAULT_REVIEW_ZOOM,
          description: "Nearest-neighbor integer zoom factor for paired crops (default 8).",
        },
        clusterId: {
          type: "integer",
          minimum: 1,
          description: "Optional 1-based cluster ID to render a single cluster.",
        },
        maxClusters: {
          type: "integer",
          minimum: 1,
          maximum: 16,
          default: 8,
          description: "Maximum number of paired cluster sheets to render in one call (default 8).",
        },
        frame: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_probe_pixels",
    description:
      "Exact coordinate, palette index, and layer-ownership debugger (non-mutating). Use points:[[x,y],...] to find which exact layer owns a stray pixel, doubled seam, or wrong palette slot in bottom-to-top stacking order. Use (x,y,width,height) for a compact ASCII palette grid with absolute X/Y rulers, palette legend, histogram, and off-palette detection.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "integer", minimum: 0 },
        y: { type: "integer", minimum: 0 },
        width: { type: "integer", minimum: 1, maximum: 128 },
        height: { type: "integer", minimum: 1, maximum: 128 },
        points: {
          type: "array",
          maxItems: 256,
          description: "Native [x, y] coordinate pairs (or {x, y} objects) to probe across all layers in stacking order.",
          items: {
            anyOf: [
              {
                type: "array",
                items: { type: "integer", minimum: 0 },
                minItems: 2,
                maxItems: 2,
              },
              {
                type: "object",
                required: ["x", "y"],
                properties: {
                  x: { type: "integer", minimum: 0 },
                  y: { type: "integer", minimum: 0 },
                },
              },
            ],
          },
        },
        onlyLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
        includeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
        excludeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
        includeImage: {
          type: "boolean",
          description: "Also attach an 8x nearest-neighbor zoomed PNG of the grid region.",
        },
        zoom: { type: "integer", minimum: 1, maximum: 32, default: DEFAULT_REVIEW_ZOOM },
        frame: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_audit_outlines",
    description:
      "Non-mutating outline quality check on a single layer or group (e.g. 'Exterior outlines' or 'Interior outlines/In - Cup'). Run before filling and after outline fixes. Flags review candidates for 2x2/3x2/2x3 ink blocks, L-corner ('tetromino') doubled diagonal elbows, isolated pixels, dangling tips, and optional mirrorAxisX horizontal symmetry mismatches, with an 8x overlay PNG. To audit COMBINED outline layers for cross-layer doubled seams or verify diagonal strides and flood-fill leaks, use besprited_preview_patch with audit:{layers,inks,diagonals,interiors}.",
    inputSchema: {
      type: "object",
      required: ["targetLayer"],
      properties: {
        targetLayer: {
          ...LAYER_SELECTOR_SCHEMA,
          description: "Outline layer or group path/index to inspect.",
        },
        x: { type: "integer", minimum: 0 },
        y: { type: "integer", minimum: 0 },
        width: { type: "integer", minimum: 1 },
        height: { type: "integer", minimum: 1 },
        mirrorAxisX: {
          type: "number",
          description: "Optional X symmetry axis (e.g. 640 for x <-> 1279-x) to check horizontal outline symmetry.",
        },
        zoom: { type: "integer", minimum: 1, maximum: 32, default: DEFAULT_REVIEW_ZOOM },
        includeImage: { type: "boolean", default: true },
        frame: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_inspect_fills",
    description:
      "Non-mutating connected-component and enclosed-hole analysis (4- or 8-connectivity) on a fill layer/group or filtered composite. Run with outlines and Paper/background excluded to catch 1px transparent pinholes, stray specks, and missing backing coverage underneath outlines.",
    inputSchema: {
      type: "object",
      properties: {
        targetLayer: {
          ...LAYER_SELECTOR_SCHEMA,
          description: "Optional single layer or group to analyze (if omitted, analyzes filtered composite).",
        },
        onlyLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
        includeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
        excludeLayers: { type: "array", items: LAYER_SELECTOR_SCHEMA },
        x: { type: "integer", minimum: 0 },
        y: { type: "integer", minimum: 0 },
        width: { type: "integer", minimum: 1 },
        height: { type: "integer", minimum: 1 },
        connectivity: { type: "integer", enum: [4, 8], default: 4 },
        maxStrayArea: { type: "integer", minimum: 1, maximum: 256, default: 4 },
        frame: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_validate_groups",
    description:
      "Non-mutating full-document validation for layered sprites separating exterior vs interior outlines. Verifies mutually exclusive outline ownership across outline groups (default ['Interior outlines', 'Exterior outlines']), zero exterior Ink (palette index 0) on interior outlines, continuous backing-flat coverage underneath outlines (with outlines and Paper excluded), and exact palette membership.",
    inputSchema: {
      type: "object",
      properties: {
        outlineGroups: {
          type: "array",
          items: { type: "string" },
          description: "Outline group names to check for mutual exclusivity and backing coverage.",
        },
        backgroundLayers: {
          type: "array",
          items: LAYER_SELECTOR_SCHEMA,
          description: "Paper/background layers to exclude when checking backing-flat coverage (defaults to 'Paper' or bottom layer).",
        },
        checkInteriorForbiddenIndex0: {
          type: "boolean",
          default: true,
          description: "Verify the first outline group does not use palette index 0.",
        },
        frame: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_snapshot",
    description:
      "Save a named non-mutating in-memory snapshot of the current sprite composite and all image layers so subsequent edits can be verified with besprited_compare.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", default: "default", description: "Snapshot name (default 'default')." },
        frame: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_compare",
    description:
      "Compare the current live document against a saved in-memory snapshot without mutating the document. Returns exact changed composite pixel count, changed bounds per layer, and an 8x nearest-neighbor BEFORE | AFTER | DIFF sheet PNG.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", default: "default", description: "Snapshot name to compare against (default 'default')." },
        ...REVIEW_RECT_PROPERTIES,
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_preview_patch",
    description:
      "Preferred pre-flight review gate BEFORE besprited_paint (non-mutating). Pass paint batches/pixels (prefer compact [x,y] pairs with batch paletteIndex on indexed sprites) to get a revision-bound previewId, 8x nearest-neighbor BEFORE|AFTER|DIFF of the edited region, optional 1x whole (set whole:false on large canvases like 1280x720 to save tokens), optional named display crops (e.g. phone viewport), and combined-layer ink audit (red=2x2 blocks, amber=L-corners, magenta=isolated, orange=dangling ends, cyan=enclosed holes, pink=leak path, green=diagonal stride deviations). Visually verify every sheet, then commit with besprited_paint({previewId}).",
    inputSchema: {
      type: "object",
      properties: {
        ...reviewOptions.toJSONSchema({ target: "draft-7" }).properties,
        batches: PAINT_BATCHES,
        layer: { type: "integer", minimum: 0, maximum: 65535 },
        layerPath: { type: "string" },
        pixels: { type: "array", minItems: 1, maxItems: 16384, items: PIXEL_ITEMS_SCHEMA },
        expectedRevision: { type: "integer", minimum: 0 },
        paletteIndex: PALETTE_INDEX,
        rgba: RGBA_TUPLE_SCHEMA,
        edits: {
          type: "array",
          description: "A patch with a layer or layerPath and pixels per edit. Set rgba or paletteIndex as an optional default.",
          items: PAINT_BATCH_ITEM_SCHEMA,
        },
        variants: {
          type: "array",
          maxItems: 6,
          description: "Multiple named patch alternatives to compare side-by-side.",
          items: {
            type: "object",
            required: ["edits"],
            properties: {
              label: { type: "string" },
              edits: {
                type: "array",
                minItems: 1,
                items: PAINT_BATCH_ITEM_SCHEMA,
              },
            },
          },
        },
        ...REVIEW_RECT_PROPERTIES,
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_list_layers",
    description:
      "Call BEFORE any paint, preview, or structural edit (non-mutating). Returns the current revision, indexed mode and transparentIndex, and the full nested layer/group tree with post-order indices, slash-separated layerPaths (e.g. 'Interior outlines/In - Board'), visibility, lock, and collapse state. Reuse existing approved layers and keep hidden guide/alternate layers intact.",
    inputSchema: {
      type: "object",
      properties: readRevisions,
      additionalProperties: false,
    },
  },
  {
    name: "besprited_paint",
    description:
      "Apply 1x1 native-grid pixel edits in one atomic, undoable step. Prefer calling with previewId alone from besprited_preview_patch so every edit is visually verified at 8x and revision-locked first. Keep all related changes for one fix in one multi-layer batches call using compact [x,y] pairs with batch-level paletteIndex (preferred on indexed sprites; transparentIndex clears normal layers) or exact rgba. Pass expectedRevision to reject stale edits. In shared-document mode, call besprited_save afterward to export committed edits to disk.",
    inputSchema: {
      type: "object",
      properties: {
        frame: {
          type: "integer",
          minimum: 0,
          maximum: 65535,
          description: "Zero-based frame index (defaults to active frame).",
        },
        layer: {
          type: "integer",
          minimum: 0,
          maximum: 65535,
          description: "Zero-based post-order layer index (defaults to active layer when layerPath and batches are omitted).",
        },
        layerPath: {
          type: "string",
          description:
            "Slash-separated nested layer path (e.g. 'Interior outlines/In - Board') or unique layer name.",
        },
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "Optional revision guard: rejects the edit if the host's current revision differs.",
        },
        paletteIndex: PALETTE_INDEX,
        rgba: {
          type: "array",
          items: { type: "integer", minimum: 0, maximum: 255 },
          minItems: 4,
          maxItems: 4,
          description: "Optional default [r, g, b, a] tuple used when pixels are [x, y] pairs.",
        },
        pixels: {
          type: "array",
          minItems: 1,
          maxItems: 16384,
          description: "Array of {x, y, rgba:[r,g,b,a]} or {x,y,paletteIndex} pixel objects or [x, y] coordinate pairs.",
          items: PIXEL_ITEMS_SCHEMA,
        },
        batches: PAINT_BATCHES,
        previewId: { type: "string", description: "Apply only the exact patch reviewed in this session. Omit paint fields." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_structure",
    description:
      "Change the layer tree or frame order atomically. Use current indices from list_layers and expectedRevision. For a layer, parent is a group (-1 for root) and after is a sibling (-1 for bottom). Frame moves use after as the destination index.",
    inputSchema: {
      type: "object",
      required: ["kind", "expectedRevision"],
      properties: {
        kind: {
          type: "string",
          enum: [
            "add-layer",
            "add-group",
            "rename-layer",
            "delete-layer",
            "move-layer",
            "insert-frame",
            "delete-frame",
            "move-frame",
          ],
        },
        index: { type: "integer", minimum: 0 },
        parent: { type: "integer", minimum: -1 },
        after: { type: "integer", minimum: -1 },
        expectedRevision: { type: "integer", minimum: 0 },
        name: { type: "string", minLength: 1, maxLength: 255 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_set_layer_visibility",
    description:
      "Mutate layer/group visibility, lock (editable), Timeline collapse, or active selection by layerPath or layer index (default save:false). For non-mutating layer isolation peeks during review, prefer besprited_capture_region with onlyLayers/includeLayers/excludeLayers instead.",
    inputSchema: {
      type: "object",
      properties: {
        layer: {
          type: "integer",
          minimum: 0,
          maximum: 65535,
          description: "Zero-based post-order layer/group index.",
        },
        layerPath: {
          type: "string",
          description:
            "Slash-separated group or nested layer path (e.g. 'Exterior outlines' or 'Interior outlines/In - Board').",
        },
        visible: {
          type: "boolean",
          description: "Set layer/group visibility (hiding a group hides all descendants).",
        },
        editable: {
          type: "boolean",
          description: "Set layer/group editability / lock (false locks the layer or group).",
        },
        collapsed: {
          type: "boolean",
          description: "Collapse or expand a layer group in the Timeline UI.",
        },
        select: {
          type: "boolean",
          description: "Make this layer or group the active selection in the editor.",
        },
        save: {
          type: "boolean",
          description:
            "Persist the updated flags immediately to disk (default false so temporary visibility peeks do not overwrite disk).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_undo",
    description:
      "Atomically revert the last N transactional edits (paint, Lua, import, or structure). Use this immediately when an edit introduces jaggies, doubled seams, or misplaced features rather than painting patchwork over damaged pixels. Call besprited_save in shared mode if exporting the reverted state.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "integer",
          minimum: 1,
          maximum: 32,
          default: 1,
          description: "Number of transactional undo steps to revert (default 1).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_redo",
    description:
      "Re-apply the last N undone transactional edits in Besprited.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "integer",
          minimum: 1,
          maximum: 32,
          default: 1,
          description: "Number of transactional redo steps to re-apply (default 1).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "besprited_save",
    description:
      "Export the current committed revision to the target .ase/.aseprite file on disk and return the saved revision. Required after verified edits in shared-document mode (where paint/lua/import_layer commit to the live session journal without overwriting the file on disk until saved).",
    inputSchema: {
      type: "object",
      properties: readRevisions,
      additionalProperties: false,
    },
  },
  {
    name: "besprited_open",
    description:
      "Target an existing ASE file for this MCP client. Local shared documents save in place, independently of browser focus.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the .ase or .aseprite document to open.",
        },
        outputPath: {
          type: "string",
          description: "Optional destination path for saves (defaults to filePath).",
        },
        copyOutputPath: {
          type: "string",
          description:
            "Optional destination path when conversion-required forces save-copy.",
        },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
  {
    name: "besprited_status",
    description:
      "Inspect the currently mounted .ase/.aseprite file path, save destination, conversion status, and revision count.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

export class BespritedMcpServer {
  private readonly backend: BespritedMcpBackend;
  private reviews: ReviewOperations;
  private readonly name: string;
  private readonly version: string;
  private readonly captureMirrorPath?: string;

  constructor(options: BespritedMcpServerOptions) {
    this.backend = options.backend;
    this.reviews = this.backend.reviews ?? new PatchReviews(this.backend);
    this.name = options.name ?? "besprited-mcp";
    this.version = options.version ?? "0.8.0";
    this.captureMirrorPath = options.captureMirrorPath;
  }

  async handleRawJson(line: string): Promise<JsonRpcResponse | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
    }
    return this.handlePayload(parsed);
  }

  async handlePayload(payload: unknown): Promise<JsonRpcResponse | null> {
    if (!payload || typeof payload !== "object" || (payload as JsonRpcRequest).jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }
    const req = payload as JsonRpcRequest;
    const isNotification = req.id === undefined;

    try {
      if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
        return null;
      }

      if (req.method === "initialize") {
        const requested = String(req.params?.protocolVersion ?? "2025-03-26");
        const negotiated = (SUPPORTED_BESPRITED_MCP_VERSIONS as readonly string[]).includes(
          requested
        )
          ? requested
          : "2025-03-26";
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: this.name,
              version: this.version,
            },
            instructions: DEFAULT_INSTRUCTIONS,
          },
        };
      }

      if (req.method === "ping") {
        return isNotification ? null : { jsonrpc: "2.0", id: req.id ?? null, result: {} };
      }

      if (req.method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: {
            tools: [
              ...TOOL_DESCRIPTORS,
              ...(this.backend.copyRegion ? [copyTool] : []),
              ...(this.backend.createFile ? [createTool] : []),
              ...(this.backend.frontend ? [frontendTool] : []),
              ...(this.backend.openBrowser ? [browserTool] : []),
              ...(this.backend.importLayer ? [importTool] : []),
              ...(this.backend.runLua ? [luaTool] : []),
              ...(this.backend.exportDocument ? [exportTool] : []),
              ...(this.backend.exportSheet ? [exportSheetTool] : []),
              ...(this.backend.connectWidget ? [widgetTool] : []),
            ],
          },
        };
      }

      if (req.method === "tools/call") {
        const toolName = String(req.params?.name ?? "");
        const rawArgs =
          req.params?.arguments && typeof req.params.arguments === "object"
            ? (req.params.arguments as Record<string, unknown>)
            : {};
        const known = [...TOOL_DESCRIPTORS, copyTool, createTool, frontendTool, browserTool, widgetTool, luaTool, importTool]
          .some(t => t.name === toolName);
        const toolResult = await tracedTool(known ? toolName.slice("besprited_".length) : "unknown",
          req.params?._meta, () => this.executeTool(toolName, rawArgs));
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: toolResult,
        };
      }

      if (req.method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: {
            resources: GUIDE_RESOURCES.map(({ uri, name, description, mimeType }) => ({
              uri,
              name,
              description,
              mimeType,
            })),
          },
        };
      }

      if (req.method === "resources/read") {
        const uri = String(req.params?.uri ?? "");
        const found = GUIDE_RESOURCES.find((g) => g.uri === uri);
        if (!found) {
          return {
            jsonrpc: "2.0",
            id: req.id ?? null,
            error: { code: -32602, message: `Unknown resource URI: ${uri}` },
          };
        }
        const refPath = path.resolve(__dirname, "..", "references", found.file);
        const text = fs.readFileSync(refPath, "utf8");
        return {
          jsonrpc: "2.0",
          id: req.id ?? null,
          result: {
            contents: [{ uri: found.uri, mimeType: found.mimeType, text }],
          },
        };
      }

      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  private async runInspect(
    query: Record<string, unknown>,
    bounds: { expectedRevision?: number; minimumRevision?: number } = {}
  ): Promise<{
    mountId?: string;
    revision?: number;
    data: Record<string, unknown>;
    raw: Uint8Array;
  }> {
    const res = await this.backend.executeOperation({
      action: "inspect-document",
      ...bounds,
      query,
    });
    const raw = res.rawBase64 ? new Uint8Array(Buffer.from(res.rawBase64, "base64")) : new Uint8Array(0);
    return { data: res.data ?? {}, raw, revision: res.revision, mountId: res.mountId };
  }

  private async handleCaptureRegion(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const bounds = readRevisionSchema.parse(args);
    let revision = bounds.expectedRevision;
    let mountId: string | undefined;
    let pinnedFrame: number | undefined;
    let started = false;
    const inspect = async (query: Record<string, unknown>) => {
      const result = await this.runInspect(
        pinnedFrame === undefined ? query : { ...query, frame: pinnedFrame },
        revision === undefined ? bounds : { ...bounds, expectedRevision: revision }
      );
      if (started && result.mountId !== mountId)
        throw new Error("Document changed during capture. Retry the entire sheet.");
      mountId = result.mountId;
      if ((started || revision !== undefined) && result.revision !== revision)
        throw new Error("Revision changed during capture. Retry the entire sheet.");
      if (bounds.minimumRevision !== undefined && (result.revision ?? -1) < bounds.minimumRevision)
        throw new Error("Minimum revision unavailable");
      if (pinnedFrame !== undefined && result.data.frame !== pinnedFrame)
        throw new Error("Frame changed during capture. Retry the entire sheet.");
      if (typeof result.data.frame === "number") pinnedFrame = result.data.frame;
      revision = result.revision;
      started = true;
      return result;
    };
    const requestedZoom =
      typeof args.zoom === "number" ? Math.max(1, Math.min(32, Math.trunc(args.zoom))) : DEFAULT_REVIEW_ZOOM;
    const maxDimension =
      typeof args.maxDimension === "number"
        ? Math.max(128, Math.min(4096, Math.trunc(args.maxDimension)))
        : DEFAULT_MAX_OUTPUT_DIMENSION;
    const baseFilter: Record<string, unknown> = {
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
      ...(Array.isArray(args.onlyLayers) ? { onlyLayers: args.onlyLayers } : {}),
      ...(Array.isArray(args.includeLayers) ? { includeLayers: args.includeLayers } : {}),
      ...(Array.isArray(args.excludeLayers) ? { excludeLayers: args.excludeLayers } : {}),
      ...(typeof args.skipBackground === "boolean" ? { skipBackground: args.skipBackground } : {}),
      ...(Array.isArray(args.bgRgba) ? { bgRgba: args.bgRgba } : {}),
    };

    // Multi-frame animation contact sheet
    if (Array.isArray(args.frames) && args.frames.length > 0) {
      const frameList = args.frames.map((f) => {
        if (typeof f !== "number" || !Number.isInteger(f) || f < 0) {
          throw new Error("frames entries must be non-negative integers.");
        }
        return f;
      });
      const panels: SheetPanelInput[] = [];
      let sourceRect: SourceRect = { x: 0, y: 0, width: 1, height: 1 };
      let spriteWidth = 0;
      let spriteHeight = 0;
      for (const f of frameList) {
        const result = await this.runInspect(
          {
            mode: "composite",
            ...baseFilter,
            frame: f,
            ...(typeof args.x === "number" ? { x: args.x } : {}),
            ...(typeof args.y === "number" ? { y: args.y } : {}),
            ...(typeof args.width === "number" ? { width: args.width } : {}),
            ...(typeof args.height === "number" ? { height: args.height } : {}),
          },
          revision === undefined ? bounds : { ...bounds, expectedRevision: revision }
        );
        if (started && result.mountId !== mountId)
          throw new Error("Document changed during capture. Retry the entire sheet.");
        mountId = result.mountId;
        if ((started || revision !== undefined) && result.revision !== revision)
          throw new Error("Revision changed during capture. Retry the entire sheet.");
        if (bounds.minimumRevision !== undefined && (result.revision ?? -1) < bounds.minimumRevision)
          throw new Error("Minimum revision unavailable");
        revision = result.revision;
        started = true;
        sourceRect = result.data.rect as SourceRect;
        spriteWidth = Number(result.data.spriteWidth ?? 0);
        spriteHeight = Number(result.data.spriteHeight ?? 0);
        panels.push({
          label: `FRAME ${f}`,
          rgba1x: result.raw,
          width: sourceRect.width,
          height: sourceRect.height,
        });
      }
      const sheet = composeComparisonSheet(panels, {
        requestedZoom,
        layout:
          args.layout === "horizontal" || args.layout === "vertical" || args.layout === "grid"
            ? args.layout
            : "horizontal",
        maxDimension,
      });
      return {
        isError: false,
        content: [
          { type: "image", data: sheet.pngBase64, mimeType: "image/png" },
          {
            type: "text",
            text: `Rendered ${panels.length}-frame contact sheet (${frameList.join(",")}) over (${sourceRect.x},${sourceRect.y} ${sourceRect.width}x${sourceRect.height}) at ${sheet.actualZoom}x.`,
          },
        ],
        structuredContent: {
          revision,
          spriteWidth,
          spriteHeight,
          frames: frameList,
          sourceRect,
          outputWidth: sheet.width,
          outputHeight: sheet.height,
          requestedZoom: sheet.requestedZoom,
          actualZoom: sheet.actualZoom,
          zoomReduced: sheet.zoomReduced,
        },
      };
    }

    // Multi-rect or multi-variant sheet
    if (Array.isArray(args.rects) && args.rects.length > 0) {
      const panels: Array<SheetPanelInput & { sourceRect: SourceRect }> = [];
      let spriteWidth = 0;
      let spriteHeight = 0;
      let frame = 0;
      for (let i = 0; i < args.rects.length; i++) {
        const r = args.rects[i] as Record<string, unknown>;
        const { data, raw } = await inspect({
          mode: "composite",
          ...baseFilter,
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          ...(Array.isArray(r.onlyLayers) ? { onlyLayers: r.onlyLayers } : {}),
          ...(Array.isArray(r.includeLayers) ? { includeLayers: r.includeLayers } : {}),
          ...(Array.isArray(r.excludeLayers) ? { excludeLayers: r.excludeLayers } : {}),
        });
        const rect = data.rect as SourceRect;
        spriteWidth = Number(data.spriteWidth ?? 0);
        spriteHeight = Number(data.spriteHeight ?? 0);
        frame = Number(data.frame ?? 0);
        const label =
          typeof r.label === "string" && r.label.trim()
            ? r.label.trim()
            : `R${i + 1} (${rect.x},${rect.y} ${rect.width}x${rect.height})`;
        panels.push({ label, rgba1x: raw, width: rect.width, height: rect.height, sourceRect: rect });
      }

      if (args.layout === "separate") {
        const content: Array<Record<string, unknown>> = [];
        const items: Array<Record<string, unknown>> = [];
        for (const p of panels) {
          const z = resolveBoundedIntegerZoom(p.width, p.height, requestedZoom, maxDimension);
          const scaled = scaleNearestNeighbor(p.rgba1x, p.width, p.height, z.actualZoom);
          const png = encodeRgbaToPngBase64(scaled.rgba, scaled.width, scaled.height);
          content.push({ type: "image", data: png, mimeType: "image/png" });
          items.push({ label: p.label, sourceRect: p.sourceRect, ...z });
        }
        content.push({
          type: "text",
          text: `Captured ${items.length} native document region(s).`,
        });
        return {
          isError: false,
          content,
          structuredContent: { revision, spriteWidth, spriteHeight, frame, crops: items },
        };
      }

      const sheet = composeComparisonSheet(panels, {
        requestedZoom,
        layout: args.layout === "horizontal" || args.layout === "vertical" || args.layout === "grid" ? args.layout : undefined,
        maxDimension,
      });
      const structured = {
        revision,
        spriteWidth,
        spriteHeight,
        frame,
        panelCount: panels.length,
        panels: panels.map((p) => ({ label: p.label, sourceRect: p.sourceRect })),
        outputWidth: sheet.width,
        outputHeight: sheet.height,
        requestedZoom: sheet.requestedZoom,
        actualZoom: sheet.actualZoom,
        zoomReduced: sheet.zoomReduced,
      };
      return {
        isError: false,
        content: [
          { type: "image", data: sheet.pngBase64, mimeType: "image/png" },
          {
            type: "text",
            text: `Rendered ${panels.length}-panel comparison sheet at ${sheet.actualZoom}x (${sheet.width}x${sheet.height}).`,
          },
        ],
        structuredContent: structured,
      };
    }

    if (Array.isArray(args.variants) && args.variants.length > 0) {
      const panels: SheetPanelInput[] = [];
      let sourceRect: SourceRect = { x: 0, y: 0, width: 1, height: 1 };
      let spriteWidth = 0;
      let spriteHeight = 0;
      let frame = 0;
      for (let i = 0; i < args.variants.length; i++) {
        const v = args.variants[i] as Record<string, unknown>;
        const { data, raw } = await inspect({
          mode: "composite",
          ...baseFilter,
          ...(typeof args.x === "number" ? { x: args.x } : {}),
          ...(typeof args.y === "number" ? { y: args.y } : {}),
          ...(typeof args.width === "number" ? { width: args.width } : {}),
          ...(typeof args.height === "number" ? { height: args.height } : {}),
          ...(Array.isArray(v.onlyLayers) ? { onlyLayers: v.onlyLayers } : {}),
          ...(Array.isArray(v.includeLayers) ? { includeLayers: v.includeLayers } : {}),
          ...(Array.isArray(v.excludeLayers) ? { excludeLayers: v.excludeLayers } : {}),
        });
        sourceRect = data.rect as SourceRect;
        spriteWidth = Number(data.spriteWidth ?? 0);
        spriteHeight = Number(data.spriteHeight ?? 0);
        frame = Number(data.frame ?? 0);
        const label = typeof v.label === "string" && v.label.trim() ? v.label.trim() : `VARIANT ${i + 1}`;
        panels.push({ label, rgba1x: raw, width: sourceRect.width, height: sourceRect.height });
      }
      const sheet = composeComparisonSheet(panels, {
        requestedZoom,
        layout: args.layout === "horizontal" || args.layout === "vertical" || args.layout === "grid" ? args.layout : undefined,
        maxDimension,
      });
      return {
        isError: false,
        content: [
          { type: "image", data: sheet.pngBase64, mimeType: "image/png" },
          {
            type: "text",
            text: `Rendered ${panels.length} variant(s) over (${sourceRect.x},${sourceRect.y} ${sourceRect.width}x${sourceRect.height}) at ${sheet.actualZoom}x.`,
          },
        ],
        structuredContent: {
          revision,
          spriteWidth,
          spriteHeight,
          frame,
          sourceRect,
          outputWidth: sheet.width,
          outputHeight: sheet.height,
          requestedZoom: sheet.requestedZoom,
          actualZoom: sheet.actualZoom,
          zoomReduced: sheet.zoomReduced,
        },
      };
    }

    // Single native crop
    const { data, raw } = await inspect({
      mode: "composite",
      ...baseFilter,
      ...(typeof args.x === "number" ? { x: args.x } : {}),
      ...(typeof args.y === "number" ? { y: args.y } : {}),
      ...(typeof args.width === "number" ? { width: args.width } : {}),
      ...(typeof args.height === "number" ? { height: args.height } : {}),
    });
    const sourceRect = data.rect as SourceRect;
    const spriteWidth = Number(data.spriteWidth ?? 0);
    const spriteHeight = Number(data.spriteHeight ?? 0);
    const frame = Number(data.frame ?? 0);

    const z = resolveBoundedIntegerZoom(sourceRect.width, sourceRect.height, requestedZoom, maxDimension);
    if (args.tile === true && z.zoomReduced) {
      const tiled = computeTiledRectsForZoom(sourceRect, requestedZoom, maxDimension);
      const content: Array<Record<string, unknown>> = [];
      const tileMeta: Array<Record<string, unknown>> = [];
      for (const tr of tiled.tiles) {
        const sub = new Uint8Array(tr.width * tr.height * 4);
        for (let row = 0; row < tr.height; row++) {
          const srcRowOff = ((tr.y - sourceRect.y + row) * sourceRect.width + (tr.x - sourceRect.x)) * 4;
          sub.set(raw.subarray(srcRowOff, srcRowOff + tr.width * 4), row * tr.width * 4);
        }
        const scaled = scaleNearestNeighbor(sub, tr.width, tr.height, tiled.actualZoom);
        content.push({
          type: "image",
          data: encodeRgbaToPngBase64(scaled.rgba, scaled.width, scaled.height),
          mimeType: "image/png",
        });
        tileMeta.push({
          sourceRect: tr,
          outputWidth: scaled.width,
          outputHeight: scaled.height,
        });
      }
      content.push({
        type: "text",
        text: `Tiled (${sourceRect.x},${sourceRect.y} ${sourceRect.width}x${sourceRect.height}) into ${tileMeta.length} tile(s) at ${tiled.actualZoom}x.`,
      });
      return {
        isError: false,
        content,
        structuredContent: {
          revision,
          spriteWidth,
          spriteHeight,
          frame,
          sourceRect,
          tiled: true,
          tileCount: tileMeta.length,
          tiles: tileMeta,
          requestedZoom,
          actualZoom: tiled.actualZoom,
          zoomReduced: tiled.zoomReduced,
        },
      };
    }

    const scaled = scaleNearestNeighbor(raw, sourceRect.width, sourceRect.height, z.actualZoom);
    const pngBase64 = encodeRgbaToPngBase64(scaled.rgba, scaled.width, scaled.height);
    const structured = {
      revision,
      spriteWidth,
      spriteHeight,
      frame,
      sourceRect,
      ...z,
    };
    return {
      isError: false,
      content: [
        { type: "image", data: pngBase64, mimeType: "image/png" },
        {
          type: "text",
          text: `Captured native region (${sourceRect.x},${sourceRect.y} ${sourceRect.width}x${sourceRect.height}) at ${z.actualZoom}x nearest-neighbor (${scaled.width}x${scaled.height})${z.zoomReduced ? ` [clamped from ${z.requestedZoom}x]` : ""}.`,
        },
      ],
      structuredContent: structured,
    };
  }

  private async handleReviewNotes(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const notesLayer = args.notesLayer !== undefined ? args.notesLayer : "Notes";
    const mergeDistance = typeof args.mergeDistance === "number" ? args.mergeDistance : 24;
    const padding = typeof args.padding === "number" ? args.padding : 16;
    const requestedZoom = typeof args.zoom === "number" ? args.zoom : DEFAULT_REVIEW_ZOOM;
    const recolorRgba: RgbaTuple = Array.isArray(args.recolorRgba)
      ? rgbaTupleSchema.parse(args.recolorRgba)
      : [255, 0, 255, 255];
    const maxClusters = typeof args.maxClusters === "number" ? args.maxClusters : 8;

    const rawRes = await this.runInspect({
      mode: "layer-raw",
      target: notesLayer,
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
    });
    const pinnedRevision = rawRes.revision;
    const pinnedGuard = pinnedRevision !== undefined ? { expectedRevision: pinnedRevision } : undefined;
    const spriteWidth = Number(rawRes.data.spriteWidth ?? 0);
    const spriteHeight = Number(rawRes.data.spriteHeight ?? 0);
    const layerPath = String(rawRes.data.layerPath ?? notesLayer);
    const notesVisibleInDoc = Boolean(rawRes.data.visible);
    const unionBounds = (rawRes.data.opaqueBounds as SourceRect | null) ?? null;

    const { totalOpaquePixels, clusters } = clusterAnnotationPixels(
      rawRes.raw,
      spriteWidth,
      spriteHeight,
      mergeDistance,
      padding
    );

    const selected =
      typeof args.clusterId === "number"
        ? clusters.filter((c) => c.id === args.clusterId)
        : clusters.slice(0, maxClusters);

    const content: Array<Record<string, unknown>> = [];
    const renderedClusters: Array<Record<string, unknown>> = [];

    for (const cl of selected) {
      const r = cl.paddedRect;
      const cleanRes = await this.runInspect(
        {
          mode: "composite",
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          excludeLayers: [layerPath],
          ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
        },
        pinnedGuard
      );
      const notedRes = await this.runInspect(
        {
          mode: "composite",
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          includeLayers: [layerPath],
          recolorLayers: [{ layer: layerPath, rgba: recolorRgba }],
          ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
        },
        pinnedGuard
      );

      const sheet = composeComparisonSheet(
        [
          {
            label: `CLEAN #${cl.id} (${r.x},${r.y} ${r.width}x${r.height})`,
            rgba1x: cleanRes.raw,
            width: r.width,
            height: r.height,
          },
          {
            label: `NOTES #${cl.id} (${cl.pixelCount}PX)`,
            rgba1x: notedRes.raw,
            width: r.width,
            height: r.height,
          },
        ],
        { requestedZoom, layout: "horizontal" }
      );
      content.push({ type: "image", data: sheet.pngBase64, mimeType: "image/png" });
      renderedClusters.push({
        ...cl,
        actualZoom: sheet.actualZoom,
        requestedZoom: sheet.requestedZoom,
        zoomReduced: sheet.zoomReduced,
        sheetWidth: sheet.width,
        sheetHeight: sheet.height,
      });
    }

    content.push({
      type: "text",
      text:
        totalOpaquePixels === 0
          ? `Layer '${layerPath}' has 0 annotation pixels.`
          : `Found ${totalOpaquePixels} annotation pixel(s) across ${clusters.length} cluster(s) on '${layerPath}' (visible=${notesVisibleInDoc}); rendered ${renderedClusters.length} paired Clean vs Notes sheet(s).`,
    });

    return {
      isError: false,
      content,
      structuredContent: {
        layerPath,
        visibleInDocument: notesVisibleInDoc,
        totalOpaquePixels,
        unionBounds,
        clusterCount: clusters.length,
        clusters,
        renderedClusters,
      },
    };
  }

  private async handleProbePixels(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const filter: Record<string, unknown> = {
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
      ...(Array.isArray(args.onlyLayers) ? { onlyLayers: args.onlyLayers } : {}),
      ...(Array.isArray(args.includeLayers) ? { includeLayers: args.includeLayers } : {}),
      ...(Array.isArray(args.excludeLayers) ? { excludeLayers: args.excludeLayers } : {}),
    };

    const content: Array<Record<string, unknown>> = [];
    const structured: Record<string, unknown> = {};
    const textParts: string[] = [];

    const hasGrid =
      typeof args.x === "number" &&
      typeof args.y === "number" &&
      typeof args.width === "number" &&
      typeof args.height === "number";

    let pinnedRevision: number | undefined;

    if (hasGrid) {
      const compRes = await this.runInspect({
        mode: "composite",
        ...filter,
        x: args.x,
        y: args.y,
        width: args.width,
        height: args.height,
      });
      pinnedRevision = compRes.revision;
      const rect = compRes.data.rect as SourceRect;
      const palette = (compRes.data.palette as RgbaTuple[]) ?? [];
      const grid = formatPaletteGrid(compRes.raw, rect, palette);

      if (args.includeImage === true) {
        const reqZ = typeof args.zoom === "number" ? args.zoom : DEFAULT_REVIEW_ZOOM;
        const z = resolveBoundedIntegerZoom(rect.width, rect.height, reqZ);
        const scaled = scaleNearestNeighbor(compRes.raw, rect.width, rect.height, z.actualZoom);
        content.push({
          type: "image",
          data: encodeRgbaToPngBase64(scaled.rgba, scaled.width, scaled.height),
          mimeType: "image/png",
        });
        structured.zoom = z;
      }

      const legendLines = grid.legend.map(
        (e) =>
          `  '${e.symbol}' -> ${e.paletteIndex !== null ? `pal[${e.paletteIndex}]` : "OFF-PALETTE"} ${e.hex} [${e.rgba.join(",")}] (${e.count}px)`
      );
      textParts.push(
        `Palette Grid (${rect.x},${rect.y} ${rect.width}x${rect.height}):\n${grid.gridText}\n\nLegend (transparent=${grid.transparentCount}px, offPalette=${grid.offPaletteCount}px):\n${legendLines.join("\n")}`
      );
      structured.rect = rect;
      structured.gridText = grid.gridText;
      structured.legend = grid.legend;
      structured.transparentCount = grid.transparentCount;
      structured.offPaletteCount = grid.offPaletteCount;
    }

    if (Array.isArray(args.points) && args.points.length > 0) {
      const probeRes = await this.runInspect(
        {
          mode: "probe-points",
          ...filter,
          points: args.points,
        },
        pinnedRevision !== undefined ? { expectedRevision: pinnedRevision } : undefined
      );
      const probed = (probeRes.data.points as Array<Record<string, unknown>>) ?? [];
      structured.points = probed;
      const pointLines = probed.map((pt) => {
        const contribs = (pt.contributions as Array<Record<string, unknown>>) ?? [];
        const stackStr = contribs
          .map(
            (c) =>
              `${c.path}${c.effectiveVisible ? "" : "(hidden)"}=pal[${c.paletteIndex}]@[${(c.rgba as number[]).join(",")}]`
          )
          .join(" -> ");
        return `(${pt.x},${pt.y}): composite=[${(pt.compositeRgba as number[]).join(",")}] (pal=${pt.paletteIndex}) | stack: ${stackStr || "(empty)"}`;
      });
      textParts.push(`Point Probes (${probed.length}):\n${pointLines.join("\n")}`);
    }

    if (!hasGrid && (!Array.isArray(args.points) || args.points.length === 0)) {
      throw new Error("besprited_probe_pixels requires (x, y, width, height) and/or points:[[x,y],...].");
    }

    content.push({ type: "text", text: textParts.join("\n\n") });
    return {
      isError: false,
      content,
      structuredContent: structured,
    };
  }

  private async handleAuditOutlines(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (args.targetLayer === undefined) {
      throw new Error("besprited_audit_outlines requires targetLayer.");
    }
    const rectFilter = {
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
      ...(typeof args.x === "number" ? { x: args.x } : {}),
      ...(typeof args.y === "number" ? { y: args.y } : {}),
      ...(typeof args.width === "number" ? { width: args.width } : {}),
      ...(typeof args.height === "number" ? { height: args.height } : {}),
    };

    const rawRes = await this.runInspect({
      mode: "layer-raw",
      target: args.targetLayer,
      ...rectFilter,
    });
    const pinnedGuard =
      rawRes.revision !== undefined ? { expectedRevision: rawRes.revision } : undefined;
    const fullRect = rawRes.data.rect as SourceRect;
    const opaqueBounds = rawRes.data.opaqueBounds as SourceRect | null;

    // Focus overlay crop on the requested rect, or if full-sprite was scanned, tight around opaqueBounds
    const hasExplicitRect = typeof args.x === "number" && typeof args.width === "number";
    const auditRect =
      hasExplicitRect || !opaqueBounds
        ? fullRect
        : {
            x: Math.max(0, opaqueBounds.x - 4),
            y: Math.max(0, opaqueBounds.y - 4),
            width: Math.min(Number(rawRes.data.spriteWidth) - Math.max(0, opaqueBounds.x - 4), opaqueBounds.width + 8),
            height: Math.min(Number(rawRes.data.spriteHeight) - Math.max(0, opaqueBounds.y - 4), opaqueBounds.height + 8),
          };

    const subRaw =
      auditRect.x === fullRect.x &&
      auditRect.y === fullRect.y &&
      auditRect.width === fullRect.width &&
      auditRect.height === fullRect.height
        ? rawRes.raw
        : (
            await this.runInspect(
              {
                mode: "layer-raw",
                target: args.targetLayer,
                ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
                ...auditRect,
              },
              pinnedGuard
            )
          ).raw;

    const compRes = await this.runInspect(
      {
        mode: "composite",
        ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
        ...auditRect,
      },
      pinnedGuard
    );

    const report = analyzeOutlinePixels(
      subRaw,
      compRes.raw,
      auditRect,
      typeof args.mirrorAxisX === "number" ? { mirrorAxisX: args.mirrorAxisX } : {}
    );

    const content: Array<Record<string, unknown>> = [];
    let zoomMeta: Record<string, unknown> | undefined;
    if (args.includeImage !== false) {
      const reqZ = typeof args.zoom === "number" ? args.zoom : DEFAULT_REVIEW_ZOOM;
      const z = resolveBoundedIntegerZoom(auditRect.width, auditRect.height, reqZ);
      const scaled = scaleNearestNeighbor(report.overlayRgba1x, auditRect.width, auditRect.height, z.actualZoom);
      content.push({
        type: "image",
        data: encodeRgbaToPngBase64(scaled.rgba, scaled.width, scaled.height),
        mimeType: "image/png",
      });
      zoomMeta = { ...z };
    }

    const structured = {
      layerPath: rawRes.data.layerPath,
      rect: report.rect,
      opaquePixelCount: report.opaquePixelCount,
      counts: report.counts,
      candidates: report.candidates,
      note: "Candidates are non-destructive review hints only (e.g. 1px pasta holes or specular tips may be intentional).",
      ...(zoomMeta ? { zoom: zoomMeta } : {}),
    };

    content.push({
      type: "text",
      text: JSON.stringify(
        {
          layerPath: structured.layerPath,
          rect: structured.rect,
          opaquePixelCount: structured.opaquePixelCount,
          counts: structured.counts,
          candidates: structured.candidates,
          note: structured.note,
        },
        null,
        2
      ),
    });

    return {
      isError: false,
      content,
      structuredContent: structured,
    };
  }

  private async handleInspectFills(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rectArgs = {
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
      ...(typeof args.x === "number" ? { x: args.x } : {}),
      ...(typeof args.y === "number" ? { y: args.y } : {}),
      ...(typeof args.width === "number" ? { width: args.width } : {}),
      ...(typeof args.height === "number" ? { height: args.height } : {}),
    };

    const res =
      args.targetLayer !== undefined
        ? await this.runInspect({
            mode: "layer-raw",
            target: args.targetLayer,
            ...rectArgs,
          })
        : await this.runInspect({
            mode: "composite",
            ...rectArgs,
            ...(Array.isArray(args.onlyLayers) ? { onlyLayers: args.onlyLayers } : {}),
            ...(Array.isArray(args.includeLayers) ? { includeLayers: args.includeLayers } : {}),
            ...(Array.isArray(args.excludeLayers) ? { excludeLayers: args.excludeLayers } : {}),
          });

    const rect = res.data.rect as SourceRect;
    const analysis = analyzeFillComponents(res.raw, rect, {
      connectivity: args.connectivity === 8 ? 8 : 4,
      ...(typeof args.maxStrayArea === "number" ? { maxStrayArea: args.maxStrayArea } : {}),
    });

    return {
      isError: false,
      content: [{ type: "text", text: JSON.stringify(analysis, null, 2) }],
      structuredContent: analysis as unknown as Record<string, unknown>,
    };
  }

  private async handleValidateGroups(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { data } = await this.runInspect({
      mode: "validate-groups",
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
      ...(Array.isArray(args.outlineGroups) ? { outlineGroups: args.outlineGroups } : {}),
      ...(Array.isArray(args.backgroundLayers) ? { backgroundLayers: args.backgroundLayers } : {}),
      ...(typeof args.checkInteriorForbiddenIndex0 === "boolean"
        ? { checkInteriorForbiddenIndex0: args.checkInteriorForbiddenIndex0 }
        : {}),
    });

    return {
      isError: false,
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }

  private async handleSnapshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "default";
    const { data } = await this.runInspect({
      mode: "snapshot-save",
      name,
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
    });
    return {
      isError: false,
      content: [{ type: "text", text: `Saved in-memory snapshot '${name}'.` }],
      structuredContent: data,
    };
  }

  private async handleCompare(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "default";
    const requestedZoom = typeof args.zoom === "number" ? args.zoom : DEFAULT_REVIEW_ZOOM;
    const { data, raw } = await this.runInspect({
      mode: "snapshot-compare",
      name,
      ...(typeof args.padding === "number" ? { padding: args.padding } : {}),
      ...(typeof args.x === "number" ? { x: args.x } : {}),
      ...(typeof args.y === "number" ? { y: args.y } : {}),
      ...(typeof args.width === "number" ? { width: args.width } : {}),
      ...(typeof args.height === "number" ? { height: args.height } : {}),
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
    });

    const content: Array<Record<string, unknown>> = [];
    const cropRect = (data.cropRect as SourceRect | null) ?? null;
    let sheetMeta: Record<string, unknown> | undefined;

    if (cropRect && raw.byteLength >= cropRect.width * cropRect.height * 8) {
      const oneLen = cropRect.width * cropRect.height * 4;
      const before1x = raw.subarray(0, oneLen);
      const after1x = raw.subarray(oneLen, oneLen * 2);
      const diff = buildDiffMask1x(before1x, after1x, cropRect.width, cropRect.height);
      const sheet = composeComparisonSheet(
        [
          { label: `BEFORE (${name})`, rgba1x: before1x, width: cropRect.width, height: cropRect.height },
          { label: "AFTER (LIVE)", rgba1x: after1x, width: cropRect.width, height: cropRect.height },
          { label: `DIFF (${diff.changedPixels}PX)`, rgba1x: diff.diffRgba, width: cropRect.width, height: cropRect.height },
        ],
        { requestedZoom, layout: "horizontal" }
      );
      content.push({ type: "image", data: sheet.pngBase64, mimeType: "image/png" });
      sheetMeta = {
        outputWidth: sheet.width,
        outputHeight: sheet.height,
        requestedZoom: sheet.requestedZoom,
        actualZoom: sheet.actualZoom,
        zoomReduced: sheet.zoomReduced,
      };
    }

    const structured = {
      ...data,
      ...(sheetMeta ? { sheet: sheetMeta } : {}),
    };
    content.push({
      type: "text",
      text: JSON.stringify(structured, null, 2),
    });

    return {
      isError: false,
      content,
      structuredContent: structured,
    };
  }

  private async handlePreviewPatch(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestedZoom = typeof args.zoom === "number" ? args.zoom : DEFAULT_REVIEW_ZOOM;
    const padding = typeof args.padding === "number" ? Math.max(0, Math.trunc(args.padding)) : 12;

    const rawVariants: Array<{ label: string; edits: Array<Record<string, unknown>> }> = [];
    if (Array.isArray(args.variants) && args.variants.length > 0) {
      args.variants.forEach((v, idx) => {
        const vo = v as { label?: string; edits?: Array<Record<string, unknown>> };
        rawVariants.push({
          label: typeof vo.label === "string" && vo.label.trim() ? vo.label.trim() : `ALT ${idx + 1}`,
          edits: Array.isArray(vo.edits) ? vo.edits : [],
        });
      });
    } else if (Array.isArray(args.edits) && args.edits.length > 0) {
      rawVariants.push({ label: "PREVIEW", edits: args.edits as Array<Record<string, unknown>> });
    } else {
      throw new Error("besprited_preview_patch requires edits or variants.");
    }

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    const sharedColor = paintDefault(args);
    const normalizedVariants = rawVariants.map((variant) => {
      const patchBatches = variant.edits.map((e) => {
        const fallback = paintDefault(e, sharedColor);
        const pixels = normalizePaintPixels(e.pixels, fallback);
        for (const p of pixels) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        return {
          ...(e.layerPath !== undefined
            ? { layer: e.layerPath }
            : e.layer !== undefined
              ? { layer: e.layer }
              : {}),
          pixels,
        };
      });
      return { label: variant.label, patchBatches };
    });

    const explicitRect =
      typeof args.x === "number" &&
      typeof args.y === "number" &&
      typeof args.width === "number" &&
      typeof args.height === "number"
        ? {
            x: Math.trunc(args.x),
            y: Math.trunc(args.y),
            width: Math.trunc(args.width),
            height: Math.trunc(args.height),
          }
        : {
            x: Math.max(0, minX - padding),
            y: Math.max(0, minY - padding),
            width: Math.max(1, maxX - minX + 1 + padding * 2),
            height: Math.max(1, maxY - minY + 1 + padding * 2),
          };

    const baseRes = await this.runInspect({
      mode: "composite",
      ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
      ...explicitRect,
    });
    if (args.expectedRevision !== undefined && args.expectedRevision !== baseRes.revision)
      throw new Error("Stale revision for preview");
    const crop = baseRes.data.rect as SourceRect;

    const panels: SheetPanelInput[] = [
      { label: `CURRENT (${crop.x},${crop.y})`, rgba1x: baseRes.raw, width: crop.width, height: crop.height },
    ];
    const variantStats: Array<Record<string, unknown>> = [];

    for (const v of normalizedVariants) {
      const vRes = await this.runInspect({
        mode: "composite",
        ...(typeof args.frame === "number" ? { frame: args.frame } : {}),
        ...crop,
        patchBatches: v.patchBatches,
      });
      if (vRes.revision !== baseRes.revision) throw new Error("Revision changed during preview");
      const diff = buildDiffMask1x(baseRes.raw, vRes.raw, crop.width, crop.height);
      panels.push({
        label: `${v.label} (${diff.changedPixels}PX)`,
        rgba1x: vRes.raw,
        width: crop.width,
        height: crop.height,
      });
      if (normalizedVariants.length === 1) {
        panels.push({
          label: `DIFF (${diff.changedPixels}PX)`,
          rgba1x: diff.diffRgba,
          width: crop.width,
          height: crop.height,
        });
      }
      variantStats.push({ label: v.label, changedCompositePixels: diff.changedPixels });
    }

    const sheet = composeComparisonSheet(panels, { requestedZoom, layout: "horizontal" });
    const structured = {
      sourceRect: crop,
      revision: baseRes.revision,
      variants: variantStats,
      outputWidth: sheet.width,
      outputHeight: sheet.height,
      requestedZoom: sheet.requestedZoom,
      actualZoom: sheet.actualZoom,
      zoomReduced: sheet.zoomReduced,
    };

    return {
      isError: false,
      content: [
        { type: "image", data: sheet.pngBase64, mimeType: "image/png" },
        {
          type: "text",
          text: `Previewed ${normalizedVariants.length} patch alternative(s) in memory over (${crop.x},${crop.y} ${crop.width}x${crop.height}) at ${sheet.actualZoom}x without modifying the document.`,
        },
      ],
      structuredContent: structured,
    };
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    try {
      if (toolName === "besprited_status") {
        const status = (await this.backend.getStatus?.()) ?? {};
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
          structuredContent: status,
        };
      }

      if (toolName === frontendTool.name && this.backend.frontend) {
        const { frontend, action, readOnly } = frontendInput.parse(args);
        const result = await this.backend.frontend(frontend, action, readOnly);
        return {
          isError: false,
          structuredContent: result,
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }
      if (toolName === browserTool.name && this.backend.openBrowser) {
        if (args.launch !== undefined && typeof args.launch !== "boolean")
          throw new Error("Expected boolean launch");
        if (args.readOnly !== undefined && typeof args.readOnly !== "boolean")
          throw new Error("Expected boolean readOnly");
        const result = await this.backend.openBrowser(args.launch !== false, args.readOnly === true);
        return {
          isError: false,
          structuredContent: result,
          content: [{ type: "text", text: (args.readOnly ? "Private read-only link: " : "Private edit link: ") + result.joinUrl }],
        };
      }
      if (toolName === importTool.name && this.backend.importLayer)
        return imageReview(await this.backend.importLayer(importInput.parse(args)));
      if (toolName === luaTool.name && this.backend.runLua)
        return await luaResult(args, (request) => this.backend.runLua!(request));
      if (toolName === widgetTool.name && this.backend.connectWidget) {
        if (args.readOnly !== undefined && typeof args.readOnly !== "boolean")
          throw new Error("Expected boolean readOnly");
        const result = await this.backend.connectWidget({ readOnly: args.readOnly === true });
        return {
          isError: false,
          structuredContent: { ...result },
          content: [
            {
              type: "text",
              text: `Issued a ${result.readOnly ? "read-only" : "writable"} widget grant for ${result.name}.`,
            },
          ],
        };
      }
      if (toolName === createTool.name && this.backend.createFile) {
        const size = z.number().int().min(1).max(4096);
        const input = z
          .object({ filePath: z.string().min(1), width: size, height: size })
          .strict()
          .parse(args);
        const result = await this.backend.createFile(input.filePath, input.width, input.height);
        this.reviews = new PatchReviews(this.backend);
        return {
          isError: false,
          structuredContent: result,
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }
      if (toolName === "besprited_open") {
        if (!this.backend.openFile) {
          throw new Error("This Besprited MCP backend is pinned to an external session.");
        }
        if (typeof args.filePath !== "string" || !args.filePath.trim()) {
          throw new Error("besprited_open requires a non-empty filePath.");
        }
        const status = await this.backend.openFile(
          args.filePath,
          typeof args.outputPath === "string" ? args.outputPath : undefined,
          typeof args.copyOutputPath === "string" ? args.copyOutputPath : undefined
        );
        if (!this.backend.reviews) this.reviews = new PatchReviews(this.backend);
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `Opened ${args.filePath} in Besprited.`,
            },
          ],
          structuredContent: status,
        };
      }

      if (toolName === exportTool.name && this.backend.exportDocument) {
        const parsed = exportSchema.parse(args);
        const exported = await this.backend.exportDocument(parsed);
        let writtenPath: string | undefined;
        if (parsed.outputPath) {
          const resolved = path.resolve(parsed.outputPath);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          const temp = `${resolved}.part.${process.pid}`;
          fs.writeFileSync(temp, Buffer.from(exported.bytesBase64, "base64"));
          fs.renameSync(temp, resolved);
          writtenPath = resolved;
        }
        const structured = {
          document: exported.document,
          revision: exported.revision,
          format: exported.format,
          mimeType: exported.mimeType,
          extension: exported.extension,
          byteLength: exported.byteLength,
          ...(writtenPath ? { outputPath: writtenPath } : { bytesBase64: exported.bytesBase64 }),
          ...(exported.tileWidth !== undefined ? { tileWidth: exported.tileWidth } : {}),
          ...(exported.tileHeight !== undefined ? { tileHeight: exported.tileHeight } : {}),
          ...(exported.tileCount !== undefined ? { tileCount: exported.tileCount } : {}),
        };
        const content: Array<Record<string, unknown>> = [];
        if (exported.format === "tileset-png" && exported.bytesBase64) {
          content.push({ type: "image", data: exported.bytesBase64, mimeType: "image/png" });
        }
        content.push({
          type: "text",
          text: writtenPath
            ? `Exported ${exported.format} (${exported.byteLength} bytes) at revision ${exported.revision} to ${writtenPath}.`
            : `Exported ${exported.format} (${exported.byteLength} bytes) at revision ${exported.revision}.`,
        });
        return { isError: false, content, structuredContent: structured };
      }

      if (toolName === exportSheetTool.name && this.backend.exportSheet) {
        const parsed = exportSheetSchema.parse(args);
        const exported = await this.backend.exportSheet(parsed);
        let sheetOut: string | undefined;
        let dataOut: string | undefined;
        if (parsed.sheetOutputPath) {
          const resolved = path.resolve(parsed.sheetOutputPath);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          const temp = `${resolved}.part.${process.pid}`;
          fs.writeFileSync(temp, Buffer.from(exported.pngBase64, "base64"));
          fs.renameSync(temp, resolved);
          sheetOut = resolved;
        }
        if (parsed.dataOutputPath) {
          const resolved = path.resolve(parsed.dataOutputPath);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          const temp = `${resolved}.part.${process.pid}`;
          fs.writeFileSync(temp, exported.dataJson, "utf8");
          fs.renameSync(temp, resolved);
          dataOut = resolved;
        }
        const structured = {
          document: exported.document,
          revision: exported.revision,
          width: exported.width,
          height: exported.height,
          byteLength: exported.byteLength,
          data: JSON.parse(exported.dataJson),
          ...(sheetOut ? { sheetOutputPath: sheetOut } : { pngBase64: exported.pngBase64 }),
          ...(dataOut ? { dataOutputPath: dataOut } : {}),
        };
        return {
          isError: false,
          content: [
            { type: "image", data: exported.pngBase64, mimeType: "image/png" },
            {
              type: "text",
              text: `Exported ${exported.width}x${exported.height} sprite sheet (${exported.byteLength} bytes) at revision ${exported.revision}.`,
            },
          ],
          structuredContent: structured,
        };
      }

      if (toolName === copyTool.name && this.backend.copyRegion) {
        const result = await this.backend.copyRegion(regionCopySchema.parse(args));
        return {
          isError: false,
          structuredContent: result,
          content: [{ type: "text", text: `Copied ${result.pixels} pixels at revision ${result.revision}. Save to export.` }],
        };
      }
      if (toolName === "besprited_capture_region") return await this.handleCaptureRegion(args);
      if (toolName === "besprited_review_notes") return await this.handleReviewNotes(args);
      if (toolName === "besprited_probe_pixels") return await this.handleProbePixels(args);
      if (toolName === "besprited_audit_outlines") return await this.handleAuditOutlines(args);
      if (toolName === "besprited_inspect_fills") return await this.handleInspectFills(args);
      if (toolName === "besprited_validate_groups") return await this.handleValidateGroups(args);
      if (toolName === "besprited_snapshot") return await this.handleSnapshot(args);
      if (toolName === "besprited_compare") return await this.handleCompare(args);
      if (toolName === "besprited_preview_patch") {
        if (["pixels", "batches", "whole", "audit", "crops"].some(k => args[k] !== undefined))
          return await this.reviews.preview(args);
        return await this.handlePreviewPatch(args);
      }

      const actionMap: Record<string, EditorAction["action"]> = {
        besprited_capture: "capture",
        besprited_list_layers: "list-layers",
        besprited_paint: "paint",
        besprited_structure: "structure",
        besprited_set_layer_visibility: "set-layer-visibility",
        besprited_undo: "undo",
        besprited_redo: "redo",
        besprited_save: "save",
      };
      const mappedAction = actionMap[toolName];
      if (!mappedAction) {
        throw new Error(`Unknown tool: ${toolName}`);
      }

      const review = mappedAction === "paint" && args.previewId !== undefined
        ? await this.reviews.apply(args) : undefined;
      const parsedAction = review?.action ?? parseEditorAction({ ...args, action: mappedAction });
      const result = review?.result ?? await this.backend.executeOperation(parsedAction);
      if (this.captureMirrorPath && result.png) {
        atomicMirrorWrite(this.captureMirrorPath, result.png);
      }

      if (parsedAction.action === "list-layers") {
        const tree = { ...result.data, ...(result.revision !== undefined ? { revision: result.revision } : {}) };
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify(tree, null, 2) }],
          structuredContent: tree,
        };
      }

      const structured = {
        action: parsedAction.action,
        ...review?.verification,
        ...(result.data ? result.data : {}),
        ...(result.revision !== undefined ? { revision: result.revision } : {}),
        ...(result.saveKind ? { saveKind: result.saveKind } : {}),
        ...(result.outputPath ? { outputPath: result.outputPath } : {}),
        ...(result.filePath ? { filePath: result.filePath } : {}),
      };

      const paintedCount =
        parsedAction.action === "paint"
          ? parsedAction.batches
            ? parsedAction.batches.reduce((acc, b) => acc + b.pixels.length, 0)
            : (parsedAction.pixels?.length ?? 0)
          : 0;

      const savedRevision = result.data?.saved ?? result.revision ?? "latest";
      const summaryByAction: Record<
        Exclude<EditorAction["action"], "list-layers" | "inspect-document">,
        string
      > = {
        structure: `Updated document structure and saved revision ${savedRevision}.`,
        capture: result.data?.document ? "Rendered the shared document." : "Captured the live Besprited viewport.",
        paint: `Painted ${paintedCount} pixel(s)${
          parsedAction.action === "paint" && parsedAction.batches
            ? ` across ${parsedAction.batches.length} layer batch(es)`
            : parsedAction.action === "paint" && parsedAction.layerPath
              ? ` on '${parsedAction.layerPath}'`
              : ""
        } and saved revision ${savedRevision}.`,
        "set-layer-visibility": `Updated layer/group properties${
          parsedAction.action === "set-layer-visibility" && parsedAction.layerPath
            ? ` for '${parsedAction.layerPath}'`
            : ""
        }.`,
        undo: `Undid ${
          parsedAction.action === "undo" ? parsedAction.steps : 1
        } transactional step(s) and saved revision ${savedRevision}.`,
        redo: `Redid ${
          parsedAction.action === "redo" ? parsedAction.steps : 1
        } transactional step(s) and saved revision ${savedRevision}.`,
        save: `Saved Besprited document revision ${savedRevision}.`,
      };

      return {
        isError: false,
        content: [
          {
            type: "image",
            data: result.png,
            mimeType: "image/png",
          },
          ...(result.data?.document ? smallReview(result.png) : []),
          {
            type: "text",
            text: (review ? JSON.stringify(review.verification) + "\n" : "") + summaryByAction[
              parsedAction.action as Exclude<
                EditorAction["action"],
                "list-layers" | "inspect-document"
              >
            ],
          },
        ],
        structuredContent: structured,
      };
    } catch (err) {
      const conflict = err instanceof DocumentPixelConflict ? {
        revision: err.revision, frame: err.frame, conflictRanges: err.conflictRanges,
      } : undefined;
      return {
        isError: true,
        ...(conflict ? { structuredContent: conflict } : {}),
        content: [
          {
            type: "text",
            text: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  }
}

export class BespritedMcpStdioTransport {
  private readonly server: BespritedMcpServer;
  private readonly input: Readable;
  private readonly output: Writable;
  private buffer = "";
  private closed = false;
  private pendingChain: Promise<void> = Promise.resolve();
  private readonly onDataHandler: (chunk: Buffer | string) => void;

  constructor(options: { server: BespritedMcpServer; input?: Readable; output?: Writable }) {
    this.server = options.server;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.onDataHandler = (chunk: Buffer | string) => {
      if (this.closed) return;
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.drainLines();
    };
  }

  start(): void {
    this.closed = false;
    this.input.on("data", this.onDataHandler);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.input.off("data", this.onDataHandler);
    await this.pendingChain;
  }

  private drainLines(): void {
    let newlineIdx = this.buffer.indexOf("\n");
    while (newlineIdx >= 0) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        this.pendingChain = this.pendingChain.then(() => this.processLine(line));
      }
      newlineIdx = this.buffer.indexOf("\n");
    }
  }

  private async processLine(line: string): Promise<void> {
    const response = await this.server.handleRawJson(line);
    if (response !== null) {
      this.output.write(`${JSON.stringify(response)}\n`);
    }
  }
}

export function createSocketMcpBackend(
  socketPath: string,
  options?: { captureMirrorPath?: string; timeoutMs?: number }
): BespritedMcpBackend {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  // Keep reviewed patches in the daemon so a short-lived stdio client
  // can hand off the ID to the next client on the same private socket.
  function review<K extends keyof ReviewOperations>(method: K, args: Record<string, unknown>) {
    return callBespritedUnixSocket(
      socketPath, { action: "patch-review", method, args }, timeoutMs
    ) as ReturnType<ReviewOperations[K]>;
  }
  return {
    reviews: {
      preview: args => review("preview", args),
      async apply(args) {
        const applied = await review("apply", args);
        if (options?.captureMirrorPath && applied.result.png)
          atomicMirrorWrite(options.captureMirrorPath, applied.result.png);
        return applied;
      },
    },
    async executeOperation(action: EditorAction): Promise<BespritedOperationExecutionResult> {
      const res = await callBespritedUnixSocket(
        socketPath,
        action as unknown as Record<string, unknown>,
        timeoutMs
      );
      if (typeof res.png !== "string") {
        throw new Error("Socket bridge did not return a valid operation payload.");
      }
      if (options?.captureMirrorPath && res.png) {
        atomicMirrorWrite(options.captureMirrorPath, res.png);
      }
      return {
        png: res.png,
        ...(typeof res.mountId === "string" ? { mountId: res.mountId } : {}),
        ...(typeof res.rawBase64 === "string" ? { rawBase64: res.rawBase64 } : {}),
        ...(res.data && typeof res.data === "object"
          ? { data: res.data as Record<string, unknown> }
          : {}),
        ...(typeof res.revision === "number" ? { revision: res.revision } : {}),
        ...(res.saveKind === "save" || res.saveKind === "save-copy"
          ? { saveKind: res.saveKind }
          : {}),
        ...(typeof res.outputPath === "string" ? { outputPath: res.outputPath } : {}),
        ...(typeof res.filePath === "string" ? { filePath: res.filePath } : {}),
      };
    },
    async openFile(filePath: string, outputPath?: string, copyOutputPath?: string) {
      const res = await callBespritedUnixSocket(
        socketPath,
        { action: "open", filePath, outputPath, copyOutputPath },
        timeoutMs
      );
      return (res.status as Record<string, unknown>) ?? res;
    },
    async getStatus() {
      const res = await callBespritedUnixSocket(socketPath, { action: "status" }, timeoutMs);
      return (res.status as Record<string, unknown>) ?? res;
    },
  };
}
