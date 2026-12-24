import { closestFonts, matchFont, type Asset } from "@gesso/core";
import { fontUri, scanFonts, systemFontDirs, type InstalledFont, type MissingFont } from "@gesso/render";

// The fonts an agent can reach: the workspace's own, read afresh every time so a font just uploaded
// is there at once, and the computer's, scanned once because those folders are large and rarely change.

export type FontShelf = ReturnType<typeof fontShelf>;

export function fontShelf({ baseDir, confined = false, uploadUrl }: { baseDir: string; confined?: boolean; uploadUrl?: string | undefined }) {
  let system: Promise<InstalledFont[]> | undefined;

  /** Every face once; a workspace copy stands in for the same face installed on the computer. */
  const installed = async (): Promise<InstalledFont[]> => {
    const [own, shared] = await Promise.all([scanFonts([baseDir], 2), (system ??= scanFonts(systemFontDirs()))]);
    const seen = new Set<string>();
    return [...own, ...shared].filter((f) => {
      const id = (f.postscriptName ?? `${f.family} ${f.style}`).toLowerCase();
      return !seen.has(id) && seen.add(id);
    });
  };

  /** The entry for doc.assets that adds this font. */
  const asset = (f: InstalledFont): Asset => ({
    uri: fontUri(f.path, baseDir, confined),
    kind: "font",
    family: f.fullName,
    ...(f.postscriptName ? { postscriptName: f.postscriptName } : {}),
    ...(f.face ? { face: f.face } : {}),
  });

  const describe = (f: InstalledFont) => ({ family: f.family, style: f.style, weight: f.weight, ...(f.italic ? { italic: true } : {}), asset: asset(f) });

  /** How the user adds a font that isn't here. */
  const howToAdd = uploadUrl ? `ask the user to upload the font file at ${uploadUrl}, then call font_list again` : `put the font file (.ttf or .otf) in the Gesso folder (${baseDir}), then call font_list again`;

  /** Each name looked up on its own: the font it means, or the closest there are and how to add it. */
  const lookUp = async (names: string[]) => {
    const all = await installed();
    return names.map((name) => {
      const match = matchFont(all, name);
      return match ? { name, found: true, ...describe(match.face) } : { name, found: false, closest: closestFonts(all, name), next: howToAdd[0]!.toUpperCase() + howToAdd.slice(1) };
    });
  };

  /** A line per missing font: which text needs it, and where to get it or what's closest. */
  const explain = async (missing: MissingFont[]): Promise<string[]> => {
    const all = await installed();
    return missing.map(({ font, weight, layers, closest, file }) => {
      const here = matchFont(all, font, weight);
      const near = [...new Set([...closest, ...closestFonts(all, font)])].slice(0, 3);
      const advice = here
        ? `it's available: add ${JSON.stringify(asset(here.face))} to the document's assets with canvas_patch ({ "op": "asset", "id", "asset" })`
        : near.length
          ? `closest: ${near.map((n) => `"${n}"`).join(", ")}`
          : "nothing similar is available";
      return `"${font}"${weight ? ` (weight ${weight})` : ""}, used by ${layers.join(", ")}: ${file ? `${file} ` : ""}${advice}`;
    });
  };

  return { installed, asset, describe, lookUp, explain, howToAdd };
}
