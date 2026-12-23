import { applyOps, Doc, docIssues, layerIds, semanticErrors, TextRun, type Artboard, type GroupLayer, type Layer, type Op, type ShapeLayer, type SmartLayer, type TemplateCard, type TemplateProfile, type TemplateSlot, type TextLayer } from "@gesso/core";
import { renderArtboard, type AssetLoader, type Box } from "@gesso/render";
import { z } from "zod";
import { importAsset } from "./import.js";
import { buildOps, type Recipe, type RecipeSources } from "./recipes.js";
import { COVERING, intersect, find, measureBoard, prune, shownBox, slotKind, slotLayers, type Measured, type Template } from "./templates.js";

// template_use: a new document from a template's cards, each slot filled with the content given for it. Text keeps
// the template's look and place, photos become smart objects, and charts are drawn by a skill's recipe.

const Subject = z.object({ name: z.string().optional(), x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().positive().max(1), h: z.number().positive().max(1) }).strict();
const Gradient = z.object({ color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), from: z.enum(["top", "bottom", "left", "right"]).optional(), strength: z.number().min(0).max(1).optional(), size: z.number().min(0.05).max(1).optional() }).strict();
const TextValue = z.object({ text: z.string(), runs: z.array(TextRun).min(1).optional(), size: z.number().positive().optional(), x: z.number().optional(), capTop: z.number().optional(), gap: z.number().optional() }).strict();
const PhotoValue = z.object({ source: z.string(), focus: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]).optional(), gradient: z.union([z.boolean(), Gradient]).optional(), subjects: z.array(Subject).optional() }).strict();
const ChartValue = z.object({ skill: z.string().optional(), recipe: z.string(), params: z.record(z.unknown()).default({}) }).strict();

export const Content = z.object({
  cards: z
    .array(
      z.object({
        card: z.string().describe("Which of the template's cards"),
        name: z.string().optional().describe("The new artboard's name; the card's own when left out"),
        slots: z.record(z.union([z.string(), z.null(), z.record(z.unknown())])).describe("What fills each slot, by its name"),
      }),
    )
    .min(1)
    .max(50),
});
export type Content = z.infer<typeof Content>;

export const CONTENT_HELP =
  'The new design\'s cards, in order; a card can be used again or left out. Every slot of each card needs a value. ' +
  'Text: "the words" (\\n for a line break), or { "text", "runs" for mixed styling, "size" }, and "x", "capTop" or "gap" where the slot isn\'t locked. ' +
  'Photo: a path or URL, or { "source", "focus": [0..1, 0..1] the point the crop keeps, "gradient": true or { "color", "from": "top"|"bottom"|"left"|"right", "strength": 0..1, "size": 0..1 } for a live shade under the text, unless the card has one already, "subjects": [{ "name", "x", "y", "w", "h" }] faces and products as fractions of the photo, which text must stay clear of }. ' +
  'Chart: { "recipe": "ring", "params": { … } } from the infographics skill (or another with "skill"); its place, colours and fonts come from the template; for more room give x, y, w and h too, unless the slot is locked. ' +
  "null leaves a slot out; { \"keep\": true } keeps what the template has there.";

export type UseOptions = {
  id: string;
  content: Content;
  baseDir: string;
  loader: AssetLoader;
  confined?: boolean;
  uploadUrl?: string | undefined;
  recipe: (skill: string, recipe: string) => Recipe;
  sources: RecipeSources;
};

export type Used = {
  doc: Doc;
  warnings: string[];
  /** Text of the template's own that's still there, because no slot holds it. */
  fixedText: Array<{ card: string; layer: string; text: string }>;
};

/** Where the work on one card stands. */
type Card = { key: string; card: TemplateCard; artboard: Artboard; doc: Doc; before: Measured; warnings: string[]; content: Content["cards"][number] };

