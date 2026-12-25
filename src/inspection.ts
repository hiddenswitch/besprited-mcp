import zlib from "node:zlib";
import type { RgbaTuple } from "./operations";

export interface SourceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ZoomResolution {
  requestedZoom: number;
  actualZoom: number;
  zoomReduced: boolean;
  zoomReducedReason?: string;
  outputWidth: number;
  outputHeight: number;
}

// Precomputed IEEE 802.3 CRC32 table for zero-dependency PNG encoding.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeAndData: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeAndData.length; i++) {
    c = CRC_TABLE[(c ^ typeAndData[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

export function encodeRgbaToPngBuffer(rgba: Uint8Array, width: number, height: number): Buffer {
  if (width < 1 || height < 1) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  if (rgba.byteLength < width * height * 4) {
    throw new Error(`RGBA buffer too small (${rgba.byteLength} < ${width * height * 4})`);
  }

  const stride = width * 4;
  const rawScanlines = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const dstRow = y * (1 + stride);
    rawScanlines[dstRow] = 0; // Filter type 0 (None)
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(rawScanlines, dstRow + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // 8-bit depth
  ihdr.writeUInt8(6, 9); // RGBA
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const compressed = zlib.deflateSync(rawScanlines, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function encodeRgbaToPngBase64(rgba: Uint8Array, width: number, height: number): string {
  return encodeRgbaToPngBuffer(rgba, width, height).toString("base64");
}

export const DEFAULT_REVIEW_ZOOM = 8;
export const DEFAULT_MAX_OUTPUT_DIMENSION = 2048;
export const MAX_OUTPUT_PIXELS = 4_194_304;

export function resolveBoundedIntegerZoom(
  srcWidth: number,
  srcHeight: number,
  requestedZoom = DEFAULT_REVIEW_ZOOM,
  maxDimension = DEFAULT_MAX_OUTPUT_DIMENSION
): ZoomResolution {
  const req = Math.max(1, Math.min(32, Math.trunc(requestedZoom)));
  const safeMaxDim = Math.max(64, Math.min(4096, Math.trunc(maxDimension)));
  const maxByAxis = Math.floor(Math.min(safeMaxDim / Math.max(1, srcWidth), safeMaxDim / Math.max(1, srcHeight)));
  const maxByArea = Math.floor(Math.sqrt(MAX_OUTPUT_PIXELS / Math.max(1, srcWidth * srcHeight)));
  const fit = Math.max(1, Math.min(maxByAxis, maxByArea));
  const actualZoom = Math.min(req, fit);
  return {
    requestedZoom: req,
    actualZoom,
    zoomReduced: actualZoom < req,
    ...(actualZoom < req
      ? {
          zoomReducedReason: `Clamped integer zoom from ${req}x to ${actualZoom}x to stay within ${safeMaxDim}px / ${MAX_OUTPUT_PIXELS}px bounds`,
        }
      : {}),
    outputWidth: srcWidth * actualZoom,
    outputHeight: srcHeight * actualZoom,
  };
}

export function computeTiledRectsForZoom(
  rect: SourceRect,
  zoom: number,
  maxDimension = DEFAULT_MAX_OUTPUT_DIMENSION,
  maxTiles = 16
): { tiles: SourceRect[]; actualZoom: number; zoomReduced: boolean } {
  const z = Math.max(1, Math.min(32, Math.trunc(zoom)));
  const safeMaxDim = Math.max(64, Math.min(4096, Math.trunc(maxDimension)));
  let actualZoom = z;
  let tileSrcW = Math.max(1, Math.floor(safeMaxDim / actualZoom));
  let tileSrcH = Math.max(1, Math.floor(safeMaxDim / actualZoom));
  while (
    actualZoom > 1 &&
    Math.ceil(rect.width / tileSrcW) * Math.ceil(rect.height / tileSrcH) > maxTiles
  ) {
    actualZoom--;
    tileSrcW = Math.max(1, Math.floor(safeMaxDim / actualZoom));
    tileSrcH = Math.max(1, Math.floor(safeMaxDim / actualZoom));
  }
  const tiles: SourceRect[] = [];
  for (let ty = rect.y; ty < rect.y + rect.height; ty += tileSrcH) {
    for (let tx = rect.x; tx < rect.x + rect.width; tx += tileSrcW) {
      tiles.push({
        x: tx,
        y: ty,
        width: Math.min(tileSrcW, rect.x + rect.width - tx),
        height: Math.min(tileSrcH, rect.y + rect.height - ty),
      });
    }
  }
  return { tiles, actualZoom, zoomReduced: actualZoom < z };
}

export function extractSubRectRgba(
  fullRgba: Uint8Array,
  fullWidth: number,
  subX: number,
  subY: number,
  subW: number,
  subH: number
): Uint8Array {
  const out = new Uint8Array(subW * subH * 4);
  for (let y = 0; y < subH; y++) {
    const srcStart = ((subY + y) * fullWidth + subX) * 4;
    out.set(fullRgba.subarray(srcStart, srcStart + subW * 4), y * subW * 4);
  }
  return out;
}

export function scaleNearestNeighbor(
  srcRgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  zoom: number
): { rgba: Uint8Array; width: number; height: number } {
  const z = Math.max(1, Math.trunc(zoom));
  if (z === 1) {
    return { rgba: new Uint8Array(srcRgba), width: srcWidth, height: srcHeight };
  }
  const dstWidth = srcWidth * z;
  const dstHeight = srcHeight * z;
  const dst = new Uint8Array(dstWidth * dstHeight * 4);
  const dstRowBytes = dstWidth * 4;

  for (let sy = 0; sy < srcHeight; sy++) {
    const firstDstRowOffset = sy * z * dstRowBytes;
    let dstOff = firstDstRowOffset;
    const srcRowOff = sy * srcWidth * 4;
    for (let sx = 0; sx < srcWidth; sx++) {
      const s = srcRowOff + sx * 4;
      const r = srcRgba[s]!;
      const g = srcRgba[s + 1]!;
      const b = srcRgba[s + 2]!;
      const a = srcRgba[s + 3]!;
      for (let rx = 0; rx < z; rx++) {
        dst[dstOff] = r;
        dst[dstOff + 1] = g;
        dst[dstOff + 2] = b;
        dst[dstOff + 3] = a;
        dstOff += 4;
      }
    }
    const templateRow = dst.subarray(firstDstRowOffset, firstDstRowOffset + dstRowBytes);
    for (let ry = 1; ry < z; ry++) {
      dst.set(templateRow, firstDstRowOffset + ry * dstRowBytes);
    }
  }
  return { rgba: dst, width: dstWidth, height: dstHeight };
}

// Compact 5x7 uppercase/digit/symbol bitmap font for crisp comparison sheet headers.
const FONT_5X7: Record<string, readonly number[]> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "-": [0, 0, 0, 31, 0, 0, 0],
  "_": [0, 0, 0, 0, 0, 0, 31],
  ":": [0, 4, 4, 0, 4, 4, 0],
  ",": [0, 0, 0, 0, 0, 4, 8],
  ".": [0, 0, 0, 0, 0, 0, 4],
  "/": [1, 2, 2, 4, 8, 8, 16],
  "(": [2, 4, 8, 8, 8, 4, 2],
  ")": [8, 4, 2, 2, 2, 4, 8],
  "@": [14, 17, 23, 21, 23, 16, 14],
  "#": [10, 31, 10, 10, 31, 10, 0],
  "+": [0, 4, 4, 31, 4, 4, 0],
  "=": [0, 0, 31, 0, 31, 0, 0],
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 6, 8, 16, 31],
  "3": [31, 2, 4, 6, 1, 17, 14],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 2, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
};

function drawBitmapText(
  dst: Uint8Array,
  dstW: number,
  dstH: number,
  x0: number,
  y0: number,
  text: string,
  color: RgbaTuple = [235, 238, 245, 255],
  scale = 2
): void {
  const upper = text.toUpperCase();
  let cx = x0;
  for (let i = 0; i < upper.length; i++) {
    const glyph = FONT_5X7[upper[i]!] ?? FONT_5X7[" "]!;
    for (let gy = 0; gy < 7; gy++) {
      const rowBits = glyph[gy]!;
      for (let gx = 0; gx < 5; gx++) {
        if ((rowBits & (1 << (4 - gx))) === 0) continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = y0 + gy * scale + sy;
          if (py < 0 || py >= dstH) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + gx * scale + sx;
            if (px < 0 || px >= dstW) continue;
            const off = (py * dstW + px) * 4;
            dst[off] = color[0];
            dst[off + 1] = color[1];
            dst[off + 2] = color[2];
            dst[off + 3] = color[3];
          }
        }
      }
    }
    cx += 6 * scale;
    if (cx >= dstW - 4) break;
  }
}

export interface SheetPanelInput {
  label: string;
  rgba1x: Uint8Array;
  width: number;
  height: number;
}

export function composeComparisonSheet(
  panels: SheetPanelInput[],
  options?: {
    requestedZoom?: number;
    layout?: "horizontal" | "vertical" | "grid";
    maxDimension?: number;
  }
): {
  pngBase64: string;
  width: number;
  height: number;
  requestedZoom: number;
  actualZoom: number;
  zoomReduced: boolean;
} {
  if (panels.length === 0) {
    throw new Error("composeComparisonSheet requires at least 1 panel");
  }
  const requestedZoom = Math.max(1, Math.min(32, Math.trunc(options?.requestedZoom ?? DEFAULT_REVIEW_ZOOM)));
  const maxDim = Math.max(128, Math.min(4096, Math.trunc(options?.maxDimension ?? 2400)));
  const layout = options?.layout ?? (panels.length <= 3 ? "horizontal" : "grid");
  const cols =
    layout === "horizontal"
      ? panels.length
      : layout === "vertical"
        ? 1
        : Math.ceil(Math.sqrt(panels.length));
  const rows = Math.ceil(panels.length / cols);

  const maxPanelSrcW = Math.max(...panels.map((p) => p.width));
  const maxPanelSrcH = Math.max(...panels.map((p) => p.height));
  const pad = 6;
  const headerH = 22;

  let actualZoom = requestedZoom;
  while (actualZoom > 1) {
    const sheetW = cols * (maxPanelSrcW * actualZoom) + (cols + 1) * pad;
    const sheetH = rows * (maxPanelSrcH * actualZoom + headerH) + (rows + 1) * pad;
    if (sheetW <= maxDim && sheetH <= maxDim && sheetW * sheetH <= MAX_OUTPUT_PIXELS) {
      break;
    }
    actualZoom--;
  }

  const cellW = Math.max(maxPanelSrcW * actualZoom, 120);
  const cellH = maxPanelSrcH * actualZoom + headerH;
  const sheetW = cols * cellW + (cols + 1) * pad;
  const sheetH = rows * cellH + (rows + 1) * pad;
  const sheet = new Uint8Array(sheetW * sheetH * 4);

  // Fill dark slate sheet background (#1b1d24)
  for (let i = 0; i < sheet.length; i += 4) {
    sheet[i] = 27;
    sheet[i + 1] = 29;
    sheet[i + 2] = 36;
    sheet[i + 3] = 255;
  }

  for (let idx = 0; idx < panels.length; idx++) {
    const panel = panels[idx]!;
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const ox = pad + col * (cellW + pad);
    const oy = pad + row * (cellH + pad);

    drawBitmapText(sheet, sheetW, sheetH, ox + 2, oy + 4, panel.label, [235, 238, 245, 255], 2);

    const scaled = scaleNearestNeighbor(panel.rgba1x, panel.width, panel.height, actualZoom);
    const imgY = oy + headerH;
    // Draw subtle checker behind transparent pixels inside panel area
    for (let y = 0; y < scaled.height; y++) {
      for (let x = 0; x < scaled.width; x++) {
        const sOff = (y * scaled.width + x) * 4;
        const dOff = ((imgY + y) * sheetW + (ox + x)) * 4;
        const sa = scaled.rgba[sOff + 3]!;
        if (sa === 255) {
          sheet[dOff] = scaled.rgba[sOff]!;
          sheet[dOff + 1] = scaled.rgba[sOff + 1]!;
          sheet[dOff + 2] = scaled.rgba[sOff + 2]!;
          sheet[dOff + 3] = 255;
        } else {
          const checker = (((Math.floor(x / actualZoom) + Math.floor(y / actualZoom)) & 1) === 0) ? 46 : 62;
          if (sa === 0) {
            sheet[dOff] = checker;
            sheet[dOff + 1] = checker;
            sheet[dOff + 2] = checker + 4;
            sheet[dOff + 3] = 255;
          } else {
            const inv = 255 - sa;
            sheet[dOff] = Math.round((scaled.rgba[sOff]! * sa + checker * inv) / 255);
            sheet[dOff + 1] = Math.round((scaled.rgba[sOff + 1]! * sa + checker * inv) / 255);
            sheet[dOff + 2] = Math.round((scaled.rgba[sOff + 2]! * sa + (checker + 4) * inv) / 255);
            sheet[dOff + 3] = 255;
          }
        }
      }
    }
  }

  return {
    pngBase64: encodeRgbaToPngBase64(sheet, sheetW, sheetH),
    width: sheetW,
    height: sheetH,
    requestedZoom,
    actualZoom,
    zoomReduced: actualZoom < requestedZoom,
  };
}

export function buildDiffMask1x(beforeRgba: Uint8Array, afterRgba: Uint8Array, width: number, height: number): {
  diffRgba: Uint8Array;
  changedPixels: number;
} {
  const out = new Uint8Array(width * height * 4);
  let changedPixels = 0;
  for (let i = 0; i < width * height * 4; i += 4) {
    const same =
      beforeRgba[i] === afterRgba[i] &&
      beforeRgba[i + 1] === afterRgba[i + 1] &&
      beforeRgba[i + 2] === afterRgba[i + 2] &&
      beforeRgba[i + 3] === afterRgba[i + 3];
    if (!same) {
      changedPixels++;
      out[i] = 255;
      out[i + 1] = 0;
      out[i + 2] = 220;
      out[i + 3] = 255;
    } else {
      // Dimmed grayscale context from afterRgba
      const luma = Math.round(0.299 * afterRgba[i]! + 0.587 * afterRgba[i + 1]! + 0.114 * afterRgba[i + 2]!);
      const dimmed = Math.round(luma * 0.35);
      out[i] = dimmed;
      out[i + 1] = dimmed;
      out[i + 2] = dimmed;
      out[i + 3] = afterRgba[i + 3]!;
    }
  }
  return { diffRgba: out, changedPixels };
}

export interface AnnotationCluster {
  id: number;
  pixelCount: number;
  bounds: SourceRect;
  paddedRect: SourceRect;
  center: { x: number; y: number };
}

export function clusterAnnotationPixels(
  rawRgba: Uint8Array,
  spriteWidth: number,
  spriteHeight: number,
  mergeDistance = 24,
  padding = 16
): { totalOpaquePixels: number; clusters: AnnotationCluster[] } {
  const cellSize = Math.max(1, Math.trunc(mergeDistance));
  const gridCols = Math.ceil(spriteWidth / cellSize);
  const buckets = new Map<number, number[]>();
  const coordsX: number[] = [];
  const coordsY: number[] = [];

  for (let y = 0; y < spriteHeight; y++) {
    for (let x = 0; x < spriteWidth; x++) {
      if (rawRgba[(y * spriteWidth + x) * 4 + 3]! > 0) {
        const idx = coordsX.length;
        coordsX.push(x);
        coordsY.push(y);
        const key = Math.floor(y / cellSize) * gridCols + Math.floor(x / cellSize);
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = [];
          buckets.set(key, bucket);
        }
        bucket.push(idx);
      }
    }
  }

  const n = coordsX.length;
  const visited = new Uint8Array(n);
  const distSq = mergeDistance * mergeDistance;
  const clusters: AnnotationCluster[] = [];

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i];
    let minX = spriteWidth,
      minY = spriteHeight,
      maxX = -1,
      maxY = -1;
    let sumX = 0,
      sumY = 0;

    for (let q = 0; q < queue.length; q++) {
      const cur = queue[q]!;
      const x = coordsX[cur]!;
      const y = coordsY[cur]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      sumX += x;
      sumY += y;

      const gx = Math.floor(x / cellSize);
      const gy = Math.floor(y / cellSize);
      for (let ny = gy - 1; ny <= gy + 1; ny++) {
        if (ny < 0) continue;
        for (let nx = gx - 1; nx <= gx + 1; nx++) {
          if (nx < 0 || nx >= gridCols) continue;
          const bucket = buckets.get(ny * gridCols + nx);
          if (!bucket) continue;
          for (const cand of bucket) {
            if (visited[cand]) continue;
            const dx = coordsX[cand]! - x;
            const dy = coordsY[cand]! - y;
            if (dx * dx + dy * dy <= distSq) {
              visited[cand] = 1;
              queue.push(cand);
            }
          }
        }
      }
    }

    const bounds: SourceRect = {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
    };
    const px0 = Math.max(0, bounds.x - padding);
    const py0 = Math.max(0, bounds.y - padding);
    const px1 = Math.min(spriteWidth, bounds.x + bounds.width + padding);
    const py1 = Math.min(spriteHeight, bounds.y + bounds.height + padding);

    clusters.push({
      id: clusters.length + 1,
      pixelCount: queue.length,
      bounds,
      paddedRect: { x: px0, y: py0, width: px1 - px0, height: py1 - py0 },
      center: { x: Math.round(sumX / queue.length), y: Math.round(sumY / queue.length) },
    });
  }

  clusters.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);
  clusters.forEach((c, idx) => {
    c.id = idx + 1;
  });
  return { totalOpaquePixels: n, clusters };
}

