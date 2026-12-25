# Drawing Pixel Art in Besprited

Distilled from Derek Yu's pixel-art craft rules and production sprite reviews. Always inspect native pixel art at **8× nearest-neighbor zoom** (vision models miss 1px defects at 1×) alongside **1×** and your **target display/device crop**.

## 1. Orient Before Drawing

1. Call `besprited_list_layers` to read `revision`, `indexed`, `transparentIndex`, layer paths, and hidden/locked flags.
2. Reuse approved assets and fonts instead of redrawing from scratch (`besprited_copy_region` across shared documents, or duplicate/edit existing layers). Keep hidden guide or alternate layers intact unless told to remove them.
3. Keep reference or concept art on a separate hidden guide layer (`besprited_import_layer` with `visible: false`). Never drop downscaled or quantized AI images directly into production layers—always hand-clean 1×1 outlines and indexed fills.
4. On indexed documents, pass exact `paletteIndex` values (and `transparentIndex` to erase). Never rely on nearest-color approximation.

## 2. Work in Strict Passes

Do not jump straight to shading before the silhouette and outlines are clean. Complete each pass and inspect at **8× + 1×** before starting the next:

1. **Pass 1 — 1×1 Outlines Only**
   - Place outlines pixel-by-pixel with a hard 1×1 pencil (`besprited_preview_patch` + `besprited_paint`). Never fake hand-drawn outlines using rasterized ellipses, auto-paths, or subtracted shapes—they create thick elbows and jaggies.
   - **No 2×2 or 3×2 line strokes**: Solid 2×2+ blocks belong in fills and shading, never on outlines or small organic details.
   - **No L-corners ("tetrominoes") on curves or diagonals**: A 1px diagonal turn steps corner-to-corner cleanly without filling the inside elbow pixel. (Keep intentional 90° box corners crisp.)
   - **Smooth curve run lengths**: Ease curves monotonically (e.g. `4 → 3 → 2 → 1 → 1 → 2 → 3 → 4`), avoiding irregular stair steps (`3-1-2-1`) and unintentional long flat runs on ovals or rims. For symmetric ovals/pots/lenses, mirror quadrants cleanly and inspect the joins.
   - **Audit combined outline layers** using `besprited_preview_patch` with `audit: { layers, inks }` so two clean layers never combine into a doubled 2px seam or corner.
   - For new or redesigned assets, verify outlines (and get artist sign-off when collaborating) before filling.

2. **Pass 2 — Continuous Flat Fills**
   - Paint solid material flats continuously **underneath** both exterior and interior outlines so hiding outlines never exposes transparent gaps or paper leaks.
   - Paint complete silhouettes behind movable or overlapping sprites (full shadow footprints behind pots/boards/dough, full torso behind an arm, full utensil behind sauce masks).
   - Run `besprited_inspect_fills` (excluding outlines and background/paper) to catch 1px transparent pinholes and stray specks.

3. **Pass 3 — Selective Outlines**
   - **Exterior outlines** (outer silhouette, cutouts, and boundaries separating distinct overlapping objects) use the dark silhouette Ink (e.g. palette slot `0`).
   - **Interior outlines** (surface creases, veins, grout, pasta seams, garment folds) use a darker material-ramp shade—never exterior Ink.
   - On near-side raised rims (pot rims, tray lips), consider retiring a dark interior line in favor of a **lit highlight lip** so the edge reads cleanly without muddiness.

4. **Pass 4 — Directional Form Shading**
   - Hold one consistent light source (typically upper-left). Never pillow-shade (concentric rings hugging the silhouette) and never draw rigid straight shadow stripes across curved forms.
   - Use **2 broad values** on flat planes and small details; add a 3rd tone (or up to 5 on large elliptical cylinders/recessed walls) only when each band reads as a continuous shape at 1×.
   - Separate stacked or adjacent sprites (e.g. plate stacks, toppings) with distinct hue/value ramps so edges stay readable at 1× and in cropped viewports.
   - **Cast shadows**: Drop straight down symmetrically under upright/round objects; keep angled footprints under slanted props; avoid uniform "sticker" halos. Keep underlying seams/grain visible through shadows (use translucent shadow swatches when available).

5. **Pass 5 — Highlights, Texture & Dithering**
   - Dither **only between adjacent tones** in deliberate bands—never scatter random 1px noise or dark high-contrast specks.
   - Keep dithering **off tiny focal features** (eyes, small glyphs) so expressions and letters stay sharp at 1×.
   - For perspective ground/water/steam gradients, use progressively sparser dithering toward the horizon or dissipation edge.
   - Break up organic perimeters with deliberate `2:1` / `1:2` pixel runs rather than 2×2 blobs.
   - Check for **tangencies** (contours accidentally kissing or continuing an unrelated cabinet/horizon line) and **value collisions** at 1× and target display crops.

## 3. Recommended Besprited MCP Loop

Always preview mutations at 8× before committing, then verify at 8× + 1×:

```json
{
  "name": "besprited_preview_patch",
  "arguments": {
    "expectedRevision": 12,
    "batches": [
      { "layerPath": "Exterior outlines/Cup", "paletteIndex": 0, "pixels": [[10, 6], [11, 6], [12, 7], [13, 8]] }
    ],
    "whole": false,
    "crops": [{ "name": "viewport", "x": 0, "y": 0, "width": 375, "height": 549, "zoom": 1 }],
    "audit": { "layers": ["Exterior outlines/Cup", "Interior outlines/Cup"], "inks": [[53, 47, 68, 255]] }
  }
}
```

Inspect every returned sheet (red = 2×2 blocks, amber = L-corners, magenta = isolated pixels, orange = dangling ends, cyan = enclosed holes, pink = leak path, green = diagonal deviations). Commit the exact verified patch in one atomic undo step:

```json
{ "name": "besprited_paint", "arguments": { "previewId": "<sha256-from-preview>" } }
```

- Prefer compact `[x, y]` coordinate pairs with batch-level `paletteIndex` or `rgba` to minimize payload size.
- If a batch muddies the silhouette or introduces jaggies, revert atomically with `besprited_undo` (`{"steps": 1}`) instead of painting guesswork over damaged pixels.
- When using `besprited_lua` for controlled transforms (ramp recoloring, quadrant mirroring, mask checks), remember MCP frames/layers are **0-based**, Lua frames are **1-based**, and `Image` coordinates are **cel-local** (subtract `cel.position` from canvas coordinates).
- In shared-document mode, call `besprited_save` (or pass `save: true` on `besprited_lua` / `besprited_import_layer`) once verified so the `.aseprite` file on disk is updated.