export async function useTemplate(template: Template, options: UseOptions): Promise<Used> {
  const { profile } = template;
  checkContent(profile, options.content);
  const doc: Doc = { ...structuredClone(template.doc), id: options.id, revision: 0, artboards: [], template: { name: profile.name, profile } };
  const warnings: string[] = [];
  const fixedText: Used["fixedText"] = [];
  const gap = profile.rules?.artboardGap ?? 100;
  let x = 0;
  for (const [i, content] of options.content.cards.entries()) {
    const card = profile.cards[content.card]!;
    const { preset, ...source } = structuredClone(template.doc.artboards.find((a) => a.id === card.artboard)!);
    const artboard: Artboard = { ...source, id: `card-${i + 1}`, name: content.name ?? content.card, card: content.card, frame: { ...source.frame, x, y: 0 }, ...(preset ? { preset } : {}) };
    x += artboard.frame.w + gap;
    doc.artboards.push(artboard);
    const work: Card = { key: content.card, card, artboard, doc, before: await measureBoard(template.doc, card.artboard, options.loader), warnings, content };
    await fillCard(work, options);
    const own = new Set(layerIds(artboard.layers));
    for (const [id, { layer, parent }] of work.before.placed) {
      const slotted = Object.entries(card.slots).some(([name, slot]) => slotLayers(name, slot).some((s) => s === id || s === parent));
      if (own.has(id) && layer.type === "text" && layer.visible !== false && !slotted) fixedText.push({ card: artboard.id, layer: id, text: layer.content });
    }
  }
  const parsed = Doc.safeParse(prune(doc));
  if (!parsed.success) throw new Error(`That content doesn't make a valid document: ${(docIssues(prune(doc)).length ? docIssues(prune(doc)) : parsed.error.issues.map((e) => `${e.path.join(".")}: ${e.message}`)).slice(0, 10).join("; ")}. Next: fix it and call template_use again.`);
  const errors = semanticErrors(parsed.data);
  if (errors.length) throw new Error(`That content doesn't make a valid document: ${errors.join("; ")}. Next: fix it and call template_use again.`);
  return { doc: parsed.data, warnings, fixedText };
}

/** Every problem with the content at once, before anything is made. */
function checkContent(profile: TemplateProfile, content: Content): void {
  const problems: string[] = [];
  content.cards.forEach(({ card: key, slots }, i) => {
    const at = `cards[${i}]`;
    const card = profile.cards[key];
    if (!card) {
      problems.push(`${at}: the template has no card "${key}". Its cards: ${Object.keys(profile.cards).join(", ")}`);
      return;
    }
    const names = Object.keys(card.slots);
    const unknown = Object.keys(slots).filter((s) => !card.slots[s]);
    if (unknown.length) problems.push(`${at}: "${key}" has no slot "${unknown.join('", "')}". Its slots: ${names.join(", ")}`);
    const missing = names.filter((s) => !(s in slots));
    if (missing.length) problems.push(`${at}: nothing given for "${missing.join('", "')}". Give the content, null to leave the slot out, or { "keep": true } to keep what the template has there`);
    for (const [name, slot] of Object.entries(card.slots)) {
      const value = slots[name];
      if (value === undefined) continue;
      if (value === null) {
        for (const [other, o] of Object.entries(card.slots)) if (o.after === name && slots[other] !== null && slots[other] !== undefined) problems.push(`${at}.${other} follows "${name}", which is left out. Leave out "${other}" too, or give "${name}" its words`);
        continue;
      }
      if (typeof value === "object" && value.keep === true) continue;
      const kind = slot.kind ?? "text";
      const shape = kind === "text" ? TextValue : kind === "photo" ? PhotoValue : ChartValue;
      const parsed = shape.safeParse(typeof value === "string" ? (kind === "text" ? { text: value } : kind === "photo" ? { source: value } : value) : value);
      if (!parsed.success) {
        problems.push(`${at}.${name} is a ${kind} slot: ${parsed.error.issues.slice(0, 3).map((e) => `${e.path.length ? `${e.path.join(".")}: ` : ""}${e.message}`).join("; ")}. ${kind === "chart" ? 'Give { "recipe", "params" }; skill_read "infographics" lists the charts' : kind === "photo" ? 'Give a path or URL, or { "source", "focus", "gradient", "subjects" }' : 'Give the words, or { "text", "runs", "size" }'}`);
        continue;
      }
      const moved = kind === "text" ? ["x", "capTop", "gap"].filter((k) => (parsed.data as Record<string, unknown>)[k] !== undefined) : kind === "chart" ? ["x", "y", "w", "h"].filter((k) => k in (parsed.data as z.infer<typeof ChartValue>).params) : [];
      if (slot.locked && moved.length) problems.push(`${at}.${name}: "${name}" is locked in the template "${profile.name}" ${place(slot)}, so every design keeps it there; leave out ${moved.join(" and ")}. To move it in all new designs, change the template with template_save`);
    }
  });
  if (problems.length) throw new Error(`Nothing was made, because the content doesn't fit the template "${profile.name}":\n- ${problems.join("\n- ")}\nNext: fix these and call template_use again; template_get shows the template's cards and slots.`);
}

