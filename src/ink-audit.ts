import { z } from "zod";
import { rgbaTupleSchema } from "./operations";
import type { SourceRect } from "./inspection";

const index = z.int().min(0).max(65535);
const point = z.tuple([index, index]);
export const auditOptions = z
  .object({
    layers: z
      .array(z.union([index, z.string().min(1)]))
      .min(1)
      .max(64)
      .optional(),
    inks: z.array(rgbaTupleSchema).min(1).max(8).optional(),
    interiors: z
      .array(z.object({ at: point, rgba: rgbaTupleSchema }).strict())
      .max(32)
      .optional(),
    diagonals: z
      .array(
        z
          .object({
            from: point,
            to: point,
            rgba: rgbaTupleSchema,
          })
          .strict(),
      )
      .max(32)
      .optional(),
  })
  .strict();

type XY = [number, number];
type Options = z.infer<typeof auditOptions>;

// Connected ink uses eight neighbors. Empty regions use four so a
// single-pixel diagonal can seal a region. Coordinates are sprite pixels.
export function auditInk(rgba: Uint8Array, rect: SourceRect, options: Options) {
  const { x, y, width: w, height: h } = rect;
  const n = w * h;
  if (n > 524288 || rgba.length !== n * 4) throw Error("Audit requires a crop up to 524288 pixels.");
  const overlay = new Uint8Array(rgba);
  const colors = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const key = (c: number[]) => new Uint32Array(Uint8Array.from(c).buffer)[0];
  const inks = new Set(options.inks?.map(key));
  for (const spec of [...(options.diagonals ?? []), ...(options.interiors ?? [])]) inks.add(key(spec.rgba));
  if (!options.inks) {
    for (let i = 0; i < n; i++) {
      if (rgba[4 * i + 3]) inks.add(colors[i]);
      if (inks.size > 8) throw Error("Select up to eight RGBA inks with audit.inks.");
    }
  }
  if (inks.size > 8) throw Error("Audit has more than eight inks.");
  const xy = (i: number): XY => [x + (i % w), y + Math.floor(i / w)];
  const indexOf = ([u, v]: XY) => {
    if (u < x || u >= x + w || v < y || v >= y + h) throw Error("Audit reference outside crop.");
    return (v - y) * w + u - x;
  };
  const report = Array.from(inks, (ink) => {
    const color = Array.from(new Uint8Array(Uint32Array.of(ink).buffer));
    if (!color[3]) throw Error("Transparent pixels cannot define ink.");
    let pixels = 0;
    const counts = { blocks2x2: 0, lCorners: 0, isolated: 0, ends: 0, holes: 0, leaks: 0, irregular: 0 };
    const samples: Record<keyof typeof counts, XY[]> = {
      blocks2x2: [],
      lCorners: [],
      isolated: [],
      ends: [],
      holes: [],
      leaks: [],
      irregular: [],
    };
    function mark(kind: keyof typeof counts, i: number, rgb: number[]) {
      if (++counts[kind] <= 64) samples[kind].push(xy(i));
      overlay.set([...rgb, 255], 4 * i);
    }
    for (let i = 0; i < n; i++) {
      if (colors[i] !== ink) continue;
      pixels++;
      const u = i % w,
        v = Math.floor(i / w);
      if (
        u + 1 < w &&
        v + 1 < h &&
        colors[i + 1] === ink &&
        colors[i + w] === ink &&
        colors[i + w + 1] === ink
      )
        mark("blocks2x2", i, [255, 50, 35]);
      const hasL = u > 0 && colors[i - 1] === ink;
      const hasR = u + 1 < w && colors[i + 1] === ink;
      const hasU = v > 0 && colors[i - w] === ink;
      const hasD = v + 1 < h && colors[i + w] === ink;
      const in2x2 =
        (hasL && hasU && colors[i - w - 1] === ink) ||
        (hasR && hasU && colors[i - w + 1] === ink) ||
        (hasL && hasD && colors[i + w - 1] === ink) ||
        (hasR && hasD && colors[i + w + 1] === ink);
      if (!in2x2 && hasL !== hasR && hasU !== hasD) {
        mark("lCorners", i, [255, 130, 0]);
      }
      if (!u || !v || u === w - 1 || v === h - 1) continue; // unknown beyond crop
      let neighbors = 0;
      for (let r = -1; r <= 1; r++)
        for (let c = -1; c <= 1; c++) if ((r || c) && colors[i + r * w + c] === ink) neighbors++;
      if (!neighbors) mark("isolated", i, [255, 0, 255]);
      if (neighbors === 1) mark("ends", i, [255, 180, 0]);
    }
    // Flood inwards from every edge once. Each reachable pixel retains
    // the next step on a shortest path out of the selected area.
    const parent = new Int32Array(n).fill(-1);
    const queue = new Int32Array(n);
    let size = 0;
    function add(j: number, previous: number) {
      if (colors[j] !== ink && parent[j] === -1) {
        parent[j] = previous;
        queue[size++] = j;
      }
    }
    function drain() {
      for (let head = 0; head < size; head++) {
        const j = queue[head],
          u = j % w;
        if (u) add(j - 1, j);
        if (u + 1 < w) add(j + 1, j);
        if (j >= w) add(j - w, j);
        if (j < n - w) add(j + w, j);
      }
      size = 0;
    }
    for (let u = 0; u < w; u++) {
      add(u, u);
      add(n - w + u, n - w + u);
    }
    for (let j = 0; j < n; j += w) {
      add(j, j);
      add(j + w - 1, j + w - 1);
    }
    drain();
    const interiors = (options.interiors ?? [])
      .filter((s) => key(s.rgba) === ink)
      .map(({ at }) => {
        const i = indexOf(at);
        if (colors[i] === ink) throw Error("Interior seed lies on the boundary ink.");
        if (parent[i] === -1) return { at, reachesEdge: false, edge: null };
        let j = i,
          steps = 0;
        while (parent[j] !== j) {
          overlay.set([255, 0, 100, 255], j * 4);
          j = parent[j];
          steps++;
        }
        mark("leaks", i, [255, 0, 100]);
        return { at, reachesEdge: true, edge: xy(j), steps };
      });
    for (let i = 0; i < n; i++) {
      if (colors[i] === ink || parent[i] !== -1) continue;
      mark("holes", i, [0, 200, 255]);
      add(i, i);
      drain();
    }
    const diagonals = (options.diagonals ?? [])
      .filter((s) => key(s.rgba) === ink)
      .map(({ from, to }) => {
        indexOf(from);
        indexOf(to);
        const dx = to[0] - from[0],
          dy = to[1] - from[1],
          length = Math.max(Math.abs(dx), Math.abs(dy));
        if (!length) throw Error("Diagonal needs distinct endpoints.");
        const missing: XY[] = [];
        const horizontal = Math.abs(dx) >= Math.abs(dy);
        const strides: Array<{ at: XY; expected: number; actual: number }> = [];
        let count = 0,
          runStart = from,
          run = 0,
          actual = 0,
          irregularRuns = 0;
        const flush = () => {
          if (actual !== run && ++irregularRuns <= 64) strides.push({ at: runStart, expected: run, actual });
        };
        for (let step = 0; step <= length; step++) {
          const expected: XY = [
            Math.round(from[0] + (dx * step) / length),
            Math.round(from[1] + (dy * step) / length),
          ];
          const axis = horizontal ? 1 : 0;
          if (expected[axis] !== runStart[axis]) {
            flush();
            runStart = expected;
            run = actual = 0;
          }
          run++;
          const i = indexOf(expected);
          if (colors[i] === ink) actual++;
          if (colors[i] !== ink) {
            if (++count <= 64) missing.push(expected);
            mark("irregular", i, [100, 255, 30]);
          }
        }
        flush();
        return { from, to, missing, count, irregularRuns, strides };
      });
    return { rgba: color, pixels, counts, samples, interiors, diagonals };
  });
  return { report, overlay };
}
