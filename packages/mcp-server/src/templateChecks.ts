import { type Doc, type Layer, type TemplateSlot } from "@gesso/core";
import type { AssetLoader, Box, TextFit } from "@gesso/render";
import type { Issue } from "./preflight.js";
import { place } from "./templateUse.js";
import { find, intersect, measureBoard, shownBox, slotKind, slotLayers, type Measured } from "./templates.js";

// What preflight adds for a document made from a template: its locked places, its sizes, and text kept off the
// photo's subjects. Subjects given by hand are checked in any document.

export type Subject = Box & { name?: string };

/** Within a pixel is where it should be. */
const NEAR = 1;

export async function placeIssues(doc: Doc, artboardId: string, loader: AssetLoader, subjects: Subject[]): Promise<Issue[]> {
  const artboard = doc.artboards.find((a) => a.id === artboardId)!;
  const card = doc.template && artboard.card !== undefined ? doc.template.profile.cards[artboard.card] : undefined;
  if (!card && !subjects.length) return [];
  const issues: Issue[] = [];
  const add = (layer: string, severity: Issue["severity"], issue: string) => issues.push({ layer, severity, issue });
  const measured = await measureBoard(doc, artboardId, loader);
  const { fits, placed } = measured;
  if (!card) {
    for (const fit of fits.values()) if (seen(measured, fit.layer)) for (const issue of touching(fit, subjects)) add(fit.layer, "warning", `${issue}. Move the text, or crop the photo so the subject is elsewhere`);
    return issues;
  }

  const { profile, name: template } = doc.template!;
  const { rules } = profile;
  /** The layer that fills each slot now. */
  const filled = new Map<string, Layer>();
  for (const { layer } of placed.values()) if (layer.meta?.slot !== undefined && card.slots[layer.meta.slot]) filled.set(layer.meta.slot, layer);
  const original = (layer: Layer) => find(artboard.layers, layer.id)!;

  for (const [name, slot] of Object.entries(card.slots)) {
    const layer = filled.get(name);
    if (!layer) {
      const loose = slotLayers(name, slot).find((id) => placed.has(id));
      if (loose) add(loose, "info", `isn't tied to the template's "${name}" slot any more, so its place and size aren't checked`);
      continue;
    }
    const fit = fits.get(layer.id);
    if (layer.type === "text" && fit) {
      if (slot.locked) for (const issue of offPlace(original(layer), fit, slot, filled)) add(layer.id, "error", `${issue}. The template "${template}" locks "${name}" ${place(slot)}; put it back there`);
      if (slot.size !== undefined && Math.abs(fit.size - slot.size) > 0.1) add(layer.id, "warning", `text is ${fit.size} px, and the template's "${name}" is ${slot.size} px. Shorten the words or ask the user before changing the size`);
      if (rules?.bodyMax !== undefined && (slot.role ?? layer.meta?.role) === "body" && fit.size > rules.bodyMax) add(layer.id, "warning", `body text is ${fit.size} px, over the template's largest, ${rules.bodyMax} px`);
    } else if (slot.locked && slot.frame) {
      const now = layer.type === "group" ? placed.get(layer.id)!.box : photoBox(measured, layer);
      if (now && far(now, slot.frame)) add(layer.id, "error", `is at ${size(now)}. The template "${template}" locks "${name}" ${place(slot)}; put it back there`);
    }
    if (slotKind(slot, [layer]) === "photo" && slot.keepClear?.length) {
      const box = placed.get(layer.id)!.box;
      const own = (layer.meta?.subjects ?? []).map((s) => ({ name: s.name ?? "subject", x: box.x + s.x * box.w, y: box.y + s.y * box.h, w: s.w * box.w, h: s.h * box.h }));
      const all = [...own, ...subjects];
      if (!all.length) add(layer.id, "info", `the template keeps ${slot.keepClear.map((s) => `"${s}"`).join(" and ")} clear of this photo's subjects, but none are marked. Look at the photo and pass "subjects" (a face, a product) to canvas_inspect, in artboard px`);
      for (const other of slot.keepClear) {
        const text = filled.get(other);
        for (const issue of text && fits.has(text.id) ? touching(fits.get(text.id)!, all) : []) add(text!.id, "error", `${issue}, which the template keeps clear. Crop "${name}" to another focus or use another photo`);
      }
    }
  }

  // Icon labels keep one size on every card, those a chart drew included.
  if (rules?.iconLabel !== undefined) {
    for (const { layer } of placed.values()) {
      const fit = fits.get(layer.id);
      if (fit && layer.meta?.tags?.includes("icon-label") && Math.abs(fit.size - rules.iconLabel) > 0.1) add(layer.id, "warning", `icon label is ${fit.size} px, and the template's are ${rules.iconLabel} px`);
    }
  }

  // Longer words than the template had can run into the next slot.
  const slots = [...filled.values()].filter((l) => fits.has(l.id) || l.type === "group");
  const inks = (l: Layer): Box[] => (fits.has(l.id) ? fits.get(l.id)!.lines.flatMap((line) => (line.ink ? [line.ink] : [])) : l.type === "group" ? partBoxes(l, measured) : []);
  slots.forEach((a, i) => {
    for (const b of slots.slice(i + 1)) {
      const joined = card.slots[a.meta!.slot!]?.after === b.meta!.slot || card.slots[b.meta!.slot!]?.after === a.meta!.slot;
      if (!joined && inks(a).some((x) => inks(b).some((y) => overlaps(x, y)))) add(b.id, "warning", `"${b.meta!.slot}" and "${a.meta!.slot}" run into each other. Shorten the words, or move the one that isn't locked`);
    }
  });
  return issues;
}

