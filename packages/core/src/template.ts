import type { Doc, Layer, TemplateSlot } from "./schema.js";

// The slots of a document made from a template: which layers fill them, and which can't be moved.

/** The slot a layer fills, when its artboard is a card of the template. */
export function slotOf(doc: Doc, artboardId: string, layer: Layer): (TemplateSlot & { name: string }) | undefined {
  const name = layer.meta?.slot;
  const card = doc.artboards.find((a) => a.id === artboardId)?.card;
  const slot = name !== undefined && card !== undefined ? doc.template?.profile.cards[card]?.slots[name] : undefined;
  return slot && { ...slot, name: name! };
}

/** The fields that place a layer. Alignment moves lines within their box. */
const PLACES = /^(frame|after|rotation|flip|skew|quad|warp|box|path|style\.align)(\.|$)/;

/** Why a field of a layer can't be set: it would move a slot the template locks, there or in the group. */
export function slotLock(doc: Doc, artboardId: string, layer: Layer, path: string): string | undefined {
  if (!doc.template || !PLACES.test(path)) return undefined;
  const found = lockedIn(doc, artboardId, layer);
  if (!found) return undefined;
  const { slot, id } = found;
  const at = slot.after !== undefined ? `${slot.gap ?? 0} px after "${slot.after}"` : slot.frame ? `at ${slot.frame.x},${slot.frame.y}, ${slot.frame.w}×${slot.frame.h}` : `at x ${slot.x ?? "?"} and capTop ${slot.capTop ?? "?"}`;
  const who = id === layer.id ? `layer "${id}" is` : `group "${layer.id}" holds "${id}",`;
  return `${who} the "${slot.name}" slot of the template "${doc.template.name}", which locks it ${at}, so it can't be moved. Change its words or its looks instead. If the user wants it somewhere else in every design, change the template with template_save; only in this one, set "meta.slot" of "${id}" to null first`;
}

function lockedIn(doc: Doc, artboardId: string, layer: Layer): { slot: TemplateSlot & { name: string }; id: string } | undefined {
  const slot = slotOf(doc, artboardId, layer);
  if (slot?.locked) return { slot, id: layer.id };
  if (layer.type === "group") {
    for (const child of layer.children) {
      const inside = lockedIn(doc, artboardId, child);
      if (inside) return inside;
    }
  }
  return undefined;
}
