import type { EditorAction } from "./operations";

// Called after parseEditorAction has resolved batch defaults and validated
// coordinates, channels and paths. Keep the document engine's V4 format.
export function hostPayload(action: EditorAction, paintV4: boolean) {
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
  return { action: "paint" as const, paintV4: lines.join("\n") };
}