export const place = (slot: TemplateSlot) => (slot.after !== undefined ? `${slot.gap ?? 0} px after "${slot.after}"` : slot.frame ? `at ${slot.frame.x},${slot.frame.y}, ${slot.frame.w}×${slot.frame.h}` : `at x ${slot.x ?? "?"} and capTop ${slot.capTop ?? "?"}`);

async function fillCard(work: Card, options: UseOptions): Promise<void> {
  const { card, artboard, content } = work;
  const entries = Object.entries(card.slots);
  for (const [name, slot] of entries) {
    const value = content.slots[name]!;
    const ids = slotLayers(name, slot);
    if (value === null) {
      for (const id of ids) removeLayer(artboard.layers, id);
      continue;
    }
    const kind = slotKind(slot, ids.map((id) => find(artboard.layers, id)!));
    if (typeof value === "object" && value.keep === true) {
      if (ids.length === 1) tag(find(artboard.layers, ids[0]!)!, name, slot);
      if (kind === "text") link(work, name, slot, slot.gap);
      continue;
    }
    if (kind === "text") setText(work, name, slot, TextValue.parse(typeof value === "string" ? { text: value } : value));
    else if (kind === "photo") await setPhoto(work, name, slot, PhotoValue.parse(typeof value === "string" ? { source: value } : value), options);
    else await setChart(work, name, slot, ChartValue.parse(value), options);
  }
  await settleText(work, options.loader);
}

const tag = (layer: Layer, name: string, slot: TemplateSlot): void => {
  const role = slot.role === "headline" || slot.role === "body" ? slot.role : undefined;
  const tags = slot.role === "label" ? [...new Set([...(layer.meta?.tags ?? []), "icon-label"])] : undefined;
  layer.meta = { ...(role ? { role } : {}), ...layer.meta, ...(tags ? { tags } : {}), slot: name };
};

/** Takes a layer out, and says where it was among the artboard's own layers. */
function removeLayer(layers: Layer[], id: string): number | undefined {
  for (const [i, layer] of layers.entries()) {
    if (layer.id === id) {
      // A layer clipped to it would clip to whatever is below instead.
      for (let next = layers[i + 1]; !layer.clip && next?.clip; next = layers[i + 1]) layers.splice(i + 1, 1);
      layers.splice(i, 1);
      return i;
    }
    if (layer.type === "group" && removeLayer(layer.children, id) !== undefined) return i;
  }
  return undefined;
}

function setText(work: Card, name: string, slot: TemplateSlot, value: z.infer<typeof TextValue>): void {
  const layer = find(work.artboard.layers, slotLayers(name, slot)[0]!) as TextLayer;
  // One look for the new words: the one the template's text starts with.
  const { features, caps, ...look } = layer.runs?.[0] ?? { text: "" };
  layer.style = { ...layer.style, ...Object.fromEntries(Object.entries(look).filter(([key, v]) => key !== "text" && v !== undefined)), ...(features ? { features: { ...layer.style.features, ...features } } : {}), ...(caps && caps !== "none" ? { caps } : {}) };
  if (caps === "none") delete layer.style.caps;
  delete layer.runs;
  layer.content = value.text;
  if (value.runs) layer.runs = value.runs;
  const size = value.size ?? slot.size;
  if (size && size !== layer.style.size) {
    if (layer.style.leading) layer.style.leading = Math.round((layer.style.leading * size * 100) / layer.style.size) / 100;
    layer.style.size = size;
  }
  tag(layer, name, slot);
  link(work, name, slot, value.gap ?? slot.gap);
}

/** Puts text that follows another slot's last word after that slot's layer. */
function link(work: Card, name: string, slot: TemplateSlot, gap: number | undefined): void {
  if (slot.after === undefined) return;
  const layer = find(work.artboard.layers, slotLayers(name, slot)[0]!)!;
  layer.after = { layer: slotLayers(slot.after, work.card.slots[slot.after]!)[0]!, ...(gap ? { gap } : {}) };
}

