import { checkCopy, type CardCopy, type CopyReport, type Doc } from "@gesso/core";
import { textFit, type AssetLoader } from "@gesso/render";
import { z } from "zod";

// The approved copy against the text a document shows, for copy_check and canvas_export.

const Card = z.union([z.string(), z.array(z.string())]);
export const Copy = z.union([z.record(Card), z.array(Card)]);
export const Exceptions = z
  .array(z.object({ name: z.string().min(1).describe('What was agreed, e.g. "no comma after a year shown alone"'), approved: z.string().describe('The words in the copy, e.g. "2026,"; "" for text that isn\'t in the copy and may be there (a page number)'), shown: z.string().describe('The words on the card, e.g. "2026"; "" when they may be left off'), card: z.string().optional().describe("Only on this card (artboard id or name)") }))
  .max(50);

export const COPY_HELP = 'The approved copy, one entry per card: { "<artboard id or name>": "text" or ["headline", "body", "source"] }, or a list in artboard order. Paste it exactly as approved';

export async function compareCopy(doc: Doc, copy: z.infer<typeof Copy>, exceptions: z.infer<typeof Exceptions> | undefined, loader: AssetLoader): Promise<CopyReport> {
  const unseen: Record<string, Record<string, string>> = {};
  for (const { id, frame } of doc.artboards) {
    for (const { layer, ink } of await textFit(doc, id, { loader })) {
      if (!ink || (ink.x < frame.w && ink.y < frame.h && ink.x + ink.w > 0 && ink.y + ink.h > 0)) continue;
      (unseen[id] ??= {})[layer] = "it's outside the artboard";
    }
  }
  return checkCopy(doc, copy, { unseen, ...(exceptions ? { exceptions } : {}) });
}

export const NEXT = "fix the text with canvas_patch (replace-text, or set content; visible: true for hidden text) and check again. If the user agreed to a difference, pass it in exceptions, with a name that says what was agreed.";

/** What differs, one line each, for a refusal. */
export function copyProblems({ cards, withoutCopy }: CopyReport): string[] {
  const quote = (text: string) => JSON.stringify(text.length > 80 ? `${text.slice(0, 77)}…` : text);
  const lines = (card: CardCopy) => [
    ...card.changed.map((c) => `"${c.layers.join('", "')}" ${c.differences.map((d) => (!d.shown ? `leaves out ${quote(d.approved)}` : !d.approved ? `adds ${quote(d.shown)}` : `says ${quote(d.shown)} instead of ${quote(d.approved)}`)).join(", ")}${c.hint ? ` (${c.hint})` : ""}`),
    ...card.missing.map((text) => `${quote(text)} is missing`),
    ...card.added.map((a) => `"${a.layer}" says ${quote(a.text)}, which isn't in the copy`),
    ...card.hidden.filter((h) => h.approved).map((h) => `"${h.layer}", ${quote(h.text)}, can't be seen: ${h.why}`),
  ];
  return [...cards.filter((c) => !c.ok).map((c) => `${c.card}${c.name ? ` (${c.name})` : ""}: ${lines(c).join("; ")}`), ...(withoutCopy ?? []).map((id) => `${id}: no approved copy was given for it (use [] for a card without text)`)];
}
