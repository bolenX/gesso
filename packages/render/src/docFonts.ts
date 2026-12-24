import { closestFonts, fontsUsed, matchFont, type Asset, type Doc, type FontNames, type FontUse } from "@gesso/core";
import { defaultAssetLoader, loadAsset, type AssetLoader } from "./assets.js";
import { extractFace, readFontFaces } from "./fonts.js";

// The fonts a document carries, read from their files, and which one a text style means. Rendering
// and every export go through fontFor, so they can't disagree about a font.

/** A font asset with the names its file gives, ready to draw or embed. */
export type LoadedFont = FontNames & {
  id: string;
  asset: Asset;
  /** One face as a standalone font file. */
  bytes: Uint8Array;
  /** A name no other font in the document has, for formats that refer to fonts by name (SVG, PDF). */
  label: string;
};

export type LoadedFonts = {
  fonts: LoadedFont[];
  /** Font assets whose file couldn't be read, and why. */
  failed: Array<{ id: string; family: string; message: string }>;
};

/** The document's font assets, in order, with the names their files give. A font that can't be read is reported, not thrown. */
export async function loadFonts(doc: Pick<Doc, "assets">, loader: AssetLoader = defaultAssetLoader()): Promise<LoadedFonts> {
  const fonts: LoadedFont[] = [];
  const failed: LoadedFonts["failed"] = [];
  const labels = new Set<string>();
  for (const [id, asset] of Object.entries(doc.assets)) {
    if (asset.kind !== "font") continue;
    if (!asset.family) throw new Error(`Font asset ${asset.uri} needs a "family"`);
    try {
      const bytes = extractFace(await loadAsset(loader, id, asset), asset.face ?? 0);
      const [names] = await readFontFaces(async (offset, length) => bytes.subarray(offset, offset + length)).catch(() => []);
      const label = [asset.family, names?.fullName, `${asset.family} (${id})`].find((n) => n && !labels.has(n))!;
      labels.add(label);
      fonts.push({ ...names, alias: asset.family, id, asset, bytes, label });
    } catch (err) {
      failed.push({ id, family: asset.family, message: (err as Error).message });
    }
  }
  return { fonts, failed };
}

/** The font a text style means, and how it's drawn. */
export type FontChoice = {
  font: LoadedFont;
  /** True when the style used the document's own name for the font, which keeps its own weight rules. */
  own: boolean;
  /** The weight to draw at. */
  weight: number;
  /** The renderer thickens the letters, because the weight asked for is much heavier than the font (Photoshop's Faux Bold). */
  fauxBold: boolean;
  /** The family's real bold, when the document has it and the style's name and weight gave a thickened regular instead. */
  realBold?: LoadedFont;
};

export function fontFor(fonts: readonly LoadedFont[], name: string, weight?: number): FontChoice | undefined {
  const match = matchFont(fonts, name, weight);
  if (!match) return undefined;
  const { face } = match;
  const real = face.weight ?? 400;
  if (match.by !== "alias") return { font: face, own: false, weight: real, fauxBold: false };
  const asked = weight ?? 400;
  const fauxBold = asked >= 600 && asked - real >= 200;
  // Saved documents drew it thickened, so it stays that way; the renderer says there's a real one.
  const realBold = fauxBold && face.family ? fonts.find((f) => f.family === face.family && f.italic === face.italic && Math.abs((f.weight ?? 400) - asked) < 200) : undefined;
  return { font: face, own: true, weight: asked, fauxBold, ...(realBold ? { realBold } : {}) };
}

/** The name Photoshop finds the font by: the asset's, else the one in the font file. */
export const postscriptName = (font: LoadedFont | undefined, fallback: string): string => font?.asset.postscriptName ?? font?.postscriptName ?? fallback.replace(/\s+/g, "");

/** A font the document's text asks for that nothing in it provides. */
export type MissingFont = FontUse & {
  /** The document's own fonts with the most similar names, best first. */
  closest: string[];
  /** Set when the document has the font but its file can't be read. */
  file?: string;
};

/** The fonts the document's text asks for but doesn't have; that text draws in another font. */
export async function missingFonts(doc: Doc, options: { loader?: AssetLoader; visibleOnly?: boolean } = {}): Promise<MissingFont[]> {
  const uses = fontsUsed(doc, options);
  if (!uses.length) return [];
  const { fonts, failed } = await loadFonts(doc, options.loader);
  return uses
    .filter((use) => !matchFont(fonts, use.font, use.weight))
    .map((use) => {
      const file = matchFont(failed.map((f) => ({ alias: f.family, fullName: f.family, message: f.message })), use.font)?.face.message;
      return { ...use, closest: closestFonts(fonts, use.font), ...(file ? { file } : {}) };
    });
}