/** Moves each text to where the profile (or the content) puts its left edge and the top of its capitals, and makes room for all its lines. */
async function settleText(work: Card, loader: AssetLoader): Promise<void> {
  const { artboard, card, content, doc } = work;
  const alone = (): Doc => ({ ...doc, artboards: [artboard] });
  const texts = Object.entries(card.slots).filter(([name, slot]) => {
    const layer = find(artboard.layers, slotLayers(name, slot)[0]!);
    return layer?.type === "text" && layer.meta?.slot === name;
  });
  if (!texts.length) return;
  const { fits } = await measureBoard(alone(), artboard.id, loader);
  for (const [name, slot] of texts) {
    const layer = find(artboard.layers, slotLayers(name, slot)[0]!) as TextLayer;
    const fit = fits.get(layer.id);
    const value = content.slots[name];
    const asked = value && typeof value === "object" ? (value as { x?: number; capTop?: number }) : {};
    if (!fit) continue;
    const frame = layer.frame as Partial<Box>;
    if (fit.overflow && typeof frame.h === "number" && layer.box?.kind !== "point" && !(layer.box as { shrinkToFit?: boolean } | undefined)?.shrinkToFit) frame.h = Math.ceil(frame.h + fit.overflow);
    if (slot.after !== undefined || !fit.box || fit.capTop === undefined) continue;
    const [dx, dy] = [(asked.x ?? slot.x ?? fit.box.x) - fit.box.x, (asked.capTop ?? slot.capTop ?? fit.capTop) - fit.capTop];
    if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) continue;
    if (typeof frame.x === "number" && typeof frame.y === "number") {
      frame.x += dx;
      frame.y += dy;
    } else if (artboard.layers.includes(layer)) layer.frame = { x: fit.box.x + dx, y: fit.box.y + dy, w: fit.box.w, h: fit.box.h };
    else work.warnings.push(`${artboard.id}: "${name}" is anchored inside a group, so it wasn't moved to where the template says`);
  }
}

async function setPhoto(work: Card, name: string, slot: TemplateSlot, value: z.infer<typeof PhotoValue>, options: UseOptions): Promise<void> {
  const { artboard, doc, before } = work;
  const id = slotLayers(name, slot)[0]!;
  const old = find(artboard.layers, id) as Layer;
  const key = free(`${options.id}-${artboard.id}-${name}`, doc.assets);
  const asset = await importAsset({ id: key, source: value.source, kind: "image" }, options.baseDir, options.confined, options.uploadUrl).catch((err: Error) => {
    throw new Error(`${artboard.id}: the photo for "${name}" can't be used. ${err.message.replace(/\.$/, "")}. Next: give the path or URL of an image and call template_use again.`);
  });
  const [W, H] = [asset.width!, asset.height!];
  doc.assets[key] = asset;
  const symbol = free(`${artboard.id}-${name}`, doc.symbols ?? {});
  doc.symbols = { ...doc.symbols, [symbol]: { id: symbol, name: old.name, size: [W, H], layers: [{ id: "photo", name: "Photo", type: "image", asset: key, fit: "fill", frame: { x: 0, y: 0, w: W, h: H } }] } } as Doc["symbols"];

  const siblings = before.placed.get(id)!.siblings;
  const parent = before.placed.get(id)!.parent;
  const origin = parent ? before.placed.get(parent)!.box : { x: 0, y: 0 };
  const frame = slot.frame ?? shownBox(before, id) ?? before.placed.get(id)!.box;
  const scale = Math.max(frame.w / W, frame.h / H);
  if (scale > 1.25) work.warnings.push(`${artboard.id}: the photo for "${name}" is ${W}×${H} px and fills ${Math.round(frame.w)}×${Math.round(frame.h)}, so it will look soft; use a larger one`);
  const [fx, fy] = value.focus ?? [0.5, 0.5];
  // The focus lands in the middle of the frame, as far as the photo reaches.
  const along = (start: number, room: number, length: number, f: number) => start + Math.min(0, Math.max(room - length, room / 2 - f * length));
  const box = { x: along(frame.x, frame.w, W * scale, fx), y: along(frame.y, frame.h, H * scale, fy), w: W * scale, h: H * scale };
  const local = (b: Box): Box => ({ x: r3(b.x - origin.x), y: r3(b.y - origin.y), w: r3(b.w), h: r3(b.h) });

  const { frame: board } = artboard;
  const spills = (box.x < frame.x - 0.01 && frame.x > 0) || (box.y < frame.y - 0.01 && frame.y > 0) || (box.x + box.w > frame.x + frame.w + 0.01 && frame.x + frame.w < board.w) || (box.y + box.h > frame.y + frame.h + 0.01 && frame.y + frame.h < board.h);
  const framed = spills && !old.clip;
  const { effects, mask, opacity, blend, filters, visible, meta } = old;
  if (old.rotation || old.skew || bent(old as SmartLayer)) work.warnings.push(`${artboard.id}: the template's "${name}" photo is turned or bent; the new one is straight`);
  const photo = { id, name: old.name, type: "smart", symbol, frame: local(box), ...(opacity !== undefined ? { opacity } : {}), ...(blend ? { blend } : {}), ...(filters ? { filters } : {}), ...(visible !== undefined ? { visible } : {}), ...(effects && !framed ? { effects } : {}), ...(old.clip || framed ? { clip: true } : {}), ...(meta ? { meta: { ...meta, subjects: undefined } } : {}) } as SmartLayer;
  tag(photo, name, slot);
  if (value.subjects?.length) photo.meta!.subjects = value.subjects;
  const ids = new Set(layerIds(artboard.layers));
  const own = (suffix: string) => freeId(`${name}-${suffix}`, ids);
  const layers: Layer[] = [photo];
  if (framed) layers.unshift({ id: own("frame"), name: `${old.name} frame`, type: "shape", shape: { kind: "rect" }, fill: "#D9D9D9", frame: local(frame), ...(effects ? { effects } : {}) } as ShapeLayer);
  const shaded = value.gradient && siblings.slice(siblings.indexOf(before.placed.get(id)!.layer) + 1).find((l) => shades(l, before.placed.get(l.id)!.box, frame));
  if (shaded) work.warnings.push(`${artboard.id}: the template's "${shaded.id}" already shades this photo, and "gradient" adds a second shade. Leave gradient out unless it should be darker`);
  if (value.gradient) layers.push({ id: own("gradient"), name: `${old.name} gradient`, type: "shape", shape: { kind: "rect" }, fill: shade(value.gradient === true ? {} : value.gradient, work, slot, frame), frame: local(frame), ...(photo.clip ? { clip: true } : {}) } as ShapeLayer);
  // A mask drawn for the old photo belongs to its place on the card, so it stays there around the new one.
  const at = before.placed.get(id)!.box;
  const masked: Layer[] = mask
    ? [{ id: own("masked"), name: `${old.name} masked`, type: "group", mask, frame: local(at), ...(old.clip ? { clip: true } : {}), children: layers.map((l) => ({ ...l, ...(l === photo && !framed ? { clip: undefined } : {}), frame: shift(l.frame as Box, at.x - origin.x, at.y - origin.y) })) } as GroupLayer]
    : layers;
  const list = parent ? (find(artboard.layers, parent) as GroupLayer).children : artboard.layers;
  if (siblings.length) list.splice(list.findIndex((l) => l.id === id), 1, ...masked);
}