const PALETTE_SYMBOLS = "#123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

function rgbaHex(r: number, g: number, b: number, a = 255): string {
  const h = (v: number) => v.toString(16).padStart(2, "0");
  return a === 255 ? `#${h(r)}${h(g)}${h(b)}` : `#${h(r)}${h(g)}${h(b)}${h(a)}`;
}

export function formatPaletteGrid(
  rgba: Uint8Array,
  rect: SourceRect,
  palette: RgbaTuple[]
): {
  gridText: string;
  legend: Array<{ symbol: string; paletteIndex: number | null; hex: string; rgba: RgbaTuple; count: number }>;
  transparentCount: number;
  offPaletteCount: number;
} {
  const palKeyToIdx = new Map<string, number>();
  for (let i = palette.length - 1; i >= 0; i--) {
    const p = palette[i]!;
    palKeyToIdx.set(`${p[0]},${p[1]},${p[2]},${p[3]}`, i);
  }

  const counts = new Map<string, { symbol: string; paletteIndex: number | null; rgba: RgbaTuple; count: number }>();
  let transparentCount = 0;
  let offPaletteCount = 0;
  const offSymbols = "!@$%^&*~+=?";
  let nextOffSym = 0;

  const lines: string[] = [];
  const yPad = String(rect.y + rect.height - 1).length;
  const leftMargin = " ".repeat(yPad + 1);

  // X-axis vertical digit rulers (hundreds, tens, ones)
  if (rect.x + rect.width >= 100) {
    let r100 = leftMargin;
    for (let x = rect.x; x < rect.x + rect.width; x++) r100 += Math.floor((x / 100) % 10);
    lines.push(r100);
  }
  if (rect.x + rect.width >= 10) {
    let r10 = leftMargin;
    for (let x = rect.x; x < rect.x + rect.width; x++) r10 += Math.floor((x / 10) % 10);
    lines.push(r10);
  }
  {
    let r1 = leftMargin;
    for (let x = rect.x; x < rect.x + rect.width; x++) r1 += x % 10;
    lines.push(r1);
  }

  for (let dy = 0; dy < rect.height; dy++) {
    let rowStr = String(rect.y + dy).padStart(yPad, " ") + " ";
    for (let dx = 0; dx < rect.width; dx++) {
      const off = (dy * rect.width + dx) * 4;
      const r = rgba[off]!;
      const g = rgba[off + 1]!;
      const b = rgba[off + 2]!;
      const a = rgba[off + 3]!;
      if (a === 0) {
        transparentCount++;
        rowStr += " ";
        continue;
      }
      const key = `${r},${g},${b},${a}`;
      let entry = counts.get(key);
      if (!entry) {
        const pIdx = palKeyToIdx.get(key);
        if (pIdx !== undefined) {
          const sym = pIdx < PALETTE_SYMBOLS.length ? PALETTE_SYMBOLS[pIdx]! : "+";
          entry = { symbol: sym, paletteIndex: pIdx, rgba: [r, g, b, a], count: 0 };
        } else {
          const sym = offSymbols[Math.min(nextOffSym++, offSymbols.length - 1)]!;
          entry = { symbol: sym, paletteIndex: null, rgba: [r, g, b, a], count: 0 };
        }
        counts.set(key, entry);
      }
      entry.count++;
      if (entry.paletteIndex === null) offPaletteCount++;
      rowStr += entry.symbol;
    }
    lines.push(rowStr);
  }

  const legend = Array.from(counts.values())
    .sort((a, b) => {
      if (a.paletteIndex !== null && b.paletteIndex !== null) return a.paletteIndex - b.paletteIndex;
      if (a.paletteIndex !== null) return -1;
      if (b.paletteIndex !== null) return 1;
      return b.count - a.count;
    })
    .map((e) => ({
      symbol: e.symbol,
      paletteIndex: e.paletteIndex,
      hex: rgbaHex(e.rgba[0], e.rgba[1], e.rgba[2], e.rgba[3]),
      rgba: e.rgba,
      count: e.count,
    }));

  return {
    gridText: lines.join("\n"),
    legend,
    transparentCount,
    offPaletteCount,
  };
}

