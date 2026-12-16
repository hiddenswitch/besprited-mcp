# Drawing props and ground in 2:1 dimetric view

## Build the 2:1 footprint

On the projected 2:1 dimetric grid, step one row up or down for every two pixels across (`|dx| = 2|dy|`). Keep verticals plumb and level rails on a single row. After capturing the open Besprited viewport, place receding 2:1 edges on a visible editable image layer:

```json
{
  "name": "besprited_paint",
  "arguments": {
    "frame": 0,
    "layer": 0,
    "pixels": [
      {"x": 4, "y": 4, "rgba": [33, 33, 92, 255]},
      {"x": 5, "y": 4, "rgba": [33, 33, 92, 255]},
      {"x": 6, "y": 5, "rgba": [33, 33, 92, 255]},
      {"x": 7, "y": 5, "rgba": [33, 33, 92, 255]},
      {"x": 8, "y": 6, "rgba": [33, 33, 92, 255]},
      {"x": 9, "y": 6, "rgba": [33, 33, 92, 255]}
    ]
  }
}
```

With screen `y` increasing downward, each two-pixel run starts at `(x + 2*i, y ± i)`. Build both ground axes explicitly rather than rotating a square rectangle.

## Seamless diamond tiles

For a 32x16 diamond tile, place cell `(i, j)` at `origin + i*(16, 8) + j*(-16, 8)` and subtract elevation from screen `y`. Use half-open spans so each interior pixel across a tiled patch has exactly one owner without seams or double-covered edges:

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

Separate lit top planes, shaded near faces, and contact shadows on distinct layers where available, and verify both 1x and zoomed editor captures after each batch.
