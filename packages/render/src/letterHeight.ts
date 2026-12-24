import { createHash } from "node:crypto";
import type { CanvasKit } from "canvaskit-wasm";
import { loadCanvasKit } from "./canvaskit.js";

// Photoshop sets a text box's first baseline by the height of a letter, read from the font's outlines: a
// capital since 2027, a lowercase "d" before. Files it saved measure so to the pixel, across fonts whose
// stored ascents say something else.

const heights = new Map<string, number>();
/** Drawn at this size and read off the pixels: outline bounds only come in steps of 1/64 of the size. */
const SIZE = 1000;

/** The height of a letter in this font as a share of its size: about 0.7 for "H", 0.7 to 0.8 for "d". */
export function letterHeight(ck: CanvasKit, font: Uint8Array, letter: "H" | "d"): number {
  const key = letter + createHash("sha1").update(font).digest("base64");
  const known = heights.get(key);
  if (known !== undefined) return known;
  const height = measure(ck, font, letter) ?? 0.72;
  heights.set(key, height);
  return height;
}

/** The height of a font file's capitals as a share of its size, for placing text by what's seen of it. */
export async function capHeight(font: Uint8Array): Promise<number> {
  return letterHeight(await loadCanvasKit(), font, "H");
}

function measure(ck: CanvasKit, bytes: Uint8Array, letter: string): number | undefined {
  const typeface = ck.Typeface.MakeFreeTypeFaceFromData(bytes.slice().buffer);
  if (!typeface) return undefined;
  const font = new ck.Font(typeface, SIZE);
  font.setHinting(ck.FontHinting.None);
  font.setSubpixel(true);
  const surface = ck.MakeSurface(SIZE * 1.2, SIZE * 1.4);
  try {
    // A font without the letter, such as one of icons or Arabic alone, falls back to its ascent.
    if (!surface || !font.getGlyphIDs(letter)[0]) {
      const ascent = -font.getMetrics().ascent / SIZE;
      return ascent > 0.4 && ascent < 1 ? ascent : undefined;
    }
    const base = SIZE * 1.2;
    const paint = new ck.Paint();
    paint.setAntiAlias(true);
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    canvas.drawText(letter, SIZE * 0.1, base, paint, font);
    paint.delete();
    const [w, h] = [surface.width(), surface.height()];
    const px = canvas.readPixels(0, 0, { width: w, height: h, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB }) as Uint8Array | null;
    if (!px) return undefined;
    for (let y = 0; y < h; y++) {
      let most = 0;
      for (let x = 0; x < w; x++) most = Math.max(most, px[(y * w + x) * 4 + 3]!);
      if (most > 8) return (base - y - 1 + most / 255) / SIZE;
    }
    return undefined;
  } finally {
    surface?.delete();
    font.delete();
    typeface.delete();
  }
}
