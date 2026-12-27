import { z } from "zod";

export function hasControlChars(value: string, includeDel = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (includeDel && code === 0x7f)) return true;
  }
  return false;
}

export const BESPRITED_RELEASE_VERSION = "v1.26.12-spellsource.7";
export const BESPRITED_RELEASE_SHA256 =
  "a5cb8030a1237f3e26fee68feccc4b8d9b5583b442d203d0f995d0745c3b1deb";
export const BESPRITED_RUNTIME_REVISION = "be7eeb444669078c66bab6eebf11d0d684975cd3";
export const BESPRITED_RUNTIME_LINUX_AMD64_SHA256 =
  "4cabf4d068856d55a2a02b9952f2b651e39263e2556b87d516caf7998dfbde59";
export const BESPRITED_BUNDLE_FILES = [
  "besprited.html",
  "besprited.js",
  "besprited.wasm",
  "besprited.data",
  "LICENSE.txt",
  "README.md",
] as const;

const component = z.number().int().min(0).max(255);
const index = z.number().int().min(0).max(65535);
const undoSteps = z.number().int().min(1).max(32);

export const rgbaTupleSchema = z.tuple([component, component, component, component]);
export type RgbaTuple = z.infer<typeof rgbaTupleSchema>;

export const paintPixelSchema = z.union([
  z.object({ x: index, y: index, rgba: rgbaTupleSchema, paletteIndex: z.never().optional() }),
  z.object({ x: index, y: index, paletteIndex: component, rgba: z.never().optional() }),
]);
export type PaintPixel = z.infer<typeof paintPixelSchema>;

const layerPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((s) => !/[\r\n]/.test(s), "layerPath must not contain line breaks");

export const paintBatchSchema = z.object({
  layer: index.optional(),
  layerPath: layerPathSchema.optional(),
  pixels: z.array(paintPixelSchema).min(1).max(16384),
});
export type PaintBatch = z.infer<typeof paintBatchSchema>;

export const readRevisionSchema = z.object({
  expectedRevision: z.number().int().nonnegative().safe().optional(),
  minimumRevision: z.number().int().nonnegative().safe().optional(),
});

export const regionCopySchema = z.strictObject({
  sourceDocument: z.string().min(1),
  sourceGeneration: z.string().min(1).optional(),
  sourceRevision: z.int().nonnegative(),
  sourceFrame: index,
  x: index,
  y: index,
  width: z.int().min(1).max(32768),
  height: z.int().min(1).max(32768),
  expectedRevision: z.int().nonnegative(),
  frame: index,
  layer: index,
  destX: index,
  destY: index,
});
export type RegionCopyRequest = z.infer<typeof regionCopySchema>;

export const editorActions = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("structure"),
    kind: z.enum([
      "add-layer",
      "add-group",
      "rename-layer",
      "delete-layer",
      "move-layer",
      "insert-frame",
      "delete-frame",
      "move-frame",
    ]),
    index: index.optional(),
    name: z
      .string()
      .min(1)
      .max(255)
      .refine((v) => !hasControlChars(v), "Control characters are not allowed")
      .optional(),
    parent: z.number().int().min(-1).max(65535).optional(),
    after: z.number().int().min(-1).max(65535).optional(),
    expectedRevision: z.number().int().min(0).optional(),
  }),
  readRevisionSchema.extend({ action: z.literal("capture") }),
  readRevisionSchema.extend({ action: z.literal("list-layers") }),
  readRevisionSchema.extend({
    action: z.literal("inspect-document"),
    query: z.record(z.string(), z.unknown()),
  }),
  z.object({
    action: z.literal("paint"),
    expectedMount: z.string().optional(),
    frame: index.optional(),
    layer: index.optional(),
    layerPath: layerPathSchema.optional(),
    expectedRevision: z.number().int().min(0).optional(),
    pixels: z.array(paintPixelSchema).min(1).max(16384).optional(),
    batches: z.array(paintBatchSchema).min(1).max(64).optional(),
  }),
  z.object({
    action: z.literal("set-layer-visibility"),
    layer: index.optional(),
    layerPath: layerPathSchema.optional(),
    visible: z.boolean().optional(),
    editable: z.boolean().optional(),
    collapsed: z.boolean().optional(),
    select: z.boolean().optional(),
    save: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("undo"),
    steps: undoSteps.default(1),
  }),
  z.object({
    action: z.literal("redo"),
    steps: undoSteps.default(1),
  }),
  readRevisionSchema.extend({ action: z.literal("save") }),
]);

