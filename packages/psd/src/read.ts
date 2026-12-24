import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AUTO_LEADING } from "@gesso/core";
import { combinePaths } from "@gesso/render";
import type { Artboard, Asset, BlendMode, Doc, Effect, Filter, Layer, Paint, SmartObject } from "@gesso/core";
import { readPsd, type BezierPath, type Color as PsdColor, type Layer as PsdLayer, type LinkedFile, type VectorContent } from "ag-psd";
import sharp from "sharp";
import { fromPsdFilter } from "./smartFilters.js";
import { fromBezierMesh } from "./warp.js";

// Opens a PSD as a Gesso document. Layers keep their structure and stay editable where
// Gesso has an equivalent: text, shapes, smart objects, adjustments, masks, effects.
// Pixel layers become image assets written next to the document.

export type ImportOptions = {
  /** Document id; defaults to the file name. */
  id: string;
  /** Folder the extracted images go in; asset uris are written relative to `uriBase`. */
  assetDir: string;
  /** Prefix for asset uris, e.g. "imported/poster". */
  uriBase: string;
  /** Prefix for asset and symbol ids, so nested smart objects don't clash with their parent. */
  idPrefix?: string;
  /** Finds an installed font by PostScript name. Text whose font isn't found still imports, with a warning. */
  findFont?: (postscriptName: string) => Promise<{ uri: string; family: string; face?: number } | undefined>;
};

export type ImportResult = { doc: Doc; warnings: string[] };

type Box = { x: number; y: number; w: number; h: number };
type Adjustment = Extract<Layer, { type: "adjustment" }>["adjustment"];

type Ctx = {
  options: ImportOptions;
  assets: Record<string, Asset>;
  symbols: Record<string, SmartObject>;
  linked: Map<string, LinkedFile>;
  warnings: string[];
  ids: Set<string>;
  boardIds: Set<string>;
  fonts: Map<string, string>;
  /** Images to write once the document is assembled: [asset id, png bytes]. */
  pending: Array<Promise<void>>;
};

const BLEND: Record<string, BlendMode> = {
  normal: "normal",
  multiply: "multiply",
  screen: "screen",
  overlay: "overlay",
  darken: "darken",
  lighten: "lighten",
  "color dodge": "color-dodge",
  "color burn": "color-burn",
  "hard light": "hard-light",
  "soft light": "soft-light",
  difference: "difference",
  exclusion: "exclusion",
  hue: "hue",
  saturation: "saturation",
  color: "color",
  luminosity: "luminosity",
  dissolve: "dissolve",
  "linear burn": "linear-burn",
  "darker color": "darker-color",
  "linear dodge": "linear-dodge",
  "lighter color": "lighter-color",
  "vivid light": "vivid-light",
  "linear light": "linear-light",
  "pin light": "pin-light",
  "hard mix": "hard-mix",
  subtract: "subtract",
  divide: "divide",
};

export async function importPsd(bytes: Uint8Array, options: ImportOptions): Promise<ImportResult> {
  const psd = readPsd(bytes, { useImageData: true, skipThumbnail: true, skipCompositeImageData: true });
  await mkdir(options.assetDir, { recursive: true });
  const ctx: Ctx = {
    options,
    assets: {},
    symbols: {},
    linked: new Map((psd.linkedFiles ?? []).map((f) => [f.id, f])),
    warnings: [],
    ids: new Set(),
    boardIds: new Set(),
    fonts: new Map(),
    pending: [],
  };
  const top = psd.children ?? [];
  const boards = top.filter((l) => l.artboard);
  const artboards: Artboard[] = [];
  if (boards.length) {
    for (const board of boards) {
      const r = board.artboard!.rect;
      const frame = { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top };
      artboards.push(await convertBoard(board.name ?? "Artboard", board.children ?? [], frame, ctx));
    }
    const loose = top.filter((l) => !l.artboard);
    if (loose.length) ctx.warnings.push(`${loose.length} layer(s) outside artboards were left out`);
  } else {
    artboards.push(await convertBoard("Canvas", top, { x: 0, y: 0, w: psd.width, h: psd.height }, ctx));
  }
  await Promise.all(ctx.pending);
  const doc: Doc = { id: options.id, revision: 0, assets: ctx.assets, artboards, ...(Object.keys(ctx.symbols).length ? { symbols: ctx.symbols } : {}) };
  return { doc, warnings: ctx.warnings };
}

