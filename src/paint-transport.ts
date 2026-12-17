import { gzipSync } from "node:zlib";
import type { EditorAction } from "./operations";

// Called after parseEditorAction has resolved batch defaults and validated
// coordinates, channels and paths. Keep the document engine's V4 format.
export function hostPayload(action: EditorAction, paintV4: boolean, gzip = false) {
  if (action.action !== "paint") return action;
  // Avoid Playwright's per-object serialization even with older bundles.
  if (!paintV4) return JSON.stringify(action);
  const batches = action.batches ?? [action];
  const lines = [`V4 ${action.frame ?? -1} ${batches.length}`];
  let total = 0;
  for (const batch of batches) {
    const pixels = batch.pixels;
    if (!pixels?.length) throw new Error("Empty paint batch");
    total += pixels.length;
    if (total > 32768) throw new Error("Total pixels in transaction exceeds 32768");
    lines.push(`${batch.layer ?? -1} ${pixels.length}`, batch.layerPath ?? "");
    for (const pixel of pixels) {
      if (pixel.paletteIndex !== undefined) {
        lines.push(`${pixel.x} ${pixel.y} ${pixel.paletteIndex} 1`);
      } else {
        const [r, g, b, a] = pixel.rgba;
        const color = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
        lines.push(`${pixel.x} ${pixel.y} ${color} 0`);
      }
    }
  }
  const body = lines.join("\n");
  // Keep large strings out of the browser's synchronous DevTools parser.
  if (gzip && body.length >= 16384) {
    const compressed = gzipSync(body, { level: 1 }).toString("base64");
    if (compressed.length < body.length) return { gzipV4: compressed };
  }
  return { action: "paint" as const, paintV4: body };
}

// Playwright serializes this function into the page. Keep it self-contained.
export async function runHostOperation(payload: ReturnType<typeof hostPayload>) {
  const host = window as unknown as {
    __runBespritedOperation: (action: EditorAction | { action: "paint"; paintV4: string }) => Promise<{
      png: string;
      rawBase64?: string;
      data?: Record<string, unknown>;
      revision?: number;
    }>;
  };
  if (typeof payload === "string") return host.__runBespritedOperation(JSON.parse(payload));
  if ("gzipV4" in payload && payload.gzipV4 !== undefined) {
    const base64 = Uint8Array as typeof Uint8Array & { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> };
    const bytes = base64.fromBase64?.(payload.gzipV4) ??
      Uint8Array.from(atob(payload.gzipV4), c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return host.__runBespritedOperation({ action: "paint", paintV4: await new Response(stream).text() });
  }
  return host.__runBespritedOperation(payload);
}
