# Drawing from references in Besprited

## Decide what to keep

Inspect the supplied reference image and the current sprite together. Pick the cues that make the subject recognizable at target display size. Use the reference for pose and proportions, the existing asset for pixel pitch, palette and outline, and the author's brief to decide what may change.

Preserve a clean master. Inspect the editable `.ase`/`.aseprite` source for dimensions, visible groups, masks, slices, pivot, palette and frame timing. Measure a matching sprite's bounds, proportions, outline and smallest readable feature. Mark boxes and anchors such as soles and grips before drawing.

## Draw and diagnose

- For a new sprite, follow Derek Yu's [Pixel Art Tutorial: Basics](https://www.derekyu.com/makegames/pixelart.html). Choose the [small sprite approach](https://www.derekyu.com/makegames/pixelart.html#small_sprite) when every pixel counts: block in a readable silhouette and separate touching shapes with gaps or contrasting values. On [larger sprites](https://www.derekyu.com/makegames/pixelart.html#big_sprite), sketch the pose, then [clean the contour](https://www.derekyu.com/makegames/pixelart.html#jaggies) by following stair-step lengths around curves and fixing abrupt bumps.
- For a correction, follow Yu's [Pixel Art: Common Mistakes](https://www.derekyu.com/makegames/pixelart2.html). If details disappear, merge near-identical shades and increase contrast at the focal point. If the form looks inflated (pillow-shaded), replace concentric shading with light and shadow on distinct planes.

## Work on the native grid

Use a hard 1x1 pencil with opaque ink or a clean erase (`[0, 0, 0, 0]`). In live Besprited MCP, express marks as individual source pixels in a transactional `besprited_paint` batch. Each batch of 1–4,096 source pixels joins a single native undo step (`besprited_undo` / `besprited_redo`) and saves the layered `.aseprite` document before returning the actual SDL viewport PNG.

```json
{
  "name": "besprited_capture",
  "arguments": {}
}
```

```json
{
  "name": "besprited_paint",
  "arguments": {
    "frame": 0,
    "layer": 0,
    "pixels": [
      {"x": 8, "y": 6, "rgba": [255, 230, 153, 255]},
      {"x": 9, "y": 6, "rgba": [255, 230, 153, 255]},
      {"x": 8, "y": 7, "rgba": [213, 155, 64, 255]}
    ]
  }
}
```

If a batch misplaces a feature or muddies a silhouette, revert it cleanly in one atomic step with `besprited_undo` (`{"steps": 1}`) rather than painting guesswork over damaged cels, inspect the restored capture, and place the corrected batch.
