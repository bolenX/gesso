import type { Doc, Layer } from "./schema.js";

// One answer to "which font is this?", shared by rendering, PSD, SVG and PDF output, so a font
// named in any of its usual ways is the same font everywhere.

/** The names a font face goes by. */
export type FontNames = {
  /** The name the document gave it (its asset's `family`). Matched exactly and first, so saved documents keep their fonts. */
  alias?: string | undefined;
  /** Family as apps group it, e.g. "Inter". */
  family?: string | undefined;
  /** Style within the family, e.g. "Bold Italic". */
  style?: string | undefined;
  /** Full name, unique per face, e.g. "Inter Bold Italic". */
  fullName?: string | undefined;
  postscriptName?: string | undefined;
  /** usWeightClass: 400 regular, 700 bold. */
  weight?: number | undefined;
  italic?: boolean | undefined;
  /** usWidthClass: 5 normal, less is condensed, more is expanded. */
  width?: number | undefined;
};

/** How a name matched: "alias" is the document's own name for the font; the rest come from the font file. */
export type FontMatch<T> = { face: T; by: "alias" | "postscript" | "full-name" | "style" | "weight" };

/** Names compare without case, spaces or hyphens. */
const key = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s\-‐‑–]+/g, "");
const same = (name: string | undefined, k: string) => name !== undefined && key(name) === k;

/**
 * The face a name means: the document's own name for it, then its PostScript name, full name, family plus
 * style, and family plus the nearest weight. A name that is also the family's (a regular face is often just
 * called "Arial") goes by weight when a weight is given, so "Arial" at 700 is Arial Bold.
 */
export function matchFont<T extends FontNames>(faces: readonly T[], name: string, weight?: number, italic = false): FontMatch<T> | undefined {
  const k = key(name);
  if (!k) return undefined;
  const aliased = faces.filter((f) => f.alias === name);
  if (aliased.length) return { face: nearest(aliased, weight ?? 400, italic), by: "alias" };
  const family = faces.filter((f) => same(f.family, k));
  const named = (by: FontMatch<T>["by"], test: (f: T) => boolean): FontMatch<T> | undefined => {
    const face = faces.find(test);
    return face && { face, by };
  };
  const match =
    named("postscript", (f) => same(f.postscriptName, k)) ??
    named("full-name", (f) => same(f.fullName, k)) ??
    named("style", (f) => f.family !== undefined && f.style !== undefined && key(f.family + f.style) === k);
  const asked = (weight !== undefined && match?.face.weight !== weight) || (italic && !match?.face.italic);
  if (match && !(asked && family.includes(match.face))) return match;
  if (family.length) return { face: nearest(family, weight ?? 400, italic), by: "weight" };
  return match;
}

/** The face a font name means, or undefined when none of the faces goes by it. */
export function resolveFont<T extends FontNames>(faces: readonly T[], name: string, weight?: number, italic = false): T | undefined {
  return matchFont(faces, name, weight, italic)?.face;
}

/** The best face for a weight and slant, by CSS's font matching rules (the renderer's own): width, then slant, then weight. */
function nearest<T extends FontNames>(faces: readonly T[], weight: number, italic: boolean): T {
  const score = (f: T) => {
    const w = f.weight ?? 400;
    const width = f.width ?? 5;
    const byWidth = width <= 5 ? 5 + width : 10 - width;
    const bySlant = (f.italic ?? false) === italic ? 1 : 0;
    let byWeight: number;
    if (w === weight) byWeight = 1000;
    else if (weight < 400) byWeight = w <= weight ? 1000 - weight + w : 1000 - w;
    else if (weight <= 500) byWeight = w >= weight && w <= 500 ? 1000 + weight - w : w <= weight ? 500 + w : 1000 - w;
    else byWeight = w > weight ? 1000 + weight - w : w;
    return (byWidth * 2 + bySlant) * 2000 + byWeight;
  };
  return faces.reduce((best, f) => (score(f) > score(best) ? f : best));
}

/** Full names of the fonts whose names look most like this one, best first; none when nothing is close. */
export function closestFonts(faces: readonly FontNames[], name: string, limit = 3): string[] {
  const want = pairs(key(name));
  const best = new Map<string, number>();
  for (const f of faces) {
    const label = f.fullName ?? f.alias ?? f.postscriptName ?? f.family;
    if (!label) continue;
    const score = Math.max(...[f.fullName, f.postscriptName, f.alias, f.family].map((n) => (n ? likeness(want, pairs(key(n))) : 0)));
    if (score >= 0.4) best.set(label, Math.max(score, best.get(label) ?? 0));
  }
  return [...best].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([label]) => label);
}

const pairs = (s: string) => Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2));

/** Share of letter pairs two names have in common, 0..1 (Dice's coefficient). */
function likeness(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const left = [...b];
  let common = 0;
  for (const p of a) {
    const i = left.indexOf(p);
    if (i >= 0) {
      left.splice(i, 1);
      common++;
    }
  }
  return (2 * common) / (a.length + b.length);
}

/** A font the document asks for, and the text layers asking. */
export type FontUse = { font: string; weight?: number; layers: string[] };

/** Every font and weight the document's text asks for, in reading order: styles and runs, groups and placed symbols included. */
export function fontsUsed(doc: Pick<Doc, "artboards" | "symbols">, options: { visibleOnly?: boolean } = {}): FontUse[] {
  const uses = new Map<string, FontUse>();
  const seen = new Set<string>();
  const add = (font: string, weight: number | undefined, layer: string) => {
    const id = `${font}\n${weight ?? ""}`;
    const use = uses.get(id) ?? uses.set(id, { font, ...(weight !== undefined ? { weight } : {}), layers: [] }).get(id)!;
    if (!use.layers.includes(layer)) use.layers.push(layer);
  };
  const visit = (layers: readonly Layer[]) => {
    for (const layer of layers) {
      if (options.visibleOnly && layer.visible === false) continue;
      if (layer.type === "group") visit(layer.children);
      else if (layer.type === "smart") {
        const symbol = doc.symbols?.[layer.symbol];
        if (symbol && !seen.has(layer.symbol)) {
          seen.add(layer.symbol);
          visit(symbol.layers);
        }
      } else if (layer.type === "text") {
        for (const run of layer.runs ?? [{ text: layer.content, font: undefined, weight: undefined }]) add(run.font ?? layer.style.font, run.weight ?? layer.style.weight, layer.id);
      }
    }
  };
  for (const artboard of doc.artboards) visit(artboard.layers);
  return [...uses.values()];
}
