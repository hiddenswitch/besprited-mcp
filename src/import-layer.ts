import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { PNG } from "pngjs";
import { hasControlChars } from "./operations";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import type { LuaReply } from "./lua";

const dimension = z.number().int().min(1).max(65535);
const index = z.number().int().nonnegative();
const coordinate = z.number().int().min(-32768).max(32767);
const maxBytes = 24 * 1024 * 1024;
export const importInput = z.strictObject({
  filePath: z
    .string()
    .min(1)
    .describe("Local PNG or tightly packed .rgba file on the MCP host.")
    .optional(),
  pngBase64: z.string().min(1).describe("Base64 PNG or data:image/png;base64 URL.").optional(),
  rgbaBase64: z
    .string()
    .min(1)
    .describe("Base64 of straight RGBA8 rows. Requires width and height.")
    .optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  layer: index.optional(),
  layerPath: z.string().min(1).optional(),
  createLayer: z
    .boolean()
    .describe("Default true without a target, false with layer or layerPath.")
    .optional(),
  layerName: z.string().min(1).max(255).describe("Name of the new root layer.").optional(),
  frame: index.optional(),
  x: coordinate.optional(),
  y: coordinate.optional(),
  mode: z
    .enum(["replace", "overlay"])
    .describe("Replace the entire frame cel (default), or source-over blend at x,y.")
    .optional(),
  visible: z.boolean().optional(),
  opacity: z.number().int().min(0).max(255).optional(),
  expectedRevision: index.optional(),
  save: z
    .boolean()
    .describe("Also export the committed revision to the open file. Defaults to false.")
    .optional(),
});
export type ImportRequest = z.infer<typeof importInput>;
export type ImportReply = Omit<LuaReply, "stdout" | "exports"> & {
  layer: number;
  layerName: string;
  importWidth: number;
  importHeight: number;
  mode: "replace" | "overlay";
  x: number;
  y: number;
  created: boolean;
};
export const importTool = {
  name: "besprited_import_layer",
  description:
    "Import one filePath, pngBase64, or rgbaBase64 image into the open shared sprite as one atomic, undoable revision. Use for reference guides (prefer visible:false on a dedicated reference layer — never import downscaled/quantized AI images straight into production pixel art without hand-cleaning 1x1 outlines and indexed fills), external masks, or pre-verified pixel planes. Native pixel coordinates, 0-based frame/layer, exact palette colors on indexed sprites. Returns 8x composite and diff; set save:true or call besprited_save to export to disk.",
  inputSchema: z.toJSONSchema(importInput),
};

function decode(text: string) {
  if (text.length > (maxBytes * 4) / 3) throw Error("Input exceeds 24 MiB");
  const data = Buffer.from(text, "base64");
  if (!data.length || data.toString("base64").replace(/=+$/, "") !== text.replace(/={1,2}$/, ""))
    throw Error("Invalid base64 image");
  return data;
}
async function readLocal(file: string) {
  const ext = path.extname(file).toLowerCase();
  if (ext !== ".png" && ext !== ".rgba") throw Error("Expected a .png or .rgba file");
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxBytes)
      throw Error("Expected a regular image file up to 24 MiB");
    const data = Buffer.alloc(stat.size);
    let used = 0;
    while (used < data.length) {
      const { bytesRead } = await handle.read(data, used, data.length - used, used);
      if (!bytesRead) throw Error("Image changed while reading");
      used += bytesRead;
    }
    return data;
  } finally {
    await handle.close();
  }
}
function checkSize(w: number, h: number) {
  if (!w || !h || w > 65535 || h > 65535 || w * h > 4194304)
    throw Error("Image exceeds 4,194,304 pixels or has invalid dimensions");
}

export async function prepareImport(request: ImportRequest) {
  const {
    filePath,
    pngBase64,
    rgbaBase64,
    layer,
    layerPath,
    mode = "replace",
    frame = 0,
    x = 0,
    y = 0,
    visible,
    opacity,
  } = importInput.parse(request);
  if ([filePath, pngBase64, rgbaBase64].filter((v) => v !== undefined).length !== 1)
    throw Error("Specify exactly one of filePath, pngBase64 or rgbaBase64");
  const targets = Number(layer !== undefined) + Number(layerPath !== undefined);
  const createLayer = request.createLayer ?? targets === 0;
  if (createLayer ? targets !== 0 : targets !== 1 || request.layerName !== undefined)
    throw Error("Use layerName for a new layer, or layer or layerPath for an existing one");
  const layerName = createLayer
    ? (request.layerName ?? (filePath ? path.parse(filePath).name : "Imported"))
    : undefined;
  if (
    layerName !== undefined &&
    (!layerName.trim() || Buffer.byteLength(layerName) > 255 || hasControlChars(layerName, true))
  )
    throw Error("Invalid import layer name");
  const raw = rgbaBase64 !== undefined || filePath?.toLowerCase().endsWith(".rgba");
  const bytes = filePath
    ? await readLocal(filePath)
    : decode(rgbaBase64 ?? pngBase64!.replace(/^data:image\/png;base64,/i, ""));
  let width: number, height: number, rgba: Buffer;
  if (raw) {
    if (!request.width || !request.height) throw Error("Raw RGBA requires width and height");
    width = request.width;
    height = request.height;
    checkSize(width, height);
    if (bytes.length !== width * height * 4)
      throw Error("RGBA byte count must equal width * height * 4");
    rgba = bytes;
  } else {
    if (
      bytes.length < 33 ||
      bytes.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452"
    )
      throw Error("Expected PNG image");
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
    checkSize(width, height);
    if (
      (request.width !== undefined && request.width !== width) ||
      (request.height !== undefined && request.height !== height)
    )
      throw Error("PNG dimensions do not match");
    const result = PNG.sync.read(bytes, { checkCRC: true });
    if (
      result.width !== width ||
      result.height !== height ||
      result.data.length !== width * height * 4
    )
      throw Error("Invalid PNG dimensions");
    rgba = result.data;
  }
  return {
    width,
    height,
    frame,
    x,
    y,
    visible,
    opacity,
    mode,
    layer,
    layerPath,
    createLayer,
    layerName,
    zrgba: deflateSync(rgba, { level: 3 }).toString("base64"),
  };
}