/** Photoshop gives every smart object its corners; only corners that aren't a plain box bend it. */
const bent = ({ quad, warp }: SmartLayer) => !!warp || (!!quad && [[0, 1, 1], [1, 2, 0], [2, 3, 1], [3, 0, 0]].some(([a, b, axis]) => Math.abs(quad[a!]![axis!]! - quad[b!]![axis!]!) > 1));

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const shift = (b: Box, x: number, y: number): Box => ({ ...b, x: r3(b.x - x), y: r3(b.y - y) });

/** A gradient the template lays over a good part of a photo, live or as pixels. */
function shades(layer: Layer, box: Box, photo: Box): boolean {
  const over = intersect(box, photo);
  const fades = layer.type === "shape" ? typeof layer.fill === "object" && "stops" in layer.fill : layer.type === "image" && COVERING.test(`${layer.id} ${layer.name}`.toLowerCase());
  return layer.visible !== false && fades && !!over && over.w * over.h >= photo.w * photo.h * 0.25;
}

/** A colour that fades out from one side: the side the text is on, unless told. */
function shade(g: z.infer<typeof Gradient>, { card }: Card, slot: TemplateSlot, frame: Box): ShapeLayer["fill"] {
  const tops = (slot.keepClear ?? []).flatMap((n) => (card.slots[n]?.capTop === undefined ? [] : [card.slots[n]!.capTop!]));
  const high = tops.length > 0 && tops.reduce((a, b) => a + b, 0) / tops.length < frame.y + frame.h / 2;
  const color = g.color ?? "#000000";
  const alpha = Math.round((g.strength ?? 0.6) * 255).toString(16).padStart(2, "0").toUpperCase();
  return { kind: "linear-gradient", from: g.from ?? (high ? "top" : "bottom"), stops: [{ offset: 0, color: `${color}${alpha}` }, { offset: g.size ?? 0.6, color: `${color}00` }] } as ShapeLayer["fill"];
}