async function convertBoard(name: string, children: PsdLayer[], frame: Box, ctx: Ctx): Promise<Artboard> {
  const id = uniqueId(name, ctx, "artboard", ctx.boardIds);
  ctx.ids.clear(); // layer ids are unique per artboard
  const origin = { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
  let background: Paint | undefined;
  let rest = children;
  // Gesso writes a solid Background fill layer for artboard backgrounds; turn it back into one.
  const first = children[0];
  if (first && first.name === "Background" && first.vectorFill?.type === "color" && !first.vectorMask) {
    background = hex(first.vectorFill.color);
    rest = children.slice(1);
  }
  const layers = await convertLayers(rest, origin, ctx);
  return { id, name, frame, ...(background ? { background } : {}), layers };
}

async function convertLayers(layers: PsdLayer[], origin: Box, ctx: Ctx): Promise<Layer[]> {
  const out: Layer[] = [];
  for (const layer of layers) {
    try {
      const converted = await convertLayer(layer, origin, ctx);
      if (converted) out.push(converted);
    } catch (err) {
      ctx.warnings.push(`layer "${layer.name}": ${(err as Error).message}; left out`);
    }
  }
  return out;
}

async function convertLayer(layer: PsdLayer, origin: Box, ctx: Ctx): Promise<Layer | undefined> {
  const name = layer.name ?? "Layer";
  const id = uniqueId(name, ctx, "layer");
  const bounds = { x: (layer.left ?? 0) - origin.x, y: (layer.top ?? 0) - origin.y, w: (layer.right ?? 0) - (layer.left ?? 0), h: (layer.bottom ?? 0) - (layer.top ?? 0) };
  const base: Record<string, unknown> = { id, name };
  if (layer.hidden) base.visible = false;
  if (layer.opacity !== undefined && layer.opacity < 1) base.opacity = round(layer.opacity, 3);
  if (layer.fillOpacity !== undefined && layer.fillOpacity < 1) base.fillOpacity = round(layer.fillOpacity, 3);
  if (layer.clipping) base.clip = true;
  const blendIf = convertBlendIf(layer.blendingRanges);
  if (blendIf) base.blendIf = blendIf;
  if (layer.blendMode && layer.blendMode !== "normal" && layer.blendMode !== "pass through") {
    const blend = BLEND[layer.blendMode];
    if (blend) base.blend = blend;
    else ctx.warnings.push(`layer "${name}": blend mode "${layer.blendMode}" isn't supported yet; using normal`);
  }
  if (layer.protected?.position || layer.protected?.composite) base.meta = { locked: true };
  const effects = layer.effects ? convertEffects(layer, ctx) : [];
  if (effects.length) base.effects = effects;
  const mask = layer.mask?.imageData ? await convertMask(layer, id, bounds, origin, ctx) : undefined;
  if (mask) base.mask = mask;

  if (layer.children) {
    const isolation = layer.blendMode === "pass through" ? {} : { isolation: "isolate" };
    const children = await convertLayers(layer.children, origin, ctx);
    return { ...base, type: "group", ...isolation, frame: { x: 0, y: 0, w: origin.w, h: origin.h }, children } as Layer;
  }

  if (layer.adjustment) {
    const adjustment = await convertAdjustment(layer.adjustment, id, ctx);
    if (!adjustment) {
      ctx.warnings.push(`layer "${name}": ${layer.adjustment.type} adjustments aren't supported yet; left out`);
      return undefined;
    }
    return { ...base, type: "adjustment", adjustment, frame: { x: 0, y: 0, w: origin.w, h: origin.h } } as Layer;
  }

  if (layer.text) return convertText(layer, base, origin, ctx);

  if (layer.placedLayer) {
    const smart = await convertSmart(layer, base, origin, ctx);
    if (smart) return smart;
  }

  if (layer.vectorFill || layer.vectorStroke) {
    const shape = await convertShape(layer, base, origin, ctx);
    if (shape) return shape;
  }

  if (!layer.imageData || bounds.w <= 0 || bounds.h <= 0) {
    if (!layer.imageData) ctx.warnings.push(`layer "${name}" has no pixels; left out`);
    return undefined;
  }
  const asset = await saveImage(id, layer.imageData, ctx);
  return { ...base, type: "image", asset, fit: "fill", frame: bounds } as Layer;
}

type TextStyle = NonNullable<NonNullable<PsdLayer["text"]>["style"]>;
const CAPS = ["none", "small", "all"] as const;

async function convertText(layer: PsdLayer, base: Record<string, unknown>, origin: Box, ctx: Ctx): Promise<Layer> {
  const text = layer.text!;
  const shared = text.style ?? {};
  // The shared style only has what every run agrees on; the layer's own style is its first run's.
  const style: TextStyle = { ...shared, ...text.styleRuns?.[0]?.style };
  const [a = 1, b = 0, c = 0, d = 1, tx = 0, ty = 0] = text.transform ?? [];
  const scale = Math.hypot(a, b) || 1;
  const rotation = (Math.atan2(b, a) * 180) / Math.PI;
  const sizeOf = (s: TextStyle) => round((s.fontSize ?? 24) * scale, 2);
  const leadingOf = (s: TextStyle) => (s.leading && !s.autoLeading ? round(s.leading * scale, 2) : undefined);
  const capsOf = (s: TextStyle) => CAPS[s.fontCaps ?? 0] ?? "none";
  const size = sizeOf(style);
  const align = { left: "start", center: "center", right: "end", "justify-left": "justify", "justify-center": "justify", "justify-right": "justify", "justify-all": "justify" } as const;
  const spacing = paragraphSpacing(text, ctx, String(base.name));
  // Only paragraphs with space between them need their soft line breaks told apart.
  const breaks = (t: string) => t.replaceAll("\r", "\n").replaceAll("\u0003", spacing ? "\u2028" : "\n");
  const content = breaks(text.text).replace(/\n$/, "");
  const textStyle: Record<string, unknown> = { font: await fontFamily(style.font?.name, ctx), size };
  if (style.fillColor) textStyle.fill = hex(style.fillColor);
  if (style.tracking) textStyle.tracking = style.tracking;
  if (leadingOf(style)) textStyle.leading = leadingOf(style);
  if (style.fauxBold) textStyle.weight = 700;
  if (capsOf(style) !== "none") textStyle.caps = capsOf(style);
  // Kerning set to 0 isn't read: files also have it where nobody turned kerning off.
  if (style.ligatures === false) textStyle.features = { liga: false };
  if (spacing?.before) textStyle.spaceBefore = round(spacing.before * scale, 2);
  if (spacing?.after) textStyle.spaceAfter = round(spacing.after * scale, 2);
  const justification = text.paragraphStyle?.justification ?? text.paragraphStyleRuns?.[0]?.style.justification;
  if (justification && justification !== "left") textStyle.align = align[justification];

  // Gesso turns a layer around the centre of its box: put the box where Photoshop's matrix takes (px, py) to its place.
  const place = (w: number, h: number, px: number, py: number): Box => {
    const [cos, sin] = [Math.cos(Math.atan2(b, a)), Math.sin(Math.atan2(b, a))];
    const [dx, dy] = [w / 2 - px, h / 2 - py];
    return { x: tx + cos * dx - sin * dy - w / 2 - origin.x, y: ty + sin * dx + cos * dy - h / 2 - origin.y, w, h };
  };
  let frame: Box;
  let box: Record<string, unknown>;
  if (text.shapeType === "box" && text.boxBounds) {
    const [l = 0, t = 0, r = 0, btm = 0] = text.boxBounds;
    const [w, h] = [(r - l) * scale, (btm - t) * scale];
    const [cx, cy] = [a * ((l + r) / 2) + c * ((t + btm) / 2) + tx, b * ((l + r) / 2) + d * ((t + btm) / 2) + ty];
    frame = { x: cx - w / 2 - origin.x, y: cy - h / 2 - origin.y, w, h };
    box = { kind: "area", firstBaseline: firstBaseline(text) };
  } else {
    // Point text hangs from a point on its first baseline: the line's left end, middle or right end.
    const w = Math.max(1, (layer.right ?? 0) - (layer.left ?? 0));
    const h = Math.max(1, (layer.bottom ?? 0) - (layer.top ?? 0));
    const baseline = round(size * 0.8, 2);
    frame = place(w, h, textStyle.align === "center" ? w / 2 : textStyle.align === "end" ? w : 0, baseline);
    box = { kind: "point", firstBaseline: baseline };
  }
  const out: Record<string, unknown> = { ...base, type: "text", content, style: textStyle, box, frame: rounded(frame) };
  if (Math.abs(rotation) > 0.01) out.rotation = round(rotation, 2);
  if (text.styleRuns && text.styleRuns.length > 1) {
    let at = 0;
    const runs = [];
    for (const { length, style: own } of text.styleRuns) {
      const run: TextStyle = { ...shared, ...own };
      const piece = breaks(text.text.slice(at, at + length));
      at += length;
      const r: Record<string, unknown> = { text: piece };
      if (run.font?.name && run.font.name !== style.font?.name) r.font = await fontFamily(run.font.name, ctx);
      if (sizeOf(run) !== size) r.size = sizeOf(run);
      if (run.fillColor && hex(run.fillColor) !== textStyle.fill) r.fill = hex(run.fillColor);
      if ((run.tracking ?? 0) !== (style.tracking ?? 0)) r.tracking = run.tracking ?? 0;
      if (leadingOf(run) !== leadingOf(style)) r.leading = leadingOf(run) ?? round(sizeOf(run) * AUTO_LEADING, 2);
      if (Boolean(run.fauxBold) !== Boolean(style.fauxBold)) r.weight = run.fauxBold ? 700 : 400;
      if (capsOf(run) !== capsOf(style)) r.caps = capsOf(run);
      if ((run.ligatures ?? true) !== (style.ligatures ?? true)) r.features = { liga: run.ligatures ?? true };
      runs.push(r);
    }
    // Photoshop ends text with a paragraph mark Gesso doesn't keep.
    const last = runs[runs.length - 1]!;
    last.text = (last.text as string).replace(/\n$/, "");
    const kept = runs.filter((r) => r.text !== "");
    if (runs.map((r) => r.text).join("") === content && kept.some((r) => Object.keys(r).length > 1)) out.runs = kept;
  }
  return out as Layer;
}

/** The space between a text's paragraphs, from those it shows between: not above the first, nor below the last. */
function paragraphSpacing(text: NonNullable<PsdLayer["text"]>, ctx: Ctx, name: string): { before: number; after: number } | undefined {
  const styles = (text.paragraphStyleRuns ?? []).flatMap(({ length, style }, i, runs) => {
    const from = runs.slice(0, i).reduce((n, r) => n + r.length, 0);
    // A run can cover several paragraphs; one ends at each \r.
    const ends = text.text.slice(from, from + length).replace(/[\r\n]$/, "").match(/[\r\n]/g)?.length ?? 0;
    return Array.from({ length: ends + 1 }, () => ({ ...text.paragraphStyle, ...style }));
  });
  const shared = text.paragraphStyle ?? {};
  const [before, after] = styles.length ? [styles.slice(1).map((s) => s.spaceBefore ?? 0), styles.slice(0, -1).map((s) => s.spaceAfter ?? 0)] : [[shared.spaceBefore ?? 0], [shared.spaceAfter ?? 0]];
  if ([before, after].some((all) => all.some((v) => v !== all[0]))) ctx.warnings.push(`text "${name}" has paragraphs with different spacing; Gesso gives them all the first one's`);
  const out = { before: before[0] ?? 0, after: after[0] ?? 0 };
  return out.before || out.after ? out : undefined;
}

/**
 * How the file places a text box's first line. Photoshop 2027 measures it by the capitals and says so in the
 * text's frame; it also does that for text without a frame, which other programs write. A frame that says
 * nothing is from an older Photoshop, which measures by the "d".
 */
function firstBaseline(text: NonNullable<PsdLayer["text"]>): "ascent" | "cap-height" {
  // ag-psd's types capitalise this key; what it reads doesn't.
  const frame = text.textPath?.data as { baselineAlignment?: { flag?: number } } | undefined;
  return !frame || frame.baselineAlignment?.flag === 2 ? "cap-height" : "ascent";
}

/** The family a font asset registers for this PostScript name, adding the asset when the font is installed. */
async function fontFamily(postscriptName: string | undefined, ctx: Ctx): Promise<string> {
  const name = postscriptName ?? "ArialMT";
  const known = ctx.fonts.get(name);
  if (known) return known;
  const found = await ctx.options.findFont?.(name);
  const family = found?.family ?? name;
  ctx.fonts.set(name, family);
  if (found) {
    ctx.assets[`font-${slug(name)}`] = { uri: found.uri, kind: "font", family, postscriptName: name, ...(found.face ? { face: found.face } : {}) };
  } else {
    ctx.warnings.push(`font "${name}" isn't installed; text using it keeps its settings but renders in a fallback font until you add it (font_list, asset_import)`);
  }
  return family;
}

async function convertShape(layer: PsdLayer, base: Record<string, unknown>, origin: Box, ctx: Ctx): Promise<Layer | undefined> {
  const fill = layer.vectorStroke?.fillEnabled === false ? undefined : layer.vectorFill ? paint(layer.vectorFill) : undefined;
  const strokeContent = layer.vectorStroke?.strokeEnabled && layer.vectorStroke.content ? paint(layer.vectorStroke.content) : undefined;
  const vs = layer.vectorStroke;
  const width = vs?.lineWidth?.value ?? 1;
  // Dashes are counted in stroke widths, and only the first pair is kept.
  const [on, off] = (vs?.lineDashSet ?? []).map((v) => round(v.value * width, 2));
  const stroke = strokeContent
    ? {
        paint: strokeContent,
        width,
        ...(vs?.lineCapType && vs.lineCapType !== "butt" ? { cap: vs.lineCapType } : {}),
        ...(vs?.lineJoinType && vs.lineJoinType !== "miter" ? { join: vs.lineJoinType } : {}),
        ...(on !== undefined && (off ?? on) > 0 ? { dash: [on, off ?? on] } : {}),
      }
    : undefined;
  if (fill === null || strokeContent === null) return undefined;
  let paths = layer.vectorMask?.paths ?? [];
  // A shape that starts by subtracting is cut out of the whole canvas.
  if (paths[0]?.operation === "subtract") paths = [wholeCanvas(origin), ...paths];
  if (!paths.length) {
    // A fill layer without a vector mask covers the whole canvas.
    return { ...base, type: "shape", shape: { kind: "rect" }, ...(fill ? { fill } : {}), frame: { x: 0, y: 0, w: origin.w, h: origin.h } } as Layer;
  }
  const points = paths.flatMap((p) => p.knots.flatMap((k) => [[k.points[0]!, k.points[1]!], [k.points[2]!, k.points[3]!], [k.points[4]!, k.points[5]!]]));
  const xs = points.map((p) => p[0]!);
  const ys = points.map((p) => p[1]!);
  const frame = { x: Math.min(...xs) - origin.x, y: Math.min(...ys) - origin.y, w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  const shape = asRect(paths) ? { kind: "rect" } : { kind: "path", d: await outline(paths, frame.x + origin.x, frame.y + origin.y) };
  if (layer.vectorMask?.invert) ctx.warnings.push(`shape "${base.name}": inverted vector masks aren't supported; imported uninverted`);
  return { ...base, type: "shape", shape, ...(fill ? { fill } : {}), ...(stroke ? { stroke } : {}), frame: rounded(frame) } as Layer;
}

const wholeCanvas = ({ x, y, w, h }: Box): BezierPath => ({
  open: false,
  operation: "combine",
  fillRule: "non-zero",
  knots: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(([px, py]) => ({ linked: false, points: [px!, py!, px!, py!, px!, py!] })),
});

const PATH_OPS = { combine: "add", subtract: "subtract", intersect: "intersect", exclude: "exclude" } as const;

/**
 * A shape's outlines as one path. Photoshop combines a shape's parts by their operations, a subpath without one
 * belonging to the part before it, and fills each part by its own rule. Gesso's paths all fill by the non-zero rule.
 */
async function outline(paths: BezierPath[], ox: number, oy: number): Promise<string> {
  const parts: BezierPath[][] = [];
  for (const path of paths) {
    if (path.operation || !parts.length) parts.push([path]);
    else parts.at(-1)!.push(path);
  }
  const evenOdd = (part: BezierPath[]) => part.length > 1 && part[0]!.fillRule === "even-odd";
  const plain = parts.every((part, i) => (i === 0 || part[0]!.operation === "combine") && !evenOdd(part));
  if (plain || paths.some((p) => p.open)) return svgPath(paths, ox, oy);
  return combinePaths(parts.map((part) => ({ d: svgPath(part, ox, oy), evenOdd: evenOdd(part), op: PATH_OPS[part[0]!.operation ?? "combine"] })));
}

/** Four corner knots with no curves, on axis-aligned edges: a plain rectangle. */
function asRect(paths: BezierPath[]): boolean {
  if (paths.length !== 1 || paths[0]!.knots.length !== 4) return false;
  const knots = paths[0]!.knots;
  const straight = knots.every((k) => k.points[0] === k.points[2] && k.points[1] === k.points[3] && k.points[4] === k.points[2] && k.points[5] === k.points[3]);
  const xs = new Set(knots.map((k) => round(k.points[2]!, 2)));
  const ys = new Set(knots.map((k) => round(k.points[3]!, 2)));
  return straight && xs.size === 2 && ys.size === 2;
}

function svgPath(paths: BezierPath[], ox: number, oy: number): string {
  const f = (v: number) => round(v, 2);
  const parts: string[] = [];
  for (const path of paths) {
    const k = path.knots;
    if (!k.length) continue;
    const pt = (i: number, j: number) => `${f(k[i]!.points[j]! - ox)} ${f(k[i]!.points[j + 1]! - oy)}`;
    parts.push(`M ${pt(0, 2)}`);
    for (let i = 1; i < k.length; i++) parts.push(`C ${pt(i - 1, 4)} ${pt(i, 0)} ${pt(i, 2)}`);
    if (!path.open) parts.push(`C ${pt(k.length - 1, 4)} ${pt(0, 0)} ${pt(0, 2)} Z`);
  }
  return parts.join(" ");
}

async function convertSmart(layer: PsdLayer, base: Record<string, unknown>, origin: Box, ctx: Ctx): Promise<Layer | undefined> {
  const placed = layer.placedLayer!;
  const file = ctx.linked.get(placed.id);
  if (!file?.data) {
    ctx.warnings.push(`smart object "${base.name}" has no embedded file; imported as pixels`);
    return undefined;
  }
  const symbolId = `${ctx.options.idPrefix ?? ""}so-${slug(file.name ?? placed.id)}`.slice(0, 60);
  if (!ctx.symbols[symbolId]) {
    const isPsd = file.data.length > 4 && String.fromCharCode(...file.data.subarray(0, 4)) === "8BPS";
    if (isPsd) {
      const inner = await importPsd(file.data, {
        ...ctx.options,
        id: symbolId,
        assetDir: join(ctx.options.assetDir, symbolId),
        uriBase: `${ctx.options.uriBase}/${symbolId}`,
        idPrefix: `${ctx.options.idPrefix ?? ""}${symbolId}-`,
      });
      const board = inner.doc.artboards[0]!;
      Object.assign(ctx.assets, inner.doc.assets);
      Object.assign(ctx.symbols, inner.doc.symbols ?? {});
      ctx.warnings.push(...inner.warnings.map((w) => `in smart object "${base.name}": ${w}`));
      ctx.symbols[symbolId] = { id: symbolId, name: file.name?.replace(/\.psd$/i, "") ?? symbolId, size: [board.frame.w, board.frame.h], ...(board.background ? { background: board.background } : {}), layers: board.layers };
    } else {
      const meta = await sharp(file.data).metadata().catch(() => undefined);
      if (!meta?.width || !meta.height) {
        ctx.warnings.push(`smart object "${base.name}" holds a ${file.type ?? "file"} Gesso can't open; imported as pixels`);
        return undefined;
      }
      const assetId = `${symbolId}-image`;
      await writeFile(join(ctx.options.assetDir, `${assetId}.${meta.format === "jpeg" ? "jpg" : meta.format}`), file.data);
      ctx.assets[assetId] = { uri: `${ctx.options.uriBase}/${assetId}.${meta.format === "jpeg" ? "jpg" : meta.format}`, kind: "image", width: meta.width, height: meta.height };
      ctx.symbols[symbolId] = {
        id: symbolId,
        name: file.name ?? symbolId,
        size: [meta.width, meta.height],
        layers: [{ id: "image", name: "Image", type: "image", asset: assetId, fit: "fill", frame: { x: 0, y: 0, w: meta.width, h: meta.height } }],
      };
    }
  }
  const t = placed.nonAffineTransform ?? placed.transform;
  const quad = [0, 1, 2, 3].map((i) => [round(t[i * 2]! - origin.x, 2), round(t[i * 2 + 1]! - origin.y, 2)]) as [[number, number], [number, number], [number, number], [number, number]];
  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const frame = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  // A custom warp becomes a Gesso warp grid; other warp styles (arc, flag…) aren't supported.
  let warp: Array<Array<[number, number]>> | undefined;
  if (isWarped(placed.warp)) {
    const pw = placed.warp!;
    const mesh = pw.customEnvelopeWarp?.meshPoints;
    if (pw.style === "custom" && mesh?.length === 16 && pw.bounds) {
      warp = fromBezierMesh(mesh, { left: pw.bounds.left.value, top: pw.bounds.top.value, right: pw.bounds.right.value, bottom: pw.bounds.bottom.value });
    } else ctx.warnings.push(`smart object "${base.name}": the ${pw.style} warp isn't supported; placed by its corners`);
  }
  // An upright rectangle is just the frame; anything else is a corner pin.
  const upright = Math.abs(quad[0][1] - quad[1][1]) < 0.01 && Math.abs(quad[1][0] - quad[2][0]) < 0.01 && Math.abs(quad[2][1] - quad[3][1]) < 0.01 && Math.abs(quad[3][0] - quad[0][0]) < 0.01;
  // Smart filters come back as live Gesso filters where they match exactly.
  const filters: Filter[] = [];
  if (placed.filter?.enabled !== false) {
    for (const f of placed.filter?.list ?? []) {
      if (!f.enabled) continue;
      const mapped = fromPsdFilter(f, (mode) => BLEND[mode]);
      if (mapped) filters.push(mapped);
      else ctx.warnings.push(`smart object "${base.name}": the smart filter "${f.name}" isn't supported, so it was left out`);
    }
  }
  return { ...base, type: "smart", symbol: symbolId, ...(upright && warp ? {} : { quad }), ...(warp ? { warp } : {}), frame: rounded(frame), ...(filters.length ? { filters } : {}) } as Layer;
}

/** Real warps only: Photoshop also stores an untouched custom mesh, a regular grid, on plain smart objects. */
function isWarped(warp: NonNullable<PsdLayer["placedLayer"]>["warp"]): boolean {
  if (!warp?.style || warp.style === "none") return false;
  if (warp.style !== "custom") return true;
  const mesh = warp.customEnvelopeWarp?.meshPoints;
  const b = warp.bounds;
  if (!mesh || mesh.length !== 16 || !b) return true;
  const [l, t, r, btm] = [b.left.value, b.top.value, b.right.value, b.bottom.value];
  return mesh.some((p, i) => Math.abs(p.x - (l + ((r - l) * (i % 4)) / 3)) > 0.5 || Math.abs(p.y - (t + ((btm - t) * Math.floor(i / 4)) / 3)) > 0.5);
}

async function convertAdjustment(adj: NonNullable<PsdLayer["adjustment"]>, id: string, ctx: Ctx): Promise<Adjustment | undefined> {
  const balance = (v?: { cyanRed: number; magentaGreen: number; yellowBlue: number }) => (v && (v.cyanRed || v.magentaGreen || v.yellowBlue) ? ([v.cyanRed, v.magentaGreen, v.yellowBlue] as [number, number, number]) : undefined);
  const cmyk = (v?: { c: number; m: number; y: number; k: number }) => (v && (v.c || v.m || v.y || v.k) ? ([v.c, v.m, v.y, v.k] as [number, number, number, number]) : undefined);
  const mix = (v?: { red: number; green: number; blue: number; constant: number }) => (v ? ([v.red, v.green, v.blue, v.constant] as [number, number, number, number]) : undefined);
  const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  switch (adj.type) {
    case "brightness/contrast":
      return { kind: "brightness-contrast", brightness: adj.brightness ?? 0, contrast: adj.contrast ?? 0 };
    case "hue/saturation": {
      const ranges = defined(
        Object.fromEntries(
          (["reds", "yellows", "greens", "cyans", "blues", "magentas"] as const).map((r) => {
            const c = adj[r];
            return [r, c && (c.hue || c.saturation || c.lightness) ? { hue: c.hue, saturation: c.saturation, lightness: c.lightness } : undefined];
          }),
        ),
      );
      return { kind: "hue-saturation", hue: adj.master?.hue ?? 0, saturation: adj.master?.saturation ?? 0, lightness: adj.master?.lightness ?? 0, ...(Object.keys(ranges).length ? { ranges } : {}) };
    }
    case "curves": {
      const curve = (c?: Array<{ input: number; output: number }>) => (c && c.length >= 2 ? c.map((p) => [p.input, p.output] as [number, number]) : undefined);
      const extra = defined({ red: curve(adj.red), green: curve(adj.green), blue: curve(adj.blue) });
      return { kind: "curves", points: curve(adj.rgb) ?? [[0, 0], [255, 255]], ...extra };
    }
    case "gradient map":
      if (adj.gradientType !== "solid" || (adj.colorStops?.length ?? 0) < 2) return undefined;
      return {
        kind: "gradient-map",
        stops: adj.colorStops!.map((s) => ({ offset: round(s.location, 4), color: hex(s.color) })),
        ...(adj.reverse ? { reverse: true } : {}),
      };
    case "levels": {
      // Photoshop writes every channel; the edited one is the one that isn't left at its defaults.
      const edited = (l?: { shadowInput: number; highlightInput: number; midtoneInput: number; shadowOutput: number; highlightOutput: number }) =>
        !!l && (l.shadowInput !== 0 || l.highlightInput !== 255 || Math.abs(l.midtoneInput - 1) > 0.001 || l.shadowOutput !== 0 || l.highlightOutput !== 255);
      const channel = (["rgb", "red", "green", "blue"] as const).find((c) => edited(adj[c])) ?? (adj.rgb ? "rgb" : undefined);
      if (!channel) return undefined;
      const l = adj[channel]!;
      return { kind: "levels", ...(channel === "rgb" ? {} : { channel }), inputBlack: l.shadowInput, inputWhite: l.highlightInput, gamma: round(l.midtoneInput, 4), outputBlack: l.shadowOutput, outputWhite: l.highlightOutput };
    }
    case "exposure":
      return {
        kind: "exposure",
        exposure: round(adj.exposure ?? 0, 4),
        ...defined({ offset: adj.offset ? round(adj.offset, 4) : undefined, gamma: adj.gamma && Math.abs(adj.gamma - 1) > 0.0001 ? round(adj.gamma, 4) : undefined }),
      };
    case "vibrance":
      return { kind: "vibrance", vibrance: adj.vibrance ?? 0, ...(adj.saturation ? { saturation: adj.saturation } : {}) };
    case "color balance":
      return { kind: "color-balance", ...defined({ shadows: balance(adj.shadows), midtones: balance(adj.midtones), highlights: balance(adj.highlights) }), preserveLuminosity: adj.preserveLuminosity ?? true };
    case "black & white":
      return {
        kind: "black-white",
        ...defined({ reds: adj.reds, yellows: adj.yellows, greens: adj.greens, cyans: adj.cyans, blues: adj.blues, magentas: adj.magentas }),
        ...(adj.useTint && adj.tintColor ? { tint: hex(adj.tintColor) } : {}),
      };
    case "photo filter":
      return { kind: "photo-filter", color: hex(adj.color), density: adj.density ?? 25, preserveLuminosity: adj.preserveLuminosity ?? true };
    case "channel mixer":
      return adj.monochrome ? { kind: "channel-mixer", monochrome: mix(adj.gray) ?? [40, 40, 20, 0] } : { kind: "channel-mixer", ...defined({ red: mix(adj.red), green: mix(adj.green), blue: mix(adj.blue) }) };
    case "color lookup": {
      if (!adj.lut3DFileData || (adj.lutFormat && adj.lutFormat !== "cube")) return undefined;
      const assetId = `${ctx.options.idPrefix ?? ""}${id}-lut`;
      await writeFile(join(ctx.options.assetDir, `${assetId}.cube`), adj.lut3DFileData);
      ctx.assets[assetId] = { uri: `${ctx.options.uriBase}/${assetId}.cube`, kind: "lut", ...(adj.lut3DFileName ? { description: adj.lut3DFileName } : {}) };
      return { kind: "color-lookup", lut: assetId };
    }
    case "invert":
      return { kind: "invert" };
    case "posterize":
      return { kind: "posterize", levels: Math.max(2, adj.levels ?? 4) };
    case "threshold":
      return { kind: "threshold", level: Math.min(255, Math.max(1, adj.level ?? 128)) };
    case "selective color": {
      const ranges = defined(Object.fromEntries((["reds", "yellows", "greens", "cyans", "blues", "magentas", "whites", "neutrals", "blacks"] as const).map((r) => [r, cmyk(adj[r])])));
      return { kind: "selective-color", mode: adj.mode ?? "relative", ...ranges };
    }
  }
  return undefined;
}

/** Photoshop's blending ranges as Blend If, when they hide anything: grey first, else the first channel that does. */
function convertBlendIf(ranges: PsdLayer["blendingRanges"]): Layer["blendIf"] | undefined {
  if (!ranges) return undefined;
  const open = (r?: number[]) => !r || (r[0] === 0 && r[1] === 0 && r[2] === 255 && r[3] === 255);
  const range = (r?: number[]) => (open(r) ? undefined : (r!.slice(0, 4) as [number, number, number, number]));
  const pairs: Array<[NonNullable<Layer["blendIf"]>["channel"], number[] | undefined, number[] | undefined]> = [
    ["gray", ranges.compositeGrayBlendSource, ranges.compositeGraphBlendDestinationRange],
    ...(["red", "green", "blue"] as const).map((c, i) => [c, ranges.ranges[i]?.sourceRange, ranges.ranges[i]?.destRange] as [NonNullable<Layer["blendIf"]>["channel"], number[] | undefined, number[] | undefined]),
  ];
  const found = pairs.find(([, a, b]) => !open(a) || !open(b));
  if (!found) return undefined;
  const [channel, a, b] = found;
  return { ...(channel === "gray" ? {} : { channel }), ...(range(a) ? { this: range(a) } : {}), ...(range(b) ? { underlying: range(b) } : {}) };
}

function convertEffects(layer: PsdLayer, ctx: Ctx): Effect[] {
  const fx = layer.effects!;
  if (fx.disabled) return [];
  const out: Effect[] = [];
  const on = <T extends { enabled?: boolean }>(list: T[] | T | undefined) => (Array.isArray(list) ? list : list ? [list] : []).filter((e) => e.enabled !== false);
  const spread = (v?: { value: number }) => (v?.value ? { spread: round(v.value / 100, 2) } : {});
  for (const e of on(fx.dropShadow)) {
    out.push({ kind: "drop-shadow", color: hex(e.color), opacity: round(e.opacity ?? 0.75, 3), angle: e.angle ?? 120, distance: e.distance?.value ?? 0, size: e.size?.value ?? 0, ...spread(e.choke) });
  }
  for (const e of on(fx.outerGlow)) out.push({ kind: "outer-glow", color: hex(e.color), opacity: round(e.opacity ?? 0.75, 3), size: e.size?.value ?? 0, ...spread(e.choke) });
  for (const e of on(fx.stroke)) {
    if (e.fillType && e.fillType !== "color") ctx.warnings.push(`layer "${layer.name}": gradient and pattern strokes import as solid colour`);
    out.push({ kind: "stroke", color: hex(e.color), width: e.size?.value ?? 1, position: e.position ?? "outside", ...(e.opacity !== undefined && e.opacity < 1 ? { opacity: round(e.opacity, 3) } : {}) });
  }
  const blendOf = (mode: string | undefined, fallback: string) => (mode && mode !== fallback && BLEND[mode] ? { blend: BLEND[mode] } : {});
  const opacityOf = (o: number | undefined, fallback: number) => (o !== undefined && Math.abs(o - fallback) > 0.001 ? { opacity: round(o, 3) } : {});
  for (const e of on(fx.solidFill)) out.push({ kind: "color-overlay", color: hex(e.color), ...opacityOf(e.opacity, 1), ...blendOf(e.blendMode, "normal") });
  for (const e of on(fx.innerShadow)) {
    out.push({ kind: "inner-shadow", color: hex(e.color), opacity: round(e.opacity ?? 0.75, 3), angle: e.angle ?? 120, distance: e.distance?.value ?? 0, size: e.size?.value ?? 0, ...(e.choke?.value ? { choke: round(e.choke.value / 100, 2) } : {}), ...blendOf(e.blendMode, "multiply") });
  }
  for (const e of on(fx.innerGlow)) {
    out.push({ kind: "inner-glow", color: hex(e.color), opacity: round(e.opacity ?? 0.75, 3), size: e.size?.value ?? 0, ...(e.choke?.value ? { choke: round(e.choke.value / 100, 2) } : {}), ...(e.source === "center" ? { source: "center" as const } : {}), ...blendOf(e.blendMode, "screen") });
  }
  for (const e of on(fx.bevel)) {
    const style = ({ "inner bevel": "inner-bevel", "outer bevel": "outer-bevel", emboss: "emboss", "pillow emboss": "pillow-emboss" } as const)[e.style as "inner bevel"];
    if (!style) ctx.warnings.push(`layer "${layer.name}": stroke emboss imports as an inner bevel`);
    out.push({
      kind: "bevel",
      style: style ?? "inner-bevel",
      depth: e.strength ?? 100,
      direction: e.direction === "down" ? "down" : "up",
      size: e.size?.value ?? 5,
      ...(e.soften?.value ? { soften: e.soften.value } : {}),
      angle: e.angle ?? 120,
      altitude: e.altitude ?? 30,
      highlight: hex(e.highlightColor),
      highlightOpacity: round(e.highlightOpacity ?? 0.75, 3),
      shadow: hex(e.shadowColor),
      shadowOpacity: round(e.shadowOpacity ?? 0.75, 3),
    });
  }
  for (const e of on(fx.satin)) {
    out.push({ kind: "satin", color: hex(e.color), opacity: round(e.opacity ?? 0.5, 3), angle: e.angle ?? 19, distance: e.distance?.value ?? 11, size: e.size?.value ?? 14, ...(e.invert ? { invert: true } : {}), ...blendOf(e.blendMode, "multiply") });
  }
  for (const e of on(fx.gradientOverlay)) {
    const g = e.gradient;
    if (!g || g.type !== "solid" || g.colorStops.length < 2) {
      ctx.warnings.push(`layer "${layer.name}": a noise gradient overlay isn't supported; left out`);
      continue;
    }
    const style = e.type === "radial" || e.type === "reflected" ? e.type : "linear";
    if (e.type && e.type !== style) ctx.warnings.push(`layer "${layer.name}": ${e.type} gradient overlays import as linear`);
    out.push({
      kind: "gradient-overlay",
      stops: g.colorStops.map((st) => ({ offset: round(st.location, 4), color: hex(st.color) })),
      angle: e.angle ?? 90,
      ...(style !== "linear" ? { style } : {}),
      ...(e.scale && e.scale !== 100 ? { scale: Math.min(150, Math.max(10, e.scale)) } : {}),
      ...(e.reverse ? { reverse: true } : {}),
      ...opacityOf(e.opacity, 1),
      ...blendOf(e.blendMode, "normal"),
    });
  }
  if (on(fx.patternOverlay as never).length) ctx.warnings.push(`layer "${layer.name}": pattern overlays can't be read from PSD files yet; left out`);
  return out;
}

/**
 * Photoshop layer masks have their own bounds and a colour outside them; Gesso masks cover the layer's box, which for
 * groups and adjustments is the artboard. Photoshop gives every new adjustment an all-white mask, which hides nothing.
 */
async function convertMask(layer: PsdLayer, id: string, bounds: Box, origin: Box, ctx: Ctx) {
  const m = layer.mask!;
  const box = bounds.w > 0 && bounds.h > 0 && !layer.adjustment && !layer.children ? bounds : { x: 0, y: 0, w: origin.w, h: origin.h };
  const fill = m.defaultColor ?? 0;
  const canvas = Buffer.alloc(Math.round(box.w) * Math.round(box.h), fill);
  const data = m.imageData!;
  const mx = (m.left ?? 0) - origin.x - box.x;
  const my = (m.top ?? 0) - origin.y - box.y;
  for (let y = 0; y < data.height; y++) {
    const ty = y + my;
    if (ty < 0 || ty >= box.h) continue;
    for (let x = 0; x < data.width; x++) {
      const tx = x + mx;
      if (tx < 0 || tx >= box.w) continue;
      canvas[ty * Math.round(box.w) + tx] = data.data[(y * data.width + x) * 4]!;
    }
  }
  if (canvas.every((v) => v === 255)) return undefined;
  const assetId = `${ctx.options.idPrefix ?? ""}${id}-mask`;
  const png = await sharp(canvas, { raw: { width: Math.round(box.w), height: Math.round(box.h), channels: 1 } }).png().toBuffer();
  await writeFile(join(ctx.options.assetDir, `${assetId}.png`), png);
  ctx.assets[assetId] = { uri: `${ctx.options.uriBase}/${assetId}.png`, kind: "mask", width: Math.round(box.w), height: Math.round(box.h) };
  if (layer.mask?.disabled) ctx.warnings.push(`layer "${layer.name}": its mask was disabled in Photoshop; imported as enabled`);
  return { kind: "raster", asset: assetId };
}

async function saveImage(id: string, image: NonNullable<PsdLayer["imageData"]>, ctx: Ctx): Promise<string> {
  const assetId = `${ctx.options.idPrefix ?? ""}${id}-pixels`;
  const file = `${assetId}.png`;
  ctx.assets[assetId] = { uri: `${ctx.options.uriBase}/${file}`, kind: "image", width: image.width, height: image.height };
  ctx.pending.push(
    sharp(Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength), { raw: { width: image.width, height: image.height, channels: 4 } })
      .png()
      .toBuffer()
      .then((png) => writeFile(join(ctx.options.assetDir, file), png)),
  );
  return assetId;
}

/** Fill or stroke content as a Gesso paint; null when it's a pattern or noise gradient. */
function paint(content: VectorContent): Paint | null {
  if (content.type === "color") return hex(content.color);
  if (content.type === "solid") {
    const stops = content.colorStops.map((s) => {
      const opacity = nearest(content.opacityStops, s.location)?.opacity ?? 1;
      return { offset: round(s.location, 4), color: hex(s.color, opacity) };
    });
    if (stops.length < 2) return stops[0]?.color ?? null;
    return content.style === "radial" ? { kind: "radial-gradient", stops } : { kind: "linear-gradient", angle: content.angle ?? 90, stops };
  }
  return null;
}

const nearest = <T extends { location: number }>(list: T[], at: number) => list.reduce<T | undefined>((best, s) => (!best || Math.abs(s.location - at) < Math.abs(best.location - at) ? s : best), undefined);

function hex(color: PsdColor | undefined, opacity = 1): string {
  const c = (color ?? { r: 0, g: 0, b: 0 }) as { r?: number; g?: number; b?: number };
  const h = (v: number | undefined) => Math.max(0, Math.min(255, Math.round(v ?? 0))).toString(16).padStart(2, "0").toUpperCase();
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${opacity < 1 ? h(opacity * 255) : ""}`;
}

function uniqueId(name: string, ctx: Ctx, fallback: string, taken = ctx.ids): string {
  const base = slug(name) || fallback;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

const round = (v: number, places: number) => Math.round(v * 10 ** places) / 10 ** places;
const rounded = (b: Box) => ({ x: round(b.x, 2), y: round(b.y, 2), w: round(b.w, 2), h: round(b.h, 2) });