export interface OutlineAuditReport {
  rect: SourceRect;
  opaquePixelCount: number;
  counts: {
    blocks2x2: number;
    blocks3x2: number;
    blocks2x3: number;
    lCorners: number;
    isolatedPixels: number;
    danglingTips: number;
    mirrorMismatches: number;
  };
  candidates: {
    blocks2x2: Array<{ x: number; y: number }>;
    blocks3x2: Array<{ x: number; y: number }>;
    blocks2x3: Array<{ x: number; y: number }>;
    lCorners: Array<{ x: number; y: number }>;
    isolatedPixels: Array<{ x: number; y: number }>;
    danglingTips: Array<{ x: number; y: number }>;
    mirrorMismatches: Array<{ x: number; y: number; mirrorX: number }>;
  };
  overlayRgba1x: Uint8Array;
}

export function analyzeOutlinePixels(
  outlineRawRgba: Uint8Array,
  compositeRgba: Uint8Array,
  rect: SourceRect,
  options?: { maxSamplesPerKind?: number; mirrorAxisX?: number }
): OutlineAuditReport {
  const w = rect.width;
  const h = rect.height;
  const cap = options?.maxSamplesPerKind ?? 64;
  const mask = new Uint8Array(w * h);
  let opaquePixelCount = 0;
  for (let i = 0; i < w * h; i++) {
    if (outlineRawRgba[i * 4 + 3]! > 0) {
      mask[i] = 1;
      opaquePixelCount++;
    }
  }

  const at = (dx: number, dy: number): number =>
    dx >= 0 && dy >= 0 && dx < w && dy < h ? mask[dy * w + dx]! : 0;

  const blocks2x2: Array<{ x: number; y: number }> = [];
  const blocks3x2: Array<{ x: number; y: number }> = [];
  const blocks2x3: Array<{ x: number; y: number }> = [];
  const lCorners: Array<{ x: number; y: number }> = [];
  const isolatedPixels: Array<{ x: number; y: number }> = [];
  const danglingTips: Array<{ x: number; y: number }> = [];
  const mirrorMismatches: Array<{ x: number; y: number; mirrorX: number }> = [];

  let c2x2 = 0,
    c3x2 = 0,
    c2x3 = 0,
    cLCorner = 0,
    cIso = 0,
    cTip = 0,
    cMirror = 0;

  const overlay = new Uint8Array(compositeRgba);
  const mark = (dx: number, dy: number, col: RgbaTuple) => {
    if (dx < 0 || dy < 0 || dx >= w || dy >= h) return;
    const off = (dy * w + dx) * 4;
    overlay[off] = col[0];
    overlay[off + 1] = col[1];
    overlay[off + 2] = col[2];
    overlay[off + 3] = col[3];
  };

  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (!at(dx, dy)) continue;
      const sx = rect.x + dx;
      const sy = rect.y + dy;

      if (at(dx + 1, dy) && at(dx, dy + 1) && at(dx + 1, dy + 1)) {
        c2x2++;
        if (blocks2x2.length < cap) blocks2x2.push({ x: sx, y: sy });
        mark(dx, dy, [255, 210, 0, 255]);
        mark(dx + 1, dy, [255, 210, 0, 255]);
        mark(dx, dy + 1, [255, 210, 0, 255]);
        mark(dx + 1, dy + 1, [255, 210, 0, 255]);
      }
      if (
        at(dx + 1, dy) &&
        at(dx + 2, dy) &&
        at(dx, dy + 1) &&
        at(dx + 1, dy + 1) &&
        at(dx + 2, dy + 1)
      ) {
        c3x2++;
        if (blocks3x2.length < cap) blocks3x2.push({ x: sx, y: sy });
      }
      if (
        at(dx + 1, dy) &&
        at(dx, dy + 1) &&
        at(dx + 1, dy + 1) &&
        at(dx, dy + 2) &&
        at(dx + 1, dy + 2)
      ) {
        c2x3++;
        if (blocks2x3.length < cap) blocks2x3.push({ x: sx, y: sy });
      }

      const hasL = at(dx - 1, dy) === 1;
      const hasR = at(dx + 1, dy) === 1;
      const hasU = at(dx, dy - 1) === 1;
      const hasD = at(dx, dy + 1) === 1;
      const in2x2 =
        (hasL && hasU && at(dx - 1, dy - 1) === 1) ||
        (hasR && hasU && at(dx + 1, dy - 1) === 1) ||
        (hasL && hasD && at(dx - 1, dy + 1) === 1) ||
        (hasR && hasD && at(dx + 1, dy + 1) === 1);
      if (!in2x2 && hasL !== hasR && hasU !== hasD) {
        cLCorner++;
        if (lCorners.length < cap) lCorners.push({ x: sx, y: sy });
        mark(dx, dy, [255, 130, 0, 255]);
      }

      let neighbors8 = 0;
      for (let ny = -1; ny <= 1; ny++) {
        for (let nx = -1; nx <= 1; nx++) {
          if (nx === 0 && ny === 0) continue;
          if (at(dx + nx, dy + ny)) neighbors8++;
        }
      }
      if (neighbors8 === 0) {
        cIso++;
        if (isolatedPixels.length < cap) isolatedPixels.push({ x: sx, y: sy });
        mark(dx, dy, [255, 0, 220, 255]);
      } else if (neighbors8 === 1) {
        cTip++;
        if (danglingTips.length < cap) danglingTips.push({ x: sx, y: sy });
        mark(dx, dy, [0, 230, 255, 255]);
      }
    }
  }

  if (typeof options?.mirrorAxisX === "number") {
    const twoAxis = Math.round(options.mirrorAxisX * 2);
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const sx = rect.x + dx;
        const mx = twoAxis - sx - 1;
        const mdx = mx - rect.x;
        if (mx <= sx || mdx < 0 || mdx >= w) continue;
        if (at(dx, dy) !== at(mdx, dy)) {
          cMirror++;
          if (mirrorMismatches.length < cap) {
            mirrorMismatches.push({ x: sx, y: rect.y + dy, mirrorX: mx });
          }
        }
      }
    }
  }

  return {
    rect,
    opaquePixelCount,
    counts: {
      blocks2x2: c2x2,
      blocks3x2: c3x2,
      blocks2x3: c2x3,
      lCorners: cLCorner,
      isolatedPixels: cIso,
      danglingTips: cTip,
      mirrorMismatches: cMirror,
    },
    candidates: {
      blocks2x2,
      blocks3x2,
      blocks2x3,
      lCorners,
      isolatedPixels,
      danglingTips,
      mirrorMismatches,
    },
    overlayRgba1x: overlay,
  };
}