function free(id: string, taken: Record<string, unknown>): string {
  let name = id;
  for (let n = 2; name in taken; n++) name = `${id}-${n}`;
  return name;
}
function freeId(id: string, taken: Set<string>): string {
  let name = id;
  for (let n = 2; taken.has(name); n++) name = `${id}-${n}`;
  taken.add(name);
  return name;
}

/** The average colour of the card where a chart goes. */
async function colorBehind(doc: Doc, artboard: string, frame: Box, loader: AssetLoader): Promise<number[]> {
  const scale = 0.25;
  const { width, height, pixels } = await renderArtboard(doc, artboard, { loader, scale });
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = Math.max(0, Math.floor(frame.y * scale)); y < Math.min(height, (frame.y + frame.h) * scale); y++) {
    for (let x = Math.max(0, Math.floor(frame.x * scale)); x < Math.min(width, (frame.x + frame.w) * scale); x++) {
      for (let c = 0; c < 3; c++) sum[c]! += pixels[(y * width + x) * 4 + c]!;
      n++;
    }
  }
  return n ? sum.map((v) => v / n) : [255, 255, 255];
}

/** The first colour that stands out from the one behind by the contrast asked, or else the one that does most. */
function shows(colors: Array<string | undefined>, behind: number[], contrast: number): string {
  const light = (rgb: number[]) => rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const against = (color: string) => {
    const [a, b] = [light([1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16))), light(behind)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const known = colors.filter((c): c is string => c !== undefined);
  return known.find((c) => against(c) >= contrast) ?? known.sort((a, b) => against(b) - against(a))[0]!;
}

async function setChart(work: Card, name: string, slot: TemplateSlot, value: z.infer<typeof ChartValue>, options: UseOptions): Promise<void> {
  const { artboard, doc, before, card } = work;
  const { profile } = doc.template!;
  const recipe = options.recipe(value.skill ?? "infographics", value.recipe);
  const old = slotLayers(name, slot).map((id) => before.placed.get(id)!.layer);
  const at = old.map((l) => removeLayer(artboard.layers, l.id)).filter((i) => i !== undefined);
  const fill = (layers: Layer[]): string | undefined => {
    for (const l of layers) {
      const own = l.type === "group" ? fill(l.children) : l.type === "text" && typeof l.style.fill === "string" ? l.style.fill : undefined;
      if (own) return own;
    }
    return undefined;
  };
  const beside = Object.entries(card.slots).filter(([, s]) => s.role === "body").flatMap(([n, s]) => slotLayers(n, s).map((id) => before.placed.get(id)!.layer));
  const behind = await colorBehind({ ...doc, artboards: [artboard] }, artboard.id, slot.frame!, options.loader);
  const { text: textColor, accent, primary, ...others } = profile.colors;
  // The words this chart replaces already had their colour here; otherwise one that can be read.
  const words = fill(old) ?? shows([fill(beside), textColor, "#FFFFFF", "#000000"], behind, 3);
  const defaults: Record<string, unknown> = {
    artboard: artboard.id,
    id: freeId(name, new Set(layerIds(artboard.layers))),
    ...slot.frame,
    color: shows([accent, primary, ...Object.values(others), words], behind, 2),
    trackColor: `${words.slice(0, 7)}40`,
    textColor: words,
    font: profile.fonts.body,
    numberFont: profile.fonts.display,
    ...(value.recipe === "icon-row" ? { labelSize: profile.rules?.iconLabel } : {}),
  };
  const params = { ...Object.fromEntries(Object.entries(defaults).filter(([k, v]) => v !== undefined && k in recipe.params)), ...value.params };
  const known = new Set(layerIds(artboard.layers));
  let drawn: Layer[];
  try {
    const scratch: Doc = { ...doc, artboards: [artboard] };
    const ops: Op[] = await buildOps(recipe, params, scratch, { ...options.sources, expectedFonts: Object.values(profile.fonts) });
    drawn = applyOps(scratch, ops).doc.artboards[0]!.layers.filter((l) => !known.has(l.id));
  } catch (err) {
    throw new Error(`${artboard.id}: "${name}" couldn't be drawn. ${(err as Error).message}. Next: fix its params (skill_read "${value.skill ?? "infographics"}" lists them) and call template_use again.`);
  }
  if (!drawn.length) throw new Error(`${artboard.id}: the recipe "${value.recipe}" drew nothing for "${name}". Next: pick another with skill_read.`);
  const [first, ...rest] = drawn;
  tag(first!, name, slot);
  artboard.layers.splice(at.length ? Math.min(...at) : artboard.layers.length, 0, first!, ...rest);
}
