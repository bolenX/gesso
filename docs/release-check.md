# Photoshop check before a release

Every PSD export is checked by Gesso before it's delivered: the artboard count, left-over data, embedded files, layer ids and boxes, and that it looks the same when Gesso opens it again. That can't prove Photoshop will open the file. So open these five by hand before each release.

```bash
pnpm build
node scripts/sample-psds.mjs          # writes out/release-check
```

The script makes them with Gesso's own tools and this computer's fonts, and stops if one fails its check. Pictures to compare with are in `out/release-check/previews`.

| File | Look at |
| --- | --- |
| `1-text.psd` | No missing-font or "text needs updating" message. The coloured last word sits on the headline's baseline. Double-click the headline and press Enter: nothing moves. Paragraph spacing is set in the Paragraph panel, and the capitals are typed as small letters with All Caps on. |
| `2-charts.psd` | Seven artboards. Each chart is one named group. Its shapes have a fill you can change, and its numbers are live text. |
| `3-photos.psd` | Each photo is a smart object: double-click one and it opens. The shade on `cover` is a live gradient. On `framed` one photo is clipped to a shape, one has a live Gaussian Blur smart filter, and one has a vector mask. |
| `4-looks.psd` | The Levels layer opens. The card is see-through with a live drop shadow, the yellow circle is set to Multiply, and the dashed outline is a live stroke. |
| `5-from-template.psd` | Three artboards made from a two-card template. The photo is a smart object and the overlay is a live gradient. |

For every file:

1. It opens without "program error", a repair message or a colour profile question.
2. The Layers panel shows as many artboards as there are pictures in its `previews` folder.
3. It looks like the pictures.
4. Save it as a new PSD from Photoshop, and open that in Gesso with `psd_import`. It has no new warnings.

Write down the Photoshop version. If a file fails, don't release: keep the file, and note the message and what the last working release did with it.