const seen = ({ placed }: Measured, id: string) => {
  for (let at = placed.get(id); at; at = at.parent ? placed.get(at.parent) : undefined) if (at.layer.visible === false || at.layer.opacity === 0) return false;
  return true;
};

const overlaps = (a: Box, b: Box) => {
  const both = intersect(a, b);
  return !!both && both.w > 2 && both.h > 2;
};

/** What a chart covers: its parts, without the empty room in its frame. */
const partBoxes = (group: Layer, { placed, fits }: Measured): Box[] =>
  group.type !== "group" ? [] : group.children.flatMap((c) => (c.type === "group" ? partBoxes(c, { placed, fits } as Measured) : fits.has(c.id) ? fits.get(c.id)!.lines.flatMap((l) => (l.ink ? [l.ink] : [])) : [placed.get(c.id)!.box]));

function touching(fit: TextFit, subjects: Subject[]): string[] {
  return subjects.flatMap((s) => {
    const line = fit.lines.find((l) => l.ink && overlaps(l.ink, s));
    return line ? [`"${line.text.trim()}" runs over the ${s.name ?? "subject"} at ${size(s)}`] : [];
  });
}

const size = (b: Box) => `${Math.round(b.x)},${Math.round(b.y)}, ${Math.round(b.w)}×${Math.round(b.h)}`;
const far = (a: Box, b: Box) => (["x", "y", "w", "h"] as const).some((k) => Math.abs(a[k] - b[k]) > NEAR);

function offPlace(layer: Layer, fit: TextFit, slot: TemplateSlot, filled: Map<string, Layer>): string[] {
  if (slot.after !== undefined) {
    const target = filled.get(slot.after)?.id;
    if (!layer.after || layer.after.layer !== target) return [`doesn't follow "${slot.after}" any more`];
    return Math.abs((layer.after.gap ?? 0) - (slot.gap ?? 0)) > NEAR ? [`is ${layer.after.gap ?? 0} px after "${slot.after}"`] : [];
  }
  if (!fit.box || fit.capTop === undefined) return ["is turned or flipped"];
  const off = [slot.x !== undefined && Math.abs(fit.box.x - slot.x) > NEAR, slot.capTop !== undefined && Math.abs(fit.capTop - slot.capTop) > NEAR];
  return off.some(Boolean) ? [`is at x ${fit.box.x} and capTop ${fit.capTop}`] : [];
}

/** Where a photo shows; a mask's group or a frame made for it counts. */
function photoBox(measured: Measured, layer: Layer): Box | undefined {
  const at = measured.placed.get(layer.id)!;
  const parent = at.parent ? measured.placed.get(at.parent) : undefined;
  const shown = shownBox(measured, layer.id);
  return shown && parent?.layer.mask ? intersect(shown, parent.box) : shown;
}
