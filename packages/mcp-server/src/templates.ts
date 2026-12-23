import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Doc, layerIds, matchFont, semanticErrors, TemplateProfile, type Artboard, type Layer, type TemplateCard, type TemplateSlot, type TextLayer } from "@gesso/core";
import { loadAsset, loadFonts, resolveFrame, settleDoc, textFit, type AssetLoader, type Box, type TextFit } from "@gesso/render";
import sharp from "sharp";
import { z } from "zod";

// Templates: a finished design kept with its fonts and a profile that says what each place on its cards is for.
// template_save suggests the profile from the design; the user confirms it once; template_use fills it from then on.

const Stored = z.object({ format: z.literal("gesso-template"), version: z.literal(1), savedAt: z.string(), profile: TemplateProfile, doc: Doc });
export type Template = z.infer<typeof Stored>;

/** The templates in a workspace, each in templates/<name>/ with copies of its fonts and images. */
export class TemplateShelf {
  constructor(
    private readonly baseDir: string,
    private readonly loader: AssetLoader,
  ) {}

  names(): string[] {
    try {
      return readdirSync(join(this.baseDir, "templates"), { withFileTypes: true })
        .filter((e) => e.isDirectory() && this.exists(e.name))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  exists(name: string): boolean {
    return /^[a-z0-9][a-z0-9-]*$/i.test(name) && existsSync(this.file(name));
  }

  get(name: string): Template {
    if (!this.exists(name)) {
      const names = this.names();
      throw new Error(`No template "${name}". ${names.length ? `Templates: ${names.join(", ")}` : "There are none yet"}. Next: ${names.length ? "use one of those, or " : ""}open the design with psd_import and save it with template_save.`);
    }
    return Stored.parse(JSON.parse(readFileSync(this.file(name), "utf8")));
  }

  /** Keeps the design with copies of everything it uses, named by their contents, so documents made earlier keep theirs. */
  async save(profile: TemplateProfile, source: Doc): Promise<Template> {
    const doc = structuredClone(prune(source));
    const dir = join("templates", profile.name);
    for (const [id, asset] of Object.entries(doc.assets)) {
      const bytes = await loadAsset(this.loader, id, asset);
      const folder = asset.kind === "font" ? "fonts" : "assets";
      const file = `${slug(id) || "file"}-${createHash("sha256").update(bytes).digest("hex").slice(0, 10)}${await extension(bytes, asset.uri)}`;
      await mkdir(join(this.baseDir, dir, folder), { recursive: true });
      const path = join(this.baseDir, dir, folder, file);
      if (!existsSync(path)) await writeFile(path, bytes);
      asset.uri = ["templates", profile.name, folder, file].join("/");
    }
    const template: Template = { format: "gesso-template", version: 1, savedAt: new Date().toISOString(), profile, doc };
    await mkdir(join(this.baseDir, dir), { recursive: true });
    await writeFile(`${this.file(profile.name)}.tmp`, JSON.stringify(template));
    await rename(`${this.file(profile.name)}.tmp`, this.file(profile.name));
    return template;
  }

  private file(name: string): string {
    return join(this.baseDir, "templates", name, "template.json");
  }
}

async function extension(bytes: Uint8Array, uri: string): Promise<string> {
  const magic = Buffer.from(bytes.subarray(0, 4)).toString("latin1");
  if (magic === "OTTO") return ".otf";
  if (magic === "ttcf") return ".ttc";
  if (magic === "\0\u0001\0\0" || magic === "true") return ".ttf";
  const format = (await sharp(bytes).metadata().catch(() => undefined))?.format;
  return format ? `.${format === "jpeg" ? "jpg" : format}` : extname(uri).toLowerCase();
}

export const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** A document without the images, masks, tables and symbols nothing in it uses. Fonts stay. */
export function prune(doc: Doc): Doc {
  const used = new Set<string>();
  const symbols = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (value in doc.assets) used.add(value);
      if (doc.symbols?.[value] && !symbols.has(value)) {
        symbols.add(value);
        visit(doc.symbols[value]!.layers);
      }
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  for (const artboard of doc.artboards) visit([artboard.layers, artboard.background]);
  const { symbols: all, ...rest } = doc;
  const kept = Object.fromEntries(Object.entries(all ?? {}).filter(([id]) => symbols.has(id)));
  return { ...rest, assets: Object.fromEntries(Object.entries(doc.assets).filter(([id, a]) => a.kind === "font" || used.has(id))), ...(Object.keys(kept).length ? { symbols: kept } : {}) };
}

/** A layer with where it sits on its artboard. */
export type Placed = { layer: Layer; box: Box; siblings: Layer[]; parent: string | undefined };
export type Measured = { artboard: Artboard; placed: Map<string, Placed>; fits: Map<string, TextFit> };

/** Where every layer and every line of an artboard really falls. */
export async function measureBoard(doc: Doc, artboardId: string, loader: AssetLoader): Promise<Measured> {
  const settled = await settleDoc(doc, { loader });
  const artboard = settled.artboards.find((a) => a.id === artboardId)!;
  const placed = new Map<string, Placed>();
  const walk = (layers: Layer[], parent: Box, id: string | undefined) => {
    for (const layer of layers) {
      const box = resolveFrame(layer.frame, parent);
      placed.set(layer.id, { layer, box, siblings: layers, parent: id });
      if (layer.type === "group") walk(layer.children, box, layer.id);
    }
  };
  walk(artboard.layers, { x: 0, y: 0, w: artboard.frame.w, h: artboard.frame.h }, undefined);
  return { artboard, placed, fits: new Map((await textFit(settled, artboardId, { loader })).map((f) => [f.layer, f])) };
}

export const round1 = (v: number) => Math.round(v * 10) / 10;
export const roundBox = ({ x, y, w, h }: Box): Box => ({ x: round1(x), y: round1(y), w: round1(w), h: round1(h) });

export function intersect(a: Box, b: Box): Box | undefined {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  const [w, h] = [Math.min(a.x + a.w, b.x + b.w) - x, Math.min(a.y + a.h, b.y + b.h) - y];
  return w > 0 && h > 0 ? { x, y, w, h } : undefined;
}

export function union(boxes: Box[]): Box {
  const [x, y] = [Math.min(...boxes.map((b) => b.x)), Math.min(...boxes.map((b) => b.y))];
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
}

/** The part of a layer that shows: inside its artboard and the layer it's clipped to. */
export function shownBox({ artboard, placed }: Pick<Measured, "artboard" | "placed">, id: string): Box | undefined {
  const at = placed.get(id)!;
  const board = { x: 0, y: 0, w: artboard.frame.w, h: artboard.frame.h };
  const base = at.layer.clip ? at.siblings.slice(0, at.siblings.indexOf(at.layer)).reverse().find((l) => !l.clip) : undefined;
  const box = base ? intersect(at.box, placed.get(base.id)!.box) : at.box;
  return box && intersect(box, board);
}

/** What a chart covers: its parts, without the empty room in its frame. */
export const partBoxes = (group: Layer, { placed, fits }: Measured): Box[] =>
  group.type !== "group" ? [] : group.children.flatMap((c) => (c.type === "group" ? partBoxes(c, { placed, fits } as Measured) : fits.has(c.id) ? fits.get(c.id)!.lines.flatMap((l) => (l.ink ? [l.ink] : [])) : [placed.get(c.id)!.box]));

/**
 * Where a part of a chart sits. A group in a PSD has no size of its own, so on import its frame is the whole card;
 * such a group is measured by what's in it.
 */
export function partBox(measured: Measured, id: string): Box {
  const { layer, box } = measured.placed.get(id)!;
  const { w, h } = measured.artboard.frame;
  const whole = box.x <= 0 && box.y <= 0 && box.x + box.w >= w && box.y + box.h >= h;
  const parts = whole ? partBoxes(layer, measured) : [];
  return parts.length ? union(parts) : box;
}

export const slotLayers = (name: string, slot: TemplateSlot): string[] => (slot.layer === undefined ? [name] : Array.isArray(slot.layer) ? slot.layer : [slot.layer]);

/** What kind of thing fills a slot, from the profile or its layers in the template. */
export function slotKind(slot: TemplateSlot, layers: Layer[]): "text" | "photo" | "chart" {
  if (slot.kind) return slot.kind;
  const [only] = layers;
  if (layers.length === 1 && only!.type === "text") return "text";
  return layers.length === 1 && (only!.type === "image" || only!.type === "smart") ? "photo" : "chart";
}

/** The profile the user gives, with typing slips caught that a saved one could never have. */
const StrictProfile = TemplateProfile.extend({
  cards: z.record(TemplateProfile.shape.cards.valueSchema.extend({ slots: z.record(TemplateProfile.shape.cards.valueSchema.shape.slots.valueSchema.strict()) }).strict()),
  rules: TemplateProfile.shape.rules.unwrap().strict().optional(),
}).strict();

export function parseProfile(value: unknown): TemplateProfile {
  const parsed = StrictProfile.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "profile"}: ${i.message}`);
  throw new Error(`The profile isn't valid yet:\n- ${issues.join("\n- ")}\nNext: fix these and call template_save again. Without a profile, template_save suggests one.`);
}

/** Checks a profile against its design and measures what it leaves out. Notes say where the two differ. */
export async function completeProfile(given: TemplateProfile, doc: Doc, loader: AssetLoader, allowMissingFonts = false): Promise<{ profile: TemplateProfile; notes: string[] }> {
  const profile = structuredClone(given);
  const problems: string[] = [];
  const notes: string[] = [];
  const { fonts } = await loadFonts(doc, loader);
  for (const [use, font] of Object.entries(profile.fonts)) if (!allowMissingFonts && !matchFont(fonts, font)) problems.push(`fonts.${use}: "${font}" isn't in the document. Add it with font_list and asset_import first`);
  for (const [key, card] of Object.entries(profile.cards)) {
    const at = `cards.${key}`;
    if (!doc.artboards.some((a) => a.id === card.artboard)) {
      problems.push(`${at}.artboard: there's no artboard "${card.artboard}". Artboards: ${doc.artboards.map((a) => a.id).join(", ")}`);
      continue;
    }
    const measured = await measureBoard(doc, card.artboard, loader);
    const taken = new Map<string, string>();
    for (const [name, slot] of Object.entries(card.slots)) {
      const where = `${at}.slots.${name}`;
      const ids = slotLayers(name, slot);
      const missing = ids.filter((id) => !measured.placed.has(id));
      if (missing.length) {
        problems.push(`${where}: there's no layer "${missing.join('", "')}" on "${card.artboard}". Its layers: ${layerIds(measured.artboard.layers).join(", ")}`);
        continue;
      }
      for (const id of ids) {
        if (taken.has(id)) problems.push(`${where}: layer "${id}" already fills "${taken.get(id)}"`);
        taken.set(id, name);
      }
      const kind = slotKind(slot, ids.map((id) => measured.placed.get(id)!.layer));
      if (kind !== "chart" && ids.length > 1) problems.push(`${where}: only a chart slot takes several layers`);
      const type = measured.placed.get(ids[0]!)!.layer.type;
      if (kind === "text" && type !== "text") problems.push(`${where}: "${ids[0]}" is a ${type}, not text`);
      slot.layer = ids.length === 1 ? ids[0]! : ids;
      slot.kind = kind;
      for (const other of [...(slot.after === undefined ? [] : [slot.after]), ...(slot.keepClear ?? [])]) if (!card.slots[other] || other === name) problems.push(`${where}: "${other}" isn't another slot of this card. Slots: ${Object.keys(card.slots).join(", ")}`);
      if (problems.length) continue;
      if (kind === "text") fillText(slot, where, measured.fits.get(ids[0]!), notes);
      else slot.frame ??= kind === "photo" ? roundBox(shownBox(measured, ids[0]!) ?? measured.placed.get(ids[0]!)!.box) : roundBox(union(ids.map((id) => partBox(measured, id))));
    }
    for (const name of Object.keys(card.slots)) if (loops(card, name)) problems.push(`${at}.slots.${name}: its "after" leads back to itself`);
  }
  if (!Object.keys(profile.cards).length) problems.push("cards: a template needs at least one card");
  if (problems.length) throw new Error(`The profile doesn't fit "${doc.id}":\n- ${problems.join("\n- ")}\nNext: fix these and call template_save again.`);
  return { profile, notes };
}

function fillText(slot: TemplateSlot, where: string, fit: TextFit | undefined, notes: string[]): void {
  if (!fit) return;
  const measured = { x: fit.box?.x, capTop: fit.capTop, size: fit.size };
  for (const key of ["x", "capTop", "size"] as const) {
    const own = measured[key];
    if (own === undefined || (slot.after !== undefined && key !== "size")) continue;
    if (slot[key] === undefined) slot[key] = round1(own);
    else if (Math.abs(slot[key]! - own) > 1) notes.push(`${where}.${key} is ${slot[key]}, but the design has ${round1(own)}. New documents use ${slot[key]}`);
  }
  if (slot.after !== undefined) slot.gap ??= 0;
}

const loops = (card: TemplateCard, start: string): boolean => {
  let next = card.slots[start]?.after;
  for (let i = 0; next !== undefined && i <= Object.keys(card.slots).length; i++) {
    if (next === start) return true;
    next = card.slots[next]?.after;
  }
  return false;
};

const CHART = /\b(icons?|divider|ring|donut|dials?|bars?|chart|graph|grid|gauge|infographic|axis|ground-line)\b/;
export const COVERING = /gradient|overlay|shade|scrim|shadow|vignette|texture|grain/;
const NUMBER = /^[~<>≈+-]?\s*[\p{Sc}]?\s*\d[\d.,\s]*\s*(%|k|m|bn|x|×|\+|thousand|million|billion|trillion)?\s*\+?$/iu;

/** Slot names by the words in a layer's id or name; the first that matches counts. */
const NAMES: Array<[RegExp, string]> = [
  [/\b(sub-?(head|title|heading|headline)s?)\b/, "subhead"],
  [/\b(headline|heading|title|header)\b/, "headline"],
  [/\bscript\b/, "script"],
  [/\b(source|credits?|footnote|citation)\b/, "source"],
  [/\b(body|copy|paragraph|description)\b/, "body"],
  [/\b(quote)\b/, "quote"],
  [/\b(cta|button)\b/, "cta"],
  [/\b(number|hero|stat|figure)\b/, "number"],
  [/\b(label|caption)\b/, "label"],
];
const ROLES: Record<string, TemplateSlot["role"]> = { headline: "headline", body: "body", label: "label", source: "source" };

/** A profile worked out from a design's layer names, sizes and places, for the user to confirm. */
export async function suggestProfile(doc: Doc, name: string, loader: AssetLoader): Promise<{ profile: TemplateProfile; notes: string[] }> {
  const notes: string[] = [];
  const cards: Record<string, TemplateCard> = {};
  const seen: Array<{ slot: string; role?: TemplateSlot["role"]; font: string; fill: string | undefined; size: number }> = [];
  const labels: number[] = [];
  // In reading order: Photoshop lists artboards from the top of its Layers panel.
  const boards = [...doc.artboards].sort((a, b) => a.frame.y - b.frame.y || a.frame.x - b.frame.x);
  for (const [i, artboard] of boards.entries()) {
    const measured = await measureBoard(doc, artboard.id, loader);
    const slots: Record<string, TemplateSlot> = {};
    const add = (base: string, slot: TemplateSlot): string => {
      let id = base;
      for (let n = 2; id in slots; n++) id = `${base}-${n}`;
      slots[id] = slot;
      return id;
    };
    const { chart, texts: chartTexts, frame } = chartParts(measured);
    const texts = [...measured.placed.values()].filter((p): p is Placed & { layer: TextLayer } => p.layer.type === "text" && p.layer.visible !== false && !chart.has(p.layer.id) && !(p.parent && chart.has(p.parent)));
    const names = nameTexts(texts, measured, notes, artboard.id);
    for (const { layer } of texts) {
      const fit = measured.fits.get(layer.id);
      const base = names.get(layer.id)!;
      const slot = add(base, { layer: layer.id, kind: "text", ...(ROLES[base] ? { role: ROLES[base] } : {}), ...(fit?.box ? { x: round1(fit.box.x), capTop: round1(fit.capTop!) } : {}), ...(fit ? { size: fit.size } : {}) });
      if (fit) seen.push({ slot: base, role: ROLES[base], font: layer.style.font, fill: typeof layer.style.fill === "string" ? layer.style.fill : undefined, size: fit.size });
      if (base === "headline" && slot === "headline") slots[slot]!.locked = true;
    }
    await follow(doc, artboard.id, slots, measured, loader);
    if (chart.size) add("chart", { layer: chart.size === 1 ? [...chart][0]! : [...chart], kind: "chart", frame: roundBox(frame!) });
    labels.push(...chartTexts.map((id) => measured.fits.get(id)?.size ?? 0).filter(Boolean));
    for (const id of photos(measured, chart)) {
      const box = shownBox(measured, id)!;
      const over = Object.entries(slots).filter(([, s]) => s.kind === "text" && measured.fits.get(s.layer as string)?.lines.some((l) => l.ink && intersect(l.ink, box)));
      add("photo", { layer: id, kind: "photo", frame: roundBox(box), ...(over.length ? { keepClear: over.map(([n]) => n) } : {}) });
    }
    cards[cardName(artboard, i, cards)] = { artboard: artboard.id, slots };
  }
  lockShared(cards);
  const fontOf = (...slots: string[]) => mostCommon(seen.filter((s) => slots.includes(s.slot)).map((s) => s.font));
  const [display, script, body] = [fontOf("headline") ?? mostCommon(seen.map((s) => s.font)), fontOf("script"), fontOf("body", "source", "subhead", "label")];
  const bodies = seen.filter((s) => s.role === "body").map((s) => s.size);
  const gap = boardGap(doc);
  const rules = { ...(bodies.length ? { bodyMax: Math.max(...bodies) } : {}), ...(labels.length ? { iconLabel: Number(mostCommon(labels.map(String))) } : {}), ...(gap !== undefined ? { artboardGap: gap } : {}) };
  return {
    profile: { name, fonts: { ...(display ? { display } : {}), ...(script ? { script } : {}), ...(body ? { body } : {}) }, colors: colors(doc, seen.flatMap((s) => (s.fill ? [s.fill] : []))), cards, ...(Object.keys(rules).length ? { rules } : {}) },
    notes,
  };
}

/** "cover" and "card-3" where the artboard's name says so, else its number. */
function cardName(artboard: Artboard, i: number, taken: Record<string, unknown>): string {
  const words = slug(`${artboard.name} ${artboard.id}`);
  const base = /\bcover\b/.test(words) ? "cover" : (/\bcard-[a-z0-9]{1,3}\b/.exec(words)?.[0] ?? (slug(artboard.name).length <= 20 && /[a-z]{3}/.test(slug(artboard.name)) && !/^artboard/.test(slug(artboard.name)) ? slug(artboard.name) : `card-${i + 1}`));
  let name = base;
  for (let n = 2; name in taken; n++) name = `${base}-${n}`;
  return name;
}

/** The layers of a chart or a row of icons: groups and shapes named so, and the words under the icons. */
function chartParts(measured: Measured): { chart: Set<string>; texts: string[]; frame: Box | undefined } {
  const chart = new Set<string>();
  const parts = [...measured.placed.values()].filter((p) => p.layer.visible !== false);
  const named = (l: Layer) => CHART.test(slug(l.id)) || CHART.test(slug(l.name)) || !!l.meta?.tags?.includes("chart");
  for (const { layer, parent } of parts) if (layer.type !== "text" && layer.type !== "adjustment" && !(parent && chart.has(parent)) && named(layer)) chart.add(layer.id);
  const pictures = [...chart].map((id) => measured.placed.get(id)!);
  const groups = pictures.some((p) => p.layer.type === "group");
  // One picture that isn't a group, such as an arrow or a rule, isn't a chart unless its name says it is.
  if (!pictures.length || (!groups && pictures.length < 2 && !/\b(chart|graph|infographic|diagram)\b/.test(slug(`${pictures[0]!.layer.id} ${pictures[0]!.layer.name}`)))) return { chart: new Set(), texts: [], frame: undefined };
  const under = (text: Box, icon: Box) => Math.abs(text.x + text.w / 2 - icon.x - icon.w / 2) < Math.max(icon.w, text.w) * 0.5 && text.y > icon.y + icon.h * 0.5 && text.y < icon.y + icon.h * 2.5;
  const icons = pictures.filter((p) => /\bicons?\b/.test(slug(`${p.layer.id} ${p.layer.name}`)));
  const texts = parts.filter((p) => p.layer.type === "text" && !p.parent && (/\blabel\b/.test(slug(`${p.layer.id} ${p.layer.name}`)) || icons.some((icon) => under(measured.fits.get(p.layer.id)?.ink ?? p.box, icon.box)))).map((p) => p.layer.id);
  const labels = icons.length > 1 && texts.length > 1 ? texts : [];
  for (const id of labels) chart.add(id);
  return { chart, texts: [...labels, ...pictures.flatMap((p) => (p.layer.type === "group" ? layerIds(p.layer.children).filter((id) => measured.fits.has(id)) : []))], frame: union([...chart].map((id) => measured.fits.get(id)?.ink ?? partBox(measured, id))) };
}

/** What each text is, from its name, or from its size and place when Photoshop named it after its words. */
function nameTexts(texts: Array<Placed & { layer: TextLayer }>, measured: Measured, notes: string[], artboard: string): Map<string, string> {
  const out = new Map<string, string>();
  const unnamed: typeof texts = [];
  for (const text of texts) {
    const { layer } = text;
    const [name, id, words] = [slug(layer.name), slug(layer.id), slug(layer.content)];
    const saysSo = NAMES.some(([re]) => re.exec(id)?.[0] === id || re.exec(name)?.[0] === name);
    const fromWords = !saysSo && words && (words.startsWith(name.slice(0, 24)) || words.startsWith(id.slice(0, 24)));
    const role = layer.meta?.role && layer.meta.role in ROLES ? layer.meta.role : undefined;
    const known = role ?? (fromWords ? undefined : NAMES.find(([re]) => re.test(name) || re.test(id))?.[1]);
    if (known) out.set(layer.id, known);
    else unnamed.push(text);
  }
  const size = (id: string) => measured.fits.get(id)?.size ?? 0;
  const { h } = measured.artboard.frame;
  for (const { layer, box } of [...unnamed].sort((a, b) => size(b.layer.id) - size(a.layer.id))) {
    const isNumber = NUMBER.test(layer.content.trim());
    const smallest = texts.length > 1 && size(layer.id) <= Math.min(...texts.map((t) => size(t.layer.id)));
    const guess = isNumber ? "number" : ![...out.values()].includes("headline") ? "headline" : smallest && box.y > h * 0.75 ? "source" : "body";
    out.set(layer.id, guess);
    notes.push(`"${layer.id}" on "${artboard}" is named after its words, so "${guess}" is a guess from its size and place`);
  }
  return out;
}

/** Text that starts where another's last line ends, on the same baseline, follows it: a script word after a headline. */
async function follow(doc: Doc, artboardId: string, slots: Record<string, TemplateSlot>, measured: Measured, loader: AssetLoader): Promise<void> {
  const texts = Object.entries(slots).filter(([, s]) => s.kind === "text");
  for (const [name, slot] of texts) {
    const id = slot.layer as string;
    const fit = measured.fits.get(id);
    const own = measured.placed.get(id)!;
    if (!fit?.lines[0]?.ink || (own.layer as TextLayer).after) continue;
    for (const [other, target] of texts) {
      const head = measured.placed.get(target.layer as string)!;
      const last = measured.fits.get(target.layer as string)?.lines.at(-1);
      if (other === name || target.after || !last?.ink || (head.layer as TextLayer).style.font === (own.layer as TextLayer).style.font) continue;
      const near = fit.lines[0].ink.x - (last.ink.x + last.ink.w);
      if (Math.abs(fit.lines[0].baseline! - last.baseline!) > Math.max(3, fit.size * 0.03) || near < -fit.size * 0.25 || near > fit.size) continue;
      const trial = structuredClone(doc);
      const layer = find(trial.artboards.find((a) => a.id === artboardId)!.layers, id)!;
      layer.after = { layer: target.layer as string, gap: 0 };
      if (semanticErrors(trial).length) continue;
      const settled = await measureBoard(trial, artboardId, loader);
      slots[name] = { layer: id, kind: "text", ...(slot.role ? { role: slot.role } : {}), after: other, gap: round1(own.box.x - settled.placed.get(id)!.box.x), size: slot.size, ...(target.locked ? { locked: true } : {}) };
      break;
    }
  }
}

export function find(layers: Layer[], id: string): Layer | undefined {
  for (const layer of layers) {
    if (layer.id === id) return layer;
    const inside = layer.type === "group" ? find(layer.children, id) : undefined;
    if (inside) return inside;
  }
  return undefined;
}

/** Pictures that fill a good part of the card, but not a shade or texture laid over it. */
function photos(measured: Measured, chart: Set<string>): string[] {
  const { w, h } = measured.artboard.frame;
  const large = [...measured.placed.values()].filter(({ layer }) => {
    if ((layer.type !== "image" && layer.type !== "smart") || layer.visible === false || chart.has(layer.id) || COVERING.test(slug(`${layer.id} ${layer.name}`)) || (layer.opacity ?? 1) < 0.9 || (layer.blend ?? "normal") !== "normal") return false;
    const box = shownBox(measured, layer.id);
    return !!box && box.w * box.h >= w * h * 0.15;
  });
  // Photoshop designs place photos as smart objects; large pixel layers over one are its shading.
  const smart = large.filter((p) => p.layer.type === "smart");
  return (smart.length ? smart : large).map((p) => p.layer.id);
}

/** What sits in the same place on two cards or more is meant to stay there. */
function lockShared(cards: Record<string, TemplateCard>): void {
  const all = Object.values(cards);
  for (const card of all) {
    for (const [name, slot] of Object.entries(card.slots)) {
      if (slot.kind !== "text" || slot.after !== undefined || slot.x === undefined) continue;
      if (all.some((c) => c !== card && c.slots[name]?.x !== undefined && Math.abs(c.slots[name]!.x! - slot.x!) <= 1 && Math.abs(c.slots[name]!.capTop! - slot.capTop!) <= 1)) slot.locked = true;
    }
  }
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

function colors(doc: Doc, textFills: string[]): Record<string, string> {
  const areas = new Map<string, number>();
  const count = (color: unknown, area: number) => typeof color === "string" && areas.set(color.toUpperCase(), (areas.get(color.toUpperCase()) ?? 0) + area);
  const walk = (layers: Layer[], w: number, h: number) => {
    for (const layer of layers) {
      const box = resolveFrame(layer.frame, { x: 0, y: 0, w, h });
      if (layer.type === "shape") count(layer.fill, Math.min(box.w, w) * Math.min(box.h, h));
      if (layer.type === "group") walk(layer.children, box.w, box.h);
    }
  };
  for (const a of doc.artboards) {
    const covered = a.layers.some((l) => {
      const { x, y, w, h } = resolveFrame(l.frame, { x: 0, y: 0, w: a.frame.w, h: a.frame.h });
      return (l.type === "image" || l.type === "smart") && x <= 1 && y <= 1 && x + w >= a.frame.w - 1 && y + h >= a.frame.h - 1;
    });
    if (!covered) count(a.background, a.frame.w * a.frame.h * 0.5);
    walk(a.layers, a.frame.w, a.frame.h);
  }
  const text = mostCommon(textFills.map((f) => f.toUpperCase()));
  const plain = new Set(["#FFFFFF", "#000000", text]);
  const [primary, second] = [...areas].sort((a, b) => b[1] - a[1]).map(([c]) => c).filter((c) => !plain.has(c));
  const accent = second ?? textFills.map((f) => f.toUpperCase()).find((f) => !plain.has(f) && f !== primary);
  return { ...(primary ? { primary } : {}), ...(accent ? { accent } : {}), ...(text ? { text } : {}) };
}

/** The usual space between artboards, across or down. */
function boardGap(doc: Doc): number | undefined {
  const gaps: number[] = [];
  for (const a of doc.artboards) {
    const right = doc.artboards.map((b) => b.frame.x - a.frame.x - a.frame.w).filter((g) => g >= 0);
    const down = doc.artboards.map((b) => b.frame.y - a.frame.y - a.frame.h).filter((g) => g >= 0);
    const next = right.length ? right : down;
    if (next.length) gaps.push(Math.min(...next));
  }
  const usual = mostCommon(gaps.map((g) => String(Math.round(g))));
  return usual === undefined ? undefined : Number(usual);
}
