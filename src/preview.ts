import { createHash } from "node:crypto";
import { z } from "zod";
import type { BespritedMcpBackend } from "./mcp";
import { auditInk, auditOptions } from "./ink-audit";
import { buildDiffMask1x, composeComparisonSheet, extractSubRectRgba, type SourceRect } from "./inspection";
import { parseEditorAction, type EditorAction } from "./operations";

const coord = z.int().min(0).max(65535);
const dimension = coord.min(1);
const rectSchema = z.object({ x: coord, y: coord, width: dimension, height: dimension });
const zoom = z.int().min(1).max(32);
export const reviewOptions = z.object({
  crops: z
    .array(rectSchema.extend({ name: z.string().trim().min(1).max(48), zoom: zoom.optional() }).strict())
    .max(8)
    .optional(),
  whole: z.boolean().optional(),
  audit: auditOptions.optional(),
});
type Paint = Extract<EditorAction, { action: "paint" }>;
type Receipt = { action: Paint; rect: SourceRect; before: string; after: string; identity: string };
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export class PatchReviews {
  private readonly receipts = new Map<string, Receipt>();
  constructor(private readonly backend: BespritedMcpBackend) {}
  private async identity() {
    const s = await this.backend.getStatus?.();
    return JSON.stringify([s?.mountId, s?.filePath, s?.document, s?.documentId, s?.generation, s?.url]);
  }
  private async inspect(
    frame: number,
    rect: SourceRect,
    revision: number | undefined,
    options: Record<string, unknown> = {},
  ) {
    const result = await this.backend.executeOperation({
      action: "inspect-document",
      query: { mode: "composite", frame, ...rect, ...options },
    });
    if (result.revision !== revision) throw Error("Stale revision during patch review.");
    const raw = Buffer.from(result.rawBase64 ?? "", "base64");
    if (raw.length !== rect.width * rect.height * 4) throw Error("Incomplete composite capture.");
    return raw;
  }
  async preview(args: Record<string, unknown>) {
    const opts = reviewOptions.parse(args);
    if ([args.edits, args.pixels, args.batches, args.variants].filter((v) => v !== undefined).length !== 1)
      throw Error("Choose one patch input.");
    if (Array.isArray(args.batches) && (args.layer !== undefined || args.layerPath !== undefined))
      throw Error("Put the target on each batch.");
    const parsed = parseEditorAction({ ...args, batches: args.batches ?? args.edits, action: "paint" });
    if (parsed.action !== "paint") throw Error("Invalid paint.");
    const { data, revision } = await this.backend.executeOperation({ action: "list-layers" });
    const identity = await this.identity();
    if (!data || revision === undefined) throw Error("A revisioned document is required.");
    if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== revision)
      throw Error("Stale revision for preview.");
    const frame = coord.parse(parsed.frame ?? data.activeFrame ?? 0);
    const canvas = rectSchema.parse({ x: 0, y: 0, width: data.width, height: data.height });
    const layers = data.layers as Array<{
      index: number;
      path: string;
      name: string;
      effectiveVisible?: boolean;
      effectiveEditable?: boolean;
      kind?: string;
    }>;
    let left = Infinity,
      top = Infinity,
      right = -1,
      bottom = -1,
      count = 0;
    const batches = (parsed.batches ?? [parsed]).map((b) => {
      if (b.layer !== undefined && b.layerPath !== undefined) throw Error("Choose layer or layerPath.");
      let matches = b.layerPath
        ? layers.filter((l) => l.path === b.layerPath)
        : layers.filter((l) => l.index === (b.layer ?? data.activeLayerIndex));
      if (!matches.length && b.layerPath) matches = layers.filter((l) => l.name === b.layerPath);
      const target = matches[0];
      if (
        matches.length !== 1 ||
        target.kind === "group" ||
        target.effectiveVisible === false ||
        target.effectiveEditable === false
      )
        throw Error("Choose a unique visible editable image layer.");
      const pixels = b.pixels!;
      for (const p of pixels) {
        left = Math.min(left, p.x);
        top = Math.min(top, p.y);
        right = Math.max(right, p.x);
        bottom = Math.max(bottom, p.y);
      }
      count += pixels.length;
      return { layer: target.index, pixels };
    });
    if (count > 65536) throw Error("Patch review supports up to 65536 pixels.");
    const padding = coord.parse(args.padding ?? 12);
    const x = Math.max(0, left - padding),
      y = Math.max(0, top - padding);
    const dirty = ["x", "y", "width", "height"].some((k) => args[k] !== undefined)
      ? rectSchema.parse(args)
      : {
          x,
          y,
          width: Math.min(canvas.width, right + 1 + padding) - x,
          height: Math.min(canvas.height, bottom + 1 + padding) - y,
        };
    const contains = (r: SourceRect, u: number, v: number) =>
      u >= r.x && v >= r.y && u < r.x + r.width && v < r.y + r.height;
    if (!contains(dirty, left, top) || !contains(dirty, right, bottom))
      throw Error("Preview crop must cover all paint pixels.");
    const whole = opts.whole ?? true;
    const rect = whole || opts.crops?.length ? canvas : dirty;
    if (
      rect.width * rect.height > 4194304 ||
      !contains(canvas, rect.x + rect.width - 1, rect.y + rect.height - 1)
    )
      throw Error("Preview exceeds the canvas or 4 MP. Try whole=false and a smaller crop.");
    const status = await this.backend.getStatus?.();
    const action: Paint = {
      action: "paint",
      frame,
      batches,
      expectedRevision: revision,
      ...(typeof status?.mountId === "string" ? { expectedMount: status.mountId } : {}),
    };
    const before = await this.inspect(frame, rect, revision);
    const after = await this.inspect(frame, rect, revision, { patchBatches: batches });
    const receipt = { action, rect, before: digest(before), after: digest(after), identity };
    const previewId = digest(JSON.stringify(receipt));
    const images: Array<{ type: "image"; data: string; mimeType: "image/png" }> = [];
    const sheets: Array<Record<string, unknown>> = [];
    const crop = (raw: Uint8Array, r: SourceRect) =>
      extractSubRectRgba(raw, rect.width, r.x - rect.x, r.y - rect.y, r.width, r.height);
    const add = (name: string, r: SourceRect, scale: number, panels: Array<[string, Uint8Array]>) => {
      const sheet = composeComparisonSheet(
        panels.map(([label, rgba1x]) => ({ label, rgba1x, width: r.width, height: r.height })),
        { requestedZoom: scale, maxDimension: 4096 },
      );
      if (sheet.actualZoom !== scale)
        throw Error("Crop too large for exact zoom. Choose a smaller crop or zoom.");
      images.push({ type: "image", data: sheet.pngBase64, mimeType: "image/png" });
      sheets.push({ name, rect: r, zoom: scale, width: sheet.width, height: sheet.height });
    };
    let pixels = 0;
    const show = (name: string, r: SourceRect, scale: number, auditPanels?: [Uint8Array, Uint8Array]) => {
      if (!contains(canvas, r.x + r.width - 1, r.y + r.height - 1)) throw Error("Crop outside canvas.");
      // Tile large crops without silently reducing the requested zoom.
      const tile =
        r.width * scale <= 1350 && r.height * scale <= 960
          ? Math.max(r.width, r.height)
          : Math.floor(1140 / scale);
      for (let v = r.y; v < r.y + r.height; v += tile)
        for (let u = r.x; u < r.x + r.width; u += tile) {
          const t = {
            x: u,
            y: v,
            width: Math.min(tile, r.x + r.width - u),
            height: Math.min(tile, r.y + r.height - v),
          };
          pixels += t.width * t.height * scale * scale * (auditPanels ? 2 : 3);
          if (images.length >= 16 || pixels > 24000000)
            throw Error("Too many preview tiles. Reduce zoom or crop size.");
          if (auditPanels) {
            const slice = (raw: Uint8Array) =>
              extractSubRectRgba(raw, r.width, t.x - r.x, t.y - r.y, t.width, t.height);
            add(name, t, scale, [
              ["INK", slice(auditPanels[0])],
              ["OVERLAY", slice(auditPanels[1])],
            ]);
            continue;
          }
          const a = crop(before, t),
            b = crop(after, t);
          const diff = buildDiffMask1x(a, b, t.width, t.height);
          add(name, t, scale, [
            ["BEFORE", a],
            ["AFTER", b],
            ["DIFF", diff.diffRgba],
          ]);
        }
    };
    const scale = zoom.parse(args.zoom ?? 8);
    show("dirty", dirty, scale);
    if (whole) show("whole", canvas, 1);
    for (const { name, zoom: scale = 1, ...r } of opts.crops ?? []) show(name, r, scale);
    let audit;
    if (opts.audit) {
      const selected = opts.audit.layers ?? Array.from(new Set(batches.map((b) => b.layer)));
      const ink = await this.inspect(frame, dirty, revision, { onlyLayers: selected, patchBatches: batches });
      const { report, overlay } = auditInk(new Uint8Array(ink), dirty, opts.audit);
      audit = { layers: selected, inks: report };
      show("audit", dirty, scale, [ink, overlay]);
    }
    if (identity !== (await this.identity())) throw Error("Document changed during preview.");
    this.receipts.set(previewId, receipt);
    while (this.receipts.size > 8) this.receipts.delete(this.receipts.keys().next().value!);
    const structuredContent = {
      previewId,
      baseRevision: revision,
      revision,
      frame,
      sourceRect: dirty,
      indexed: data.indexed,
      transparentIndex: data.transparentIndex,
      beforeSha256: receipt.before,
      afterSha256: receipt.after,
      verifiedRect: rect,
      sheets,
      audit,
      changedCompositePixels: buildDiffMask1x(before, after, rect.width, rect.height).changedPixels,
    };
    return {
      isError: false,
      structuredContent,
      content: [...images, { type: "text", text: JSON.stringify(structuredContent) }],
    };
  }

  async apply(args: Record<string, unknown>) {
    if (
      typeof args.previewId !== "string" ||
      Object.keys(args).some((k) => !["previewId", "expectedRevision"].includes(k))
    )
      throw Error("Use only previewId and optional expectedRevision for reviewed paint.");
    const receipt = this.receipts.get(args.previewId);
    if (!receipt) throw Error("Unknown or expired preview. Preview again in this MCP session.");
    const { action, rect, before, after, identity } = receipt;
    if (args.expectedRevision !== undefined && args.expectedRevision !== action.expectedRevision)
      throw Error("Stale preview revision.");
    if (identity !== (await this.identity())) throw Error("Stale preview for another document.");
    const live = await this.inspect(action.frame!, rect, action.expectedRevision);
    if (digest(live) !== before) throw Error("Document changed since preview.");
    const predicted = await this.inspect(action.frame!, rect, action.expectedRevision, {
      patchBatches: action.batches,
    });
    if (digest(predicted) !== after) throw Error("Preview no longer matches. Preview again.");
    if (!this.receipts.delete(args.previewId)) throw Error("Preview already consumed.");
    const result = await this.backend.executeOperation(action);
    let captureSha256: string | undefined, verificationError: string | undefined;
    try {
      captureSha256 = digest(await this.inspect(action.frame!, rect, result.revision));
      if (captureSha256 !== after) verificationError = "Composite differs from preview.";
    } catch (e) {
      verificationError = String(e);
    }
    return {
      action,
      result,
      verification: {
        previewId: args.previewId,
        baseRevision: action.expectedRevision,
        verified: !verificationError,
        expectedSha256: after,
        captureSha256,
        verificationError,
      },
    };
  }
}