export type EditorAction = z.infer<typeof editorActions>;
export type EditorCommand = EditorAction & { id: string };
export type EditorOperationReply =
  | { error: string }
  | { png: string; rawBase64?: string; revision?: number; data?: Record<string, unknown> };
export type BespritedSaveKind = "save" | "save-copy";

const shorthandCoordinatePairSchema = z.tuple([index, index]);

export function paintDefault(
  value: { rgba?: unknown; paletteIndex?: unknown },
  fallback?: RgbaTuple | number
): RgbaTuple | number | undefined {
  if (value.paletteIndex !== undefined) {
    if (value.rgba !== undefined) throw new Error("Specify either paletteIndex or rgba.");
    return component.parse(value.paletteIndex);
  }
  return value.rgba === undefined ? fallback : rgbaTupleSchema.parse(value.rgba);
}

export function normalizePaintPixels(
  input: unknown,
  color: RgbaTuple | number = [53, 47, 68, 255]
): PaintPixel[] {
  const shared = typeof color === "number"
    ? { paletteIndex: component.parse(color) }
    : { rgba: rgbaTupleSchema.parse(color) };
  if (!Array.isArray(input) || input.length < 1 || input.length > 16384) {
    throw new Error("Paint requires between 1 and 16384 pixels.");
  }
  return input.map((entry) => {
    if (Array.isArray(entry)) {
      const [x, y] = shorthandCoordinatePairSchema.parse(entry);
      return { x, y, ...shared };
    }
    if (entry && typeof entry === "object" && !("rgba" in entry) && !("paletteIndex" in entry)) {
      const rec = entry as { x: unknown; y: unknown };
      return paintPixelSchema.parse({ x: rec.x, y: rec.y, ...shared });
    }
    return paintPixelSchema.parse(entry);
  });
}

export function parseEditorAction(raw: unknown): EditorAction {
  if (raw && typeof raw === "object" && (raw as { action?: unknown }).action === "paint") {
    const obj = raw as {
      action: "paint";
      expectedMount?: unknown;
      frame?: unknown;
      layer?: unknown;
      layerPath?: unknown;
      expectedRevision?: unknown;
      pixels?: unknown;
      rgba?: unknown;
      paletteIndex?: unknown;
      batches?: unknown;
    };
    const sharedFallback = paintDefault(obj);
    if (Array.isArray(obj.batches) && obj.batches.length > 0) {
      const batches = obj.batches.map((b) => {
        const bo = (b ?? {}) as {
          layer?: unknown;
          layerPath?: unknown;
          pixels?: unknown;
          rgba?: unknown;
          paletteIndex?: unknown;
        };
        const batchColor = paintDefault(bo, sharedFallback);
        return paintBatchSchema.parse({
          ...(bo.layer !== undefined ? { layer: bo.layer } : {}),
          ...(bo.layerPath !== undefined ? { layerPath: bo.layerPath } : {}),
          pixels: normalizePaintPixels(bo.pixels, batchColor),
        });
      });
      return editorActions.parse({
        action: "paint",
        ...(obj.frame !== undefined ? { frame: obj.frame } : {}),
        ...(obj.expectedMount !== undefined ? { expectedMount: obj.expectedMount } : {}),
        ...(obj.expectedRevision !== undefined ? { expectedRevision: obj.expectedRevision } : {}),
        batches,
      });
    }
    const pixels = normalizePaintPixels(obj.pixels, sharedFallback);
    return editorActions.parse({
      action: "paint",
      ...(obj.frame !== undefined ? { frame: obj.frame } : {}),
      ...(obj.layer !== undefined ? { layer: obj.layer } : {}),
      ...(obj.layerPath !== undefined ? { layerPath: obj.layerPath } : {}),
      ...(obj.expectedMount !== undefined ? { expectedMount: obj.expectedMount } : {}),
      ...(obj.expectedRevision !== undefined ? { expectedRevision: obj.expectedRevision } : {}),
      pixels,
    });
  }
  return editorActions.parse(raw);
}
