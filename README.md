# Image → SVG Studio

An advanced image-to-vector converter that runs entirely in your browser. Drop in a PNG, JPG, WebP, GIF or BMP and get a clean, layered SVG. Then recolor, merge or remove any color in the result before you download it.

**Live app:** https://amethesh.github.io/image-to-svg/

Nothing is uploaded. All processing happens locally in a Web Worker.

## Features

### Conversion engine
- **Color quantization:** k-means++ clustering in the perceptual CIELAB color space, from 2 to 64 colors. Flat images with few colors keep their exact palette.
- **Anti-alias cleanup:** finds the thin "in-between" color halos that anti-aliased edges leave behind and folds them back into the real colors.
- **Speckle removal:** merges regions smaller than a set size into their main neighbor.
- **Contour tracing:** traces outer shapes and holes on the pixel-edge grid, so shapes with holes (letters, rings) come out right.
- **Curve fitting:** detects corners, smooths the outline and fits cubic Béziers (Schneider's algorithm). You get smooth curves where the image is smooth and sharp corners where it is sharp.
- **Three path styles:**
  - **Curves:** Bézier curves.
  - **Polygons:** straight lines, simplified with Ramer–Douglas–Peucker. Gives a geometric or low-poly look.
  - **Pixels:** exact pixel outlines, for pixel art.
- **Stacked or cut-out layers:**
  - **Stacked:** shapes overlap, so there are no hairline gaps between colors.
  - **Cut-out:** shapes never overlap.
- **Presets:** Illustration, Logo / Icon, Photo, Poster, Line art (B&W), Geometric and Pixel art.

### Color editing (in the generated SVG)
- **Change any color** with the color picker or by typing a hex code. The preview updates instantly.
- **Remove a color.** That color's area becomes transparent.
- **Remove background** in one click. It detects the dominant border color.
- **Merge** one color into another.
- **Recolor all** with hue shift, saturation, lightness, grayscale, invert, or a single solid color.
- **Click any shape** in the preview to jump to its color. Hover a color to highlight its shapes.
- Edits are carried over when you change settings that recompute the palette.

### Viewing & export
- Vector, Original and drag-to-**Compare** (split) views.
- Outline mode shows the raw paths.
- Transparency grid, white or dark background.
- Zoom with Ctrl/⌘ + scroll.
- **Download SVG**, **Download PNG** (a high-resolution render) or **Copy SVG code**.
- Live statistics: colors, shapes, segments, file size and processing time.
- Load images by drag & drop, paste (Ctrl/⌘+V) or the file picker.
- Dark mode. Settings are remembered between visits.

## Tips

| Image type | Try |
|---|---|
| Logos, icons, flat illustrations | **Logo / Icon** preset, 4–12 colors |
| Photos | **Photo** preset; raise *Denoise* and *Remove speckles* for a cleaner, smaller SVG |
| Scanned drawings, signatures | **Line art (B&W)** preset, then remove the white color for a transparent background |
| Pixel art / sprites | **Pixel art** preset (exact pixel squares) |

- **Smaller files:** fewer colors, a higher *Path precision* value, larger *Remove speckles*, 0–1 coordinate decimals.
- **Thin gaps between colors** (in some viewers): use *Stacked* layering or a small *Gap filler stroke*.

## Run locally

It's a static site with no build step and no dependencies.

```bash
git clone https://github.com/Amethesh/image-to-svg.git
```

```bash
cd image-to-svg && python3 -m http.server 8000
```

Then open http://localhost:8000. Opening `index.html` straight from disk also works; processing then runs on the main thread instead of a Web Worker.

## Project structure

```
index.html        UI markup
css/style.css     Styles (light + dark theme)
js/tracer.js      Vectorization engine (quantize → clean → trace → fit curves)
js/worker.js      Web Worker wrapper around the engine
js/app.js         UI: settings, palette editor, preview, export
```

## Hosting

The site is served by GitHub Pages straight from the repository root. There is no build step: push to the Pages branch and the site updates.

## License

MIT
