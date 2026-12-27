import type { ImportReply } from "./import-layer";
import { PNG } from "pngjs";
import { z } from "zod";
import {
  buildDiffMask1x,
  scaleNearestNeighbor,
  extractSubRectRgba,
  encodeRgbaToPngBase64,
  DEFAULT_REVIEW_ZOOM,
} from "./inspection";

const index = z.number().int().nonnegative();
const input = z.strictObject({
  source: z.string().min(1).max(65536),
  params: z.record(z.string(), z.string()).optional(),
  frame: index.optional(),
  layer: index.optional(),
  expectedRevision: index.optional(),
  save: z.boolean().optional(),
});
export type LuaRequest = z.infer<typeof input>;
export interface LuaReply {
  document: string;
  revision: number;
  baseRevision: number;
  saved?: number;
  saveError?: string;
  stdout: string;
  frame: number;
  width: number;
  height: number;
  before: string;
  after: string;
  exports: string[];
}
export const luaTool = {
  name: "besprited_lua",
  description:
    "Run a sandboxed, resource-budgeted Luau script (Roblox Luau VM embedded in C++ with bit32, buffer, gradual types, and hard CPU/memory DoS caps) on the open shared sprite as one atomic, undoable edit (best for ramp recoloring, quadrant mirroring, mask checks, or multi-frame/batch pixel ops — do NOT use scripted auto-ellipses or rasterized paths to fake hand-drawn 1x1 outlines, which create 2x2 blobs and L-corners). MCP layer/frame indices are 0-based; Luau frames/layer lists are 1-based; Image pixel coordinates are cel-local (subtract cel.position from canvas coords); use bit32 instead of Lua 5.4 infix bitwise operators. No host filesystem access. Returns stdout, 8x composite, and 8x magenta diff; pass save:true or call besprited_save afterward to export to disk.",
  inputSchema: z.toJSONSchema(input),
};
const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
const text = (value: string) => ({ type: "text", text: value });
function zoomed(data: Uint8Array, w: number, h: number) {
  const p = scaleNearestNeighbor(data, w, h, DEFAULT_REVIEW_ZOOM);
  return image(encodeRgbaToPngBase64(p.rgba, p.width, p.height));
}

// Preserve the first full-resolution PNG for existing consumers.
export function smallReview(png: string) {
  const bytes = Buffer.from(png, "base64");
  if (bytes.length < 33 || bytes.readUInt32BE(16) > 128 || bytes.readUInt32BE(20) > 128) return [];
  const { width, height, data } = PNG.sync.read(bytes);
  return [
    text("8× nearest-neighbor composite. Edit in native pixels."),
    zoomed(data, width, height),
  ];
}

export async function luaResult(args: unknown, run: (request: LuaRequest) => Promise<LuaReply>) {
  return imageReview(await run(input.parse(args)));
}

export function imageReview(result: LuaReply | ImportReply) {
  const { before, after, exports = [], ...meta }: (LuaReply | ImportReply) & { exports?: string[] } = result;
  const { width, height } = meta;
  const a = Buffer.from(before, "base64"),
    b = Buffer.from(after, "base64");
  if (a.length !== width * height * 4 || b.length !== a.length)
    throw Error("Invalid document capture at revision " + meta.revision);
  const { diffRgba, changedPixels } = buildDiffMask1x(a, b, width, height);
  let left = width,
    top = height,
    right = -1,
    bottom = -1;
  for (let i = 0; i < width * height; i++)
    if (a.readUInt32LE(i * 4) !== b.readUInt32LE(i * 4)) {
      const x = i % width,
        y = Math.floor(i / width);
      left = Math.min(x, left);
      right = Math.max(x, right);
      top = Math.min(y, top);
      bottom = Math.max(y, bottom);
    }
  const bounds = changedPixels
    ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
    : null;
  const w = Math.min(width, 256),
    h = Math.min(height, 256);
  const x = bounds ? Math.min(width - w, Math.max(0, left - 8)) : 0;
  const y = bounds ? Math.min(height - h, Math.max(0, top - 8)) : 0;
  const render = (pixels: Uint8Array) =>
    zoomed(extractSubRectRgba(pixels, width, x, y, w, h), w, h);
  const structuredContent = {
    ...meta,
    changedPixels,
    bounds,
    sourceRect: { x, y, width: w, height: h },
    zoom: DEFAULT_REVIEW_ZOOM,
    exportCount: exports.length,
  };
  const content = [
    text(JSON.stringify(structuredContent)),
    text("Composite 8×"),
    render(b),
    text("Changed composite pixels 8× (magenta)"),
    render(diffRgba),
  ];
  if (w < width || h < height)
    content.push(text("Full composite 1×"), image(encodeRgbaToPngBase64(b, width, height)));
  exports.forEach((png, i) => content.push(text("Inline export " + (i + 1)), image(png)));
  return { isError: !!meta.saveError, structuredContent, content };
}
