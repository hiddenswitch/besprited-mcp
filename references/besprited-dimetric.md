# Drawing Props and Ground in 2:1 Dimetric & Three-Quarter View

## 1. Strict Angle & Stride Vocabulary

- On a 2:1 dimetric grid, step **1 row up or down for every 2 pixels across** (`|dx| = 2|dy|`). Keep verticals plumb and level rails on a single row.
- **Avoid mixing 45° diagonals** into a 2:1 scene and **never rotate a flat rectangle** (a 26.565° rotation breaks the orthogonal axis and creates uneven jaggies). Build every angled rectangle explicitly from both projected ground axes.
- Keep **parallel edges parallel everywhere** across a prop or extruded glyph. Where angled organic edges or 3D extrusions require a non-2:1 slope, lock them to a deliberate repeating pixel stride family—`2:1`, `1:2`, `3:2` (alternating 2-1 runs), or `2:3`—and verify colinear edges share the exact same stride using `besprited_preview_patch` `audit.diagonals`.

```json
{
  "name": "besprited_preview_patch",
  "arguments": {
    "expectedRevision": 4,
    "batches": [
      {
        "layerPath": "Exterior outlines/Counter",
        "paletteIndex": 0,
        "pixels": [[4, 4], [5, 4], [6, 5], [7, 5], [8, 6], [9, 6]]
      }
    ],
    "audit": {
      "diagonals": [{ "from": [4, 4], "to": [9, 6], "rgba": [53, 47, 68, 255] }]
    }
  }
}
```

Inspect the 8× preview and audit overlay, then commit the verified patch with `besprited_paint` (`{"previewId": "<sha256>"}`).

With screen `y` increasing downward, each two-pixel run starts at `(x + 2*i, y ± i)`.

## 2. Seamless Diamond Tiles

For a `32×16` diamond tile, place cell `(i, j)` at `origin + i*(16, 8) + j*(-16, 8)` and subtract elevation from screen `y`. Use half-open spans so each interior pixel across a tiled patch has exactly one owner with zero seams or double-covered edges:

```js
function diamond(height = 16) {
  const points = [];
  for (let y = 0; y < height; y++) {
    const k = Math.min(y, height - 1 - y);
    for (let x = height - 1 - 2 * k; x < height + 1 + 2 * k; x++) {
      points.push({ x, y });
    }
  }
  return points;
}
```

## 3. Three-Quarter Overhead POV, Ellipses & Shadows

- **Perspective caps**: Reason explicitly from the overhead camera POV. Near ends of tubes, bowls, and openings show their rim/opening and wall thickness; far ends facing away show **closed rounded caps**—never copy-paste a hollow opening onto both ends.
- **Plane-aligned ellipses**: Align oval rims, plates, and bowls with their supporting plane, mirror opposite quadrants cleanly, and inspect quadrant joins at 8× for flat runs or L-corners.
- **Layer ordering**: Paint back/bottom tiers before front/top tiers so depth overlap reads effortlessly at 1×.
- **Cast shadows**: Upright round objects (pots, bowls, cups) cast symmetrical shadows straight down beneath their footprint; slanted boxes and angled props cast matching angled footprints. Separate lit top planes, shaded near faces, and contact shadows on distinct layers, and verify both **8×** and **1× / target viewport crops** after every batch.
