import type { TextLayer, TextRun } from "./schema.js";

/** Small capitals are drawn as capitals at this share of the text size, as Photoshop does. */
export const SMALL_CAPS = 0.7;

/** A stretch of text as drawn. `lineSize` is the size its line is spaced by, when it's drawn smaller than that. */
export type DisplayRun = TextRun & { lineSize?: number };

/**
 * The text as it's drawn: All Caps in capitals, Small Caps with its lowercase as smaller capitals.
 * `content` keeps the letters as typed. Undefined when the layer has neither runs nor caps, so its content draws as it is.
 */
export function displayRuns(layer: Pick<TextLayer, "content" | "style" | "runs">): DisplayRun[] | undefined {
  const { style } = layer;
  const runs = layer.runs ?? (style.caps ? [{ text: layer.content }] : undefined);
  if (!runs || (!style.caps && !runs.some((r) => r.caps))) return runs;
  return runs.flatMap((run): DisplayRun[] => {
    const caps = run.caps ?? style.caps ?? "none";
    if (caps === "none") return [run];
    if (caps === "all") return [{ ...run, text: run.text.toUpperCase() }];
    const size = run.size ?? style.size;
    // Letters that have a capital, next to those already as tall as one.
    return (run.text.match(/\p{Ll}+|\P{Ll}+/gu) ?? []).map((piece) => (/^\p{Ll}/u.test(piece) ? { ...run, text: piece.toUpperCase(), size: size * SMALL_CAPS, lineSize: size } : { ...run, text: piece }));
  });
}

/** Photoshop's automatic leading: 120% of the size. */
export const AUTO_LEADING = 1.2;
