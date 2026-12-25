# Reviewing Critiques & Making Surgical Pixel-Art Fixes

Use this workflow whenever fixing artist feedback, `Notes` annotations, or visual defects on an existing `.ase`/`.aseprite` asset.

## 1. Read Every Annotation & Build a Complete Checklist

1. Call `besprited_list_layers` to record the current `revision`, `indexed`/`transparentIndex`, and layer hierarchy.
2. Call `besprited_review_notes` whenever the artist marked up the document.
   - Artist `Notes` contain **circles** (defective pixels/curves), **arrows** (move/shift directions), and **redline sketches** (target proportions or narrower silhouettes). Inspect every paired `CLEAN | NOTES` 8× sheet for directional intent, not just circled pixels.
   - Enumerate **every** cluster and every bullet in the artist's message as an explicit checklist—never drop items from multi-point critiques.
   - Leave the `Notes` layer untouched and hidden unless explicitly asked to clear it.
3. Use `besprited_probe_pixels` (`points: [[x, y], ...]`) to confirm which exact layer owns a stray pixel, doubled seam, or wrong palette slot before editing.
4. For non-mutating layer isolation peeks, use `besprited_capture_region` (`onlyLayers`, `includeLayers`, `excludeLayers`, `bgRgba`) instead of toggling editor visibility flags.

## 2. Surgical, Non-Regressive Edits

1. Save an in-memory baseline with `besprited_snapshot` before a multi-step fix, or use `besprited_preview_patch` (`whole: false` on large canvases + named `crops` for target device viewports) before every paint.
2. Commit related changes for one fix in a single atomic `besprited_paint` (`batches` or `previewId`) so `besprited_undo` reverts cleanly in one step.
3. Verify with `besprited_compare` or the 8× `BEFORE | AFTER | DIFF` sheet that **only** the intended layers and pixels changed. Never redraw untouched regions or replace approved assets.
4. Always re-inspect at **8×** (pixel precision), **1×** (native readability), and **target display crop** (framing/contrast).

## 3. Common Defect Fixes

- **2×2 / 3×2 outline blobs & L-corners (tetrominoes)**:
  - Run `besprited_audit_outlines` on a single outline layer/group, or `besprited_preview_patch` with `audit: { layers: [...], inks: [...] }` across **combined** outline layers to catch cross-layer doubled seams.
  - On curved or diagonal contours, replace the inner elbow pixel of an L-corner with the adjacent fill color so the stroke steps cleanly corner-to-corner.
- **Glows or highlights colliding with structural rims**:
  - Check whether a glow/FX layer overlaps an underlying metal/wood rim and doubles its edge; clip the glow clear of the rim's repeating pixel stride.
- **Backing gaps & cutout shadows**:
  - Capture with outlines and Paper excluded (`excludeLayers`) and a contrasting `bgRgba` to spot 1px pinholes or missing flat fills underneath outlines.
  - Extend shadows continuously underneath movable sprites so lifting or shaking the sprite never reveals a blank cutout.
- **9-Slice UI & Clipped Masks/Lips**:
  - Verify 9-slice stretch corridors have identical pixel columns across the horizontal center span and identical rows across the vertical center span. Keep corners, bevels, and highlights outside the stretch corridor.
  - For masked openings (`Mask` + `Lip`), verify the mask and foreground lip never cover the same pixel and share exact canvas origin and pivot.
  - Inside framed UI/LCD boxes, equalize actual interior pixel margins after accounting for inset bevels and glyph baselines.
- **Pixel Fonts & Numerals**:
  - Keep glyphs on a clean 1×1 grid (never muddy 2×2 blocks). Maintain open counters on `a`, `e`, `o`; clean descenders on `y`; unmistakable separation between `!` and `l`; tabular (equal-width) digit advances (`00`/`01`/`02`) so counters never jitter; and a 1px transparent gutter around every glyph including atlas edges.
- **Animation Loops**:
  - Inspect all frames side-by-side using `besprited_capture_region` with `frames: [0, 1, ...]` at 8×.
  - Keep consistent full-canvas registration across frames (no unintentional per-frame jump), verify every frame is distinct, use coprime frame counts for simultaneous independent loops (e.g. 5-frame + 6-frame), and verify physical direction (e.g. steam rises and dissipates).
- **Reusing Approved Sprites**:
  - Use `besprited_copy_region` to copy verified sprites/components between shared documents rather than redrawing them from scratch.