export interface FillComponentSummary {
  id: number;
  area: number;
  bounds: SourceRect;
  samplePoint: { x: number; y: number };
  touchesBorder: boolean;
}

export function analyzeFillComponents(
  rawRgba: Uint8Array,
  rect: SourceRect,
  options?: { connectivity?: 4 | 8; maxStrayArea?: number; maxReported?: number }
): {
  rect: SourceRect;
  connectivity: 4 | 8;
  opaqueComponentCount: number;
  enclosedHoleCount: number;
  straySmallFills: FillComponentSummary[];
  enclosedHoles: FillComponentSummary[];
  largestFills: FillComponentSummary[];
} {
  const w = rect.width;
  const h = rect.height;
  const connectivity = options?.connectivity === 8 ? 8 : 4;
  const maxStrayArea = options?.maxStrayArea ?? 4;
  const cap = options?.maxReported ?? 48;

  const opaque = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    opaque[i] = rawRgba[i * 4 + 3]! > 0 ? 1 : 0;
  }

  const dirs =
    connectivity === 8
      ? [
          [-1, -1],
          [0, -1],
          [1, -1],
          [-1, 0],
          [1, 0],
          [-1, 1],
          [0, 1],
          [1, 1],
        ]
      : [
          [0, -1],
          [-1, 0],
          [1, 0],
          [0, 1],
        ];

  const extractComponents = (targetValue: 0 | 1): FillComponentSummary[] => {
    const labels = new Int32Array(w * h);
    const list: FillComponentSummary[] = [];
    const queue = new Int32Array(w * h);

    for (let start = 0; start < w * h; start++) {
      if (opaque[start] !== targetValue || labels[start] !== 0) continue;
      const id = list.length + 1;
      labels[start] = id;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;

      let minX = w,
        minY = h,
        maxX = -1,
        maxY = -1;
      let touchesBorder = false;

      while (head < tail) {
        const cur = queue[head++]!;
        const cx = cur % w;
        const cy = (cur / w) | 0;
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        if (cx > maxX) maxX = cx;
        if (cy > maxY) maxY = cy;
        if (cx === 0 || cy === 0 || cx === w - 1 || cy === h - 1) {
          touchesBorder = true;
        }
        for (const [ox, oy] of dirs) {
          const nx = cx + ox!;
          const ny = cy + oy!;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const nIdx = ny * w + nx;
          if (opaque[nIdx] === targetValue && labels[nIdx] === 0) {
            labels[nIdx] = id;
            queue[tail++] = nIdx;
          }
        }
      }

      const sx = start % w;
      const sy = (start / w) | 0;
      list.push({
        id,
        area: tail,
        bounds: {
          x: rect.x + minX,
          y: rect.y + minY,
          width: maxX - minX + 1,
          height: maxY - minY + 1,
        },
        samplePoint: { x: rect.x + sx, y: rect.y + sy },
        touchesBorder,
      });
    }
    return list;
  };

  const fills = extractComponents(1);
  const emptyRegions = extractComponents(0);
  const holes = emptyRegions.filter((r) => !r.touchesBorder).sort((a, b) => a.area - b.area);
  const strays = fills.filter((f) => f.area <= maxStrayArea).sort((a, b) => a.area - b.area);
  const largest = [...fills].sort((a, b) => b.area - a.area).slice(0, cap);

  return {
    rect,
    connectivity,
    opaqueComponentCount: fills.length,
    enclosedHoleCount: holes.length,
    straySmallFills: strays.slice(0, cap),
    enclosedHoles: holes.slice(0, cap),
    largestFills: largest,
  };
}
