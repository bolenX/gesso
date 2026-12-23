import { createHash } from "node:crypto";
import { adjustmentAssets, displayRuns, FONT_FEATURES, gradientAngle, isPrimitive, strokeCap, xmpPacket, type AdjustmentLayer, type Artboard, type BlendMode, paintColor, type Doc, type Effect, type Layer, type Paint, type Shape, type TextLayer, type TextRun } from "@gesso/core";
import { compose, defaultAssetLoader, fontFor, loadFonts, postscriptName, renderArtboard, renderLayerParts, resolveFrame, settleDoc, transformPoint, type Affine, type AssetLoader, type Box, type Backdrop, type LayerPart, type LoadedFont, type Rendered } from "@gesso/render";
import {
  writePsdUint8Array,
  type AdjustmentLayer as PsdAdjustment,
  type BezierKnot,
  type BlendMode as PsdBlendMode,
  type Layer as PsdLayer,
  type LayerEffectsInfo,
  type LinkedFile,
  type Filter as PsdFilter,
  type Psd,
  type VectorContent,
} from "ag-psd";
import sharp from "sharp";
import { toPsdFilter } from "./smartFilters.js";
import { toBezierMesh } from "./warp.js";

// PSD encoder. Writes both forms the spec asks for: parametric data (artboards,
// live text, adjustment layers, shape layers with vector masks) and Gesso's own
// rendered pixels, so the file looks right before Photoshop re-renders text.
// Smart layers become embedded smart objects: each symbol is written as its own
// PSD inside the file and placed with its corner pin, so double-clicking it in
// Photoshop opens the symbol with its live layers; a symbol that only holds a photo
// embeds the photo's own file instead. Image layers whose filters all
// exist in Photoshop become smart objects with live smart filters; distorted (quad)
// layers become smart objects pinned by their corners, and warped layers smart
// objects with a custom warp, so text and shapes inside stay editable. Filters
// Photoshop has no match for are baked into the layer's pixels.
// Files carry an sRGB profile, the colour space Gesso renders in.

export type PsdOptions = {
  loader?: AssetLoader;
  /** Wrap each Gesso artboard in a PSD artboard (default). Off writes one plain canvas. */
  artboards?: boolean;
};
export type PsdResult = {
  bytes: Uint8Array;
  warnings: string[];
  /** Each artboard flattened, as rendered for the PSD's composite; reuse them instead of rendering again. */
  flats: Rendered[];
  /** Why an artboard's live layers can look different from Gesso's own render, by artboard: what Photoshop has no way to say. */
  known: Record<string, string[]>;
};

export async function writePsd(doc: Doc, options: PsdOptions = {}): Promise<PsdResult> {
  doc = await settleDoc(doc, options);
  const bounds = unionBounds(doc.artboards);
  const width = Math.round(bounds.right - bounds.left);
  const height = Math.round(bounds.bottom - bounds.top);
  // The flattened preview: white between artboards, where programs that show only the preview would put black.
  const composite = new Uint8Array(width * height * 4).fill(255);
  const warnings: string[] = [];
  const children: PsdLayer[] = [];
  const asArtboards = options.artboards ?? true;
  if (!asArtboards && doc.artboards.length !== 1) throw new Error("A PSD without artboards holds exactly one artboard");

  const luts = new Map<string, Uint8Array>();
  for (const id of new Set(allLayers(doc).flatMap((l) => (l.type === "adjustment" ? adjustmentAssets(l.adjustment) : [])))) {
    const asset = doc.assets[id];
    if (asset) luts.set(id, await (options.loader ?? defaultAssetLoader())(asset));
  }

  const { fonts } = await loadFonts(doc, options.loader);

  // Each placed symbol is written once as an embedded PSD.
  const linkedFiles: LinkedFile[] = [];
  const symbolFiles: Ctx["symbolFiles"] = new Map();
  /** What will look different inside smart objects, wherever they're placed. */
  const nested: string[] = [];
  for (const symbolId of placedSymbols(doc)) {
    const symbol = doc.symbols![symbolId]!;
    const photo = await photoFile(symbol, doc, options.loader ?? defaultAssetLoader());
    if (photo) {
      const id = guid(`symbol:${symbol.id}`);
      symbolFiles.set(symbol.id, { id, density: photo.density });
      linkedFiles.push({ id, name: `${symbol.name.replace(/\.(jpe?g|png)$/i, "")}.${photo.ext}`, type: photo.type, creator: "\0\0\0\0", data: photo.data });
      continue;
    }
    const inner: Doc = {
      id: symbol.id,
      revision: doc.revision,
      assets: doc.assets,
      ...(doc.symbols ? { symbols: doc.symbols } : {}),
      artboards: [
        {
          id: symbol.id,
          name: symbol.name,
          frame: { x: 0, y: 0, w: symbol.size[0], h: symbol.size[1] },
          ...(symbol.background ? { background: symbol.background } : {}),
          layers: symbol.layers,
        },
      ],
    };
    const result = await writePsd(inner, { ...options, artboards: false });
    warnings.push(...result.warnings.map((w) => `symbol "${symbol.id}": ${w}`));
    nested.push(...Object.values(result.known).flat());
    const id = guid(`symbol:${symbol.id}`);
    symbolFiles.set(symbol.id, { id });
    linkedFiles.push({ id, name: `${symbol.name}.psd`, type: "8BPS", creator: "8BIM", data: result.bytes });
  }

  const flats: Rendered[] = [];
  const known: PsdResult["known"] = {};
  // Layers are written from a copy whose translucent colours are opaque, with the transparency in the fill opacity.
  const live = { ...doc, artboards: doc.artboards.map((a) => ({ ...a, layers: opaqueColours(a.layers, warnings) })) };
  for (const artboard of live.artboards) {
    const ox = Math.round(artboard.frame.x - bounds.left);
    const oy = Math.round(artboard.frame.y - bounds.top);
    const rendered = await renderArtboard(doc, artboard.id, options.loader ? { loader: options.loader } : {});
    blit(composite, width, rendered.pixels, rendered.width, rendered.height, ox, oy);
    flats.push(rendered);

    const { parts, width: artboardWidth, warnings: w } = await renderLayerParts(live, artboard.id, { ...(options.loader ? { loader: options.loader } : {}), ...(rendered.masks?.size ? { masks: rendered.masks } : {}) });
    warnings.push(...w.map((msg) => `${artboard.id}: ${msg}`));
    const embedded = await embedLayers(live, artboard, parts, ox, oy, options, linkedFiles, warnings, nested);
    const ctx: Ctx = { doc: live, parts, ox, oy, width: artboardWidth, warnings, symbolFiles, artboard: artboard.id, luts, fonts, embedded, known: [] };

    const ctxBackdrops = rendered.backdrops ?? new Map();
    ctx.backdrops = ctxBackdrops;
    const layers = artboard.layers.flatMap((layer) => withBackdrop(layer, ctx));
    const different = [...ctx.known, ...nested];
    if (different.length) known[artboard.id] = different;
    if (artboard.background) layers.unshift(backgroundLayer(artboard, ox, oy));
    if (!asArtboards) {
      children.push(...layers);
      continue;
    }
    children.push({
      name: artboard.name,
      opened: true,
      artboard: {
        rect: { top: oy, left: ox, bottom: oy + Math.round(artboard.frame.h), right: ox + Math.round(artboard.frame.w) },
        ...(artboard.preset ? { presetName: artboard.preset } : {}),
      },
      children: layers,
    });
  }

  // A file nothing here uses would be left-over data: a symbol only placed inside another, or one written as pixels.
  const used = new Set(placedIds(children));
  const files = linkedFiles.filter((f) => used.has(f.id));
  const psd: Psd = {
    width,
    height,
    imageData: { width, height, data: composite },
    ...(asArtboards ? { artboards: { count: doc.artboards.length } } : {}),
    ...(files.length ? { linkedFiles: files } : {}),
    imageResources: { xmpMetadata: xmpPacket(doc.id, doc.revision) },
    children,
  };
  if (doc.unknown?.length) warnings.push("opaque PSD blocks are not written yet; they were dropped");
  const bytes = withIccProfile(writePsdUint8Array(psd, { invalidateTextLayers: true, noBackground: true }), await srgbProfile());
  return { bytes, warnings, flats, known };
}

/**
 * The layers with flat translucent colours made opaque and their transparency moved to the layer's fill opacity:
 * Photoshop's colours have no alpha, so that's how a semi-transparent shape or text stays live. A shape whose fill
 * and stroke can't share one fill opacity becomes a group of two shapes. Distorted layers are embedded as
 * documents of their own, which come through here in turn.
 */
function opaqueColours(layers: Layer[], warnings: string[]): Layer[] {
  return layers.map((layer, i): Layer => {
    if (layer.type === "group") return { ...layer, children: opaqueColours(layer.children, warnings) };
    if (layer.quad || layer.warp) return layer;
    const clipBase = !layer.clip && layers[i + 1]?.clip === true;
    const faded = (fade: number, changes: object): Layer => {
      const effects = layer.effects?.map((e) => fadedEffect(e, fade));
      return { ...layer, ...changes, fillOpacity: (layer.fillOpacity ?? 1) * fade, ...(effects ? { effects } : {}) } as Layer;
    };
    const asPixels = (what: string) => {
      warnings.push(`${layer.type} "${layer.id}" is written as pixels: ${what}`);
      return layer;
    };

    if (layer.type === "text") {
      const colours = [layer.style.fill === undefined ? "#000000" : paintColor(layer.style.fill), ...(layer.runs ?? []).flatMap((r) => r.fill ?? [])];
      const fade = alpha(colours[0]!);
      if (fade === 1 || !colours.every((c) => alpha(c) === fade) || clipBase) return layer;
      return faded(fade, { style: { ...layer.style, fill: opaque(colours[0]!) }, ...(layer.runs ? { runs: layer.runs.map((r) => (r.fill ? { ...r, fill: opaque(r.fill) } : r)) } : {}) });
    }
    if (layer.type !== "shape") return layer;
    const { fill, stroke } = layer;
    const [fillAlpha, strokeAlpha] = [typeof fill === "string" ? alpha(fill) : 1, stroke && typeof stroke.paint === "string" ? alpha(stroke.paint) : 1];
    if (fillAlpha === 1 && strokeAlpha === 1) return layer;
    if (clipBase) return asPixels("layers are clipped to it and its colour is semi-transparent. Use an opaque colour and the layer's opacity to keep it live");
    if (!fill || !stroke) return faded(fillAlpha * strokeAlpha, fill ? { fill: opaque(fill as string) } : { stroke: { ...stroke!, paint: opaque(stroke!.paint as string) } });
    if (layer.clip) return asPixels("its fill or stroke is semi-transparent and it's clipped to another layer. Draw the fill and the stroke as two layers to keep them live");

    // Both, not equally opaque: one shape each, on the same outline, in a group that takes everything else.
    const { shape } = layer;
    const group: Record<string, unknown> = { ...layer };
    for (const key of ["shape", "fill", "stroke"]) delete group[key];
    const piece = (part: string, paint: object, fade: number): Layer =>
      ({ id: `${layer.id}:${part}`, name: `${layer.name} ${part}`, type: "shape", shape, ...paint, ...(fade < 1 ? { fillOpacity: fade } : {}), frame: { anchor: "top-left", w: "100%", h: "100%" } }) as Layer;
    return {
      ...group,
      type: "group",
      isolation: "isolate",
      children: [
        piece("fill", { fill: typeof fill === "string" ? opaque(fill) : fill }, fillAlpha),
        piece("stroke", { stroke: { ...stroke, paint: typeof stroke.paint === "string" ? opaque(stroke.paint) : stroke.paint } }, strokeAlpha),
      ],
    } as Layer;
  });
}

/** The colour without its alpha. */
const opaque = (colour: string) => colour.slice(0, 7);

/** An effect as it looks on a layer drawn at `fade`: fill opacity doesn't fade effects, but a translucent colour did. */
function fadedEffect(e: Effect, fade: number): Effect {
  if (e.kind === "background-blur") return e;
  if (e.kind === "bevel") return { ...e, highlightOpacity: (e.highlightOpacity ?? 0.75) * fade, shadowOpacity: (e.shadowOpacity ?? 0.75) * fade };
  const usual = { "drop-shadow": 0.35, "outer-glow": 0.75, "inner-shadow": 0.75, "inner-glow": 0.75, satin: 0.5 }[e.kind as string] ?? 1;
  return { ...e, opacity: (e.opacity ?? usual) * fade };
}

/** Per-artboard state. Part pixels are artboard-sized; ox/oy place them in the document. */
type Ctx = {
  doc: Doc;
  parts: Map<string, LayerPart>;
  ox: number;
  oy: number;
  width: number;
  warnings: string[];
  /** The embedded file of each symbol, and the photo's pixels per inch when it's a photo's own file. */
  symbolFiles: Map<string, { id: string; density?: number }>;
  artboard: string;
  /** Background blurs from the flattened render, baked into pixel layers. */
  backdrops?: Map<string, Backdrop>;
  /** .cube files for Color Lookup layers, by asset id; Photoshop keeps the LUT inside the layer. */
  luts: Map<string, Uint8Array>;
  /** The document's fonts, for the names Photoshop finds them by. */
  fonts: LoadedFont[];
  /** Layers written as smart objects (live smart filters, or a corner pin), by layer id. */
  embedded: Map<string, Placed>;
  /** What will look different in Photoshop, for PsdResult.known. */
  known: string[];
};

type Placed = NonNullable<PsdLayer["placedLayer"]>;

/**
 * Finds the layers that become smart objects in this artboard and writes each one's content as an embedded PSD:
 * layers whose filters all have Photoshop smart filters, and layers distorted with a quad. The content is the
 * layer undistorted and unfiltered at its own size; the outer layer keeps Gesso's pixels, opacity, blend, mask and effects.
 */
async function embedLayers(doc: Doc, artboard: Artboard, parts: Map<string, LayerPart>, ox: number, oy: number, options: PsdOptions, linkedFiles: LinkedFile[], warnings: string[], nested: string[]) {
  const out = new Map<string, Placed>();
  const visit = async (layers: Layer[]) => {
    for (const layer of layers) {
      if (layer.type === "group") {
        await visit(layer.children);
        continue;
      }
      const part = parts.get(layer.id);
      if (!part || layer.type === "smart" || layer.type === "adjustment") continue;
      const plain = !layer.quad && !layer.warp && !layer.rotation && !layer.flip && !layer.skew;
      const mapped = plain && layer.filters?.length ? layer.filters.map((f) => toPsdFilter(f, psdBlend)) : undefined;
      const live = mapped?.every(Boolean) ? (mapped as PsdFilter[]) : undefined;
      if (mapped && !live) {
        const missing = layer.filters!.filter((_, i) => !mapped[i]).map((f) => f.kind);
        warnings.push(`${artboard.id}: ${layer.type} "${layer.id}" has filters Photoshop can't keep live (${[...new Set(missing)].join(", ")}), so ${layer.type === "image" ? "its filters are baked into its pixels" : "it's written as pixels"}`);
      } else if (!mapped && layer.filters?.length && layer.type !== "image" && !layer.quad && !layer.warp) {
        warnings.push(`${artboard.id}: ${layer.type} "${layer.id}" is turned and has filters, so it's written as pixels`);
      }
      const pinned = !!layer.quad && !layer.warp && part.quad?.length === 4;
      const warped = !!layer.warp && !layer.quad;
      if (layer.warp && layer.quad) warnings.push(`${artboard.id}: "${layer.id}" is both distorted and warped, so it's written as pixels`);
      if (!live && !pinned && !warped) continue;
      const box = part.frame ?? part.box;
      // Letters and strokes reach past their box, so a filtered one gets room around it; a pinned one is its box.
      const room = !live ? 0 : layer.type === "text" ? Math.ceil(part.fontSize ?? layer.style.size) : layer.type === "shape" ? Math.ceil(layer.stroke?.width ?? 0) : 0;
      const [w, h] = [Math.max(1, Math.round(box.w)) + room * 2, Math.max(1, Math.round(box.h)) + room * 2];
      const inner: Record<string, unknown> = { ...layer, frame: { x: room, y: room, w: w - room * 2, h: h - room * 2 } };
      for (const key of ["quad", "warp", "opacity", "blend", "mask", "clip", "blendIf", "effects", "fillOpacity", "visible", "rotation", "flip", "skew"]) delete inner[key];
      if (live) delete inner.filters;
      const content: Doc = {
        id: `${doc.id}-${layer.id}`,
        revision: doc.revision,
        assets: doc.assets,
        ...(doc.symbols ? { symbols: doc.symbols } : {}),
        artboards: [{ id: layer.id, name: layer.name, frame: { x: 0, y: 0, w, h }, layers: [inner as Layer] }],
      };
      const result = await writePsd(content, { ...options, artboards: false });
      warnings.push(...result.warnings.map((w) => `${artboard.id}: inside "${layer.id}": ${w}`));
      nested.push(...Object.values(result.known).flat());
      const id = guid(`embed:${doc.id}:${artboard.id}:${layer.id}`);
      linkedFiles.push({ id, name: `${layer.name}.psd`, type: "8BPS", creator: "8BIM", data: result.bytes });
      const [left, top] = [box.x - room, box.y - room];
      const corners = pinned ? part.quad! : [[left, top], [left + w, top], [left + w, top + h], [left, top + h]];
      const transform = corners.flatMap(([x, y]) => [x! + ox, y! + oy]);
      out.set(layer.id, {
        id,
        placed: guid(`placed:${artboard.id}:${layer.id}`),
        type: "raster",
        transform,
        nonAffineTransform: transform,
        width: w,
        height: h,
        ...(warped ? { warp: customWarp(layer.warp!, w, h) } : {}),
        ...(live ? { filter: smartFilters(live) } : {}),
      });
    }
  };
  await visit(artboard.layers);
  return out;
}

const placedIds = (layers: PsdLayer[]): string[] => layers.flatMap((l) => [...(l.placedLayer ? [l.placedLayer.id] : []), ...placedIds(l.children ?? [])]);

const smartFilters = (list: PsdFilter[]): Placed["filter"] => ({ enabled: true, validAtPosition: true, maskEnabled: false, maskLinked: false, maskExtendWithWhite: true, list });

/** A warp grid as Photoshop's custom warp, over content of this size. */
function customWarp(warp: NonNullable<Layer["warp"]>, w: number, h: number): Placed["warp"] {
  const px = (value: number) => ({ units: "Pixels" as const, value });
  return {
    style: "custom",
    value: 0,
    perspective: 0,
    perspectiveOther: 0,
    rotate: "horizontal",
    bounds: { top: px(0), left: px(0), bottom: px(h), right: px(w) },
    uOrder: 4,
    vOrder: 4,
    customEnvelopeWarp: { meshPoints: toBezierMesh(warp, w, h) },
  };
}

let srgb: Promise<Buffer> | undefined;

/** The sRGB ICC profile that ships with the image library, read once. */
function srgbProfile(): Promise<Buffer> {
  return (srgb ??= sharp({ create: { width: 1, height: 1, channels: 3, background: "#000000" } })
    .withIccProfile("srgb")
    .png()
    .toBuffer()
    .then(async (png) => (await sharp(png).metadata()).icc!));
}

/**
 * Adds an ICC profile (image resource 1039) to a PSD. The PSD layout is: a 26-byte header, the colour mode
 * section and the image resources section, each led by its length; the profile goes first among the resources.
 */
export function withIccProfile(psd: Uint8Array, icc: Uint8Array): Uint8Array {
  const view = new DataView(psd.buffer, psd.byteOffset, psd.byteLength);
  const resourcesAt = 26 + 4 + view.getUint32(26);
  const resourcesLength = view.getUint32(resourcesAt);
  const padded = icc.length + (icc.length % 2);
  const block = new Uint8Array(4 + 2 + 2 + 4 + padded);
  const b = new DataView(block.buffer);
  block.set([0x38, 0x42, 0x49, 0x4d], 0); // "8BIM"
  b.setUint16(4, 1039);
  // An empty Pascal name, padded to an even length: two zero bytes.
  b.setUint32(8, icc.length);
  block.set(icc, 12);
  const out = new Uint8Array(psd.length + block.length);
  out.set(psd.subarray(0, resourcesAt), 0);
  new DataView(out.buffer).setUint32(resourcesAt, resourcesLength + block.length);
  out.set(block, resourcesAt + 4);
  out.set(psd.subarray(resourcesAt + 4), resourcesAt + 4 + block.length);
  return out;
}

/**
 * The layer, preceded by its background blur baked as pixels: Photoshop has no live backdrop
 * blur, so the frosted part is a pixel layer and the glass shape above it stays live.
 */
function withBackdrop(layer: Layer, ctx: Ctx): PsdLayer[] {
  return [...backdropAndLayer(layer, ctx), ...patternOverlays(layer, ctx)];
}

/** Pattern overlays as pixel layers clipped to the layer: Photoshop files written here can't carry the patterns. */
function patternOverlays(layer: Layer, ctx: Ctx): PsdLayer[] {
  const overlays = ctx.parts.get(layer.id)?.overlays ?? [];
  if (!overlays.length) return [];
  if (!ctx.warnings.some((w) => w.startsWith("pattern overlay"))) ctx.warnings.push("pattern overlay is written as a pixel layer clipped above its layer");
  if (layer.clip) ctx.warnings.push(`layer "${layer.id}" is clipped, so its pattern overlay clips to the layer below it instead`);
  return overlays.map((o) => ({
    name: `${layer.name} · pattern overlay`,
    opacity: o.opacity,
    blendMode: psdBlend(o.blend),
    hidden: layer.visible === false,
    clipping: true,
    left: ctx.ox + o.box.x,
    top: ctx.oy + o.box.y,
    right: ctx.ox + o.box.x + o.box.w,
    bottom: ctx.oy + o.box.y + o.box.h,
    imageData: { width: o.box.w, height: o.box.h, data: o.pixels },
  }));
}

function backdropAndLayer(layer: Layer, ctx: Ctx): PsdLayer[] {
  const out = toPsdLayer(layer, ctx);
  const glass = ctx.backdrops?.get(layer.id);
  if (!glass) return [out];
  if (!ctx.warnings.some((w) => w.startsWith("background blur"))) {
    ctx.warnings.push("background blur has no live equivalent in Photoshop; each one is baked into a pixel layer just below its glass layer");
  }
  return [
    {
      name: `${layer.name} · background blur`,
      opacity: layer.opacity ?? 1,
      hidden: layer.visible === false,
      left: ctx.ox + glass.x,
      top: ctx.oy + glass.y,
      right: ctx.ox + glass.x + glass.w,
      bottom: ctx.oy + glass.y + glass.h,
      imageData: { width: glass.w, height: glass.h, data: glass.pixels },
    },
    out,
  ];
}

function toPsdLayer(layer: Layer, ctx: Ctx): PsdLayer {
  const part = ctx.parts.get(layer.id)!;
  const out: PsdLayer = {
    name: layer.name,
    opacity: layer.opacity ?? 1,
    blendMode: psdBlend(layer.blend),
    hidden: layer.visible === false,
    clipping: layer.clip === true,
    ...(layer.fillOpacity !== undefined ? { fillOpacity: layer.fillOpacity } : {}),
    ...(layer.blendIf ? { blendingRanges: blendingRanges(layer.blendIf) } : {}),
  };
  if (layer.meta?.locked) out.protected = { transparency: true, composite: true, position: true };
  if (part.mask) out.mask = maskData(part.mask, ctx);
  if (layer.effects?.length) out.effects = psdEffects(layer.effects);
  const placed = ctx.embedded.get(layer.id);
  if (placed) {
    Object.assign(out, pixelData(part, ctx));
    out.placedLayer = placed;
    return out;
  }

  switch (layer.type) {
    case "group":
      out.opened = true;
      if (layer.quad || layer.warp) differs(ctx, `group "${layer.id}" is ${layer.warp ? "warped" : "distorted"}; Photoshop gets its layers undistorted`);
      if (layer.filters?.length) differs(ctx, `group "${layer.id}" has filters (${layer.filters.map((f) => f.kind).join(", ")}), which Photoshop has no way to put on a group; it gets the layers without them. canvas_stamp turns the group into one filtered image`);
      if ((layer.isolation ?? "pass-through") === "pass-through" && (layer.blend ?? "normal") === "normal") {
        out.blendMode = "pass through";
      }
      out.children = layer.children.flatMap((child) => withBackdrop(child, ctx));
      return out;
    case "adjustment":
      out.adjustment = psdAdjustment(layer.adjustment, ctx);
      return out;
    case "text":
      Object.assign(out, pixelData(part, ctx));
      if (distorted(layer, ctx)) return out;
      if (layer.path) {
        ctx.warnings.push(`text "${layer.id}" follows a path, which is written as pixels; Photoshop type on a path isn't supported yet`);
        return out;
      }
      out.text = psdText(layer, part, ctx);
      return out;
    case "shape": {
      Object.assign(out, pixelData(part, ctx));
      if (distorted(layer, ctx)) return out;
      Object.assign(out, vectorShape(layer, part, ctx));
      return out;
    }
    case "image":
      Object.assign(out, pixelData(part, ctx));
      return out;
    case "smart": {
      Object.assign(out, pixelData(part, ctx));
      const [w, h] = ctx.doc.symbols![layer.symbol]!.size;
      // Photoshop redraws a smart object from its content when it's updated, so what it can't redo has to be pixels.
      const filters = layer.filters?.map((f) => toPsdFilter(f, psdBlend)) ?? [];
      const turned = !!(layer.rotation || layer.flip || layer.skew);
      const reason = !filters.every(Boolean)
        ? `has filters Photoshop can't keep live (${[...new Set(layer.filters!.filter((_, i) => !filters[i]).map((f) => f.kind))].join(", ")})`
        : turned && layer.filters?.some((f) => f.kind !== "gaussian-blur")
          ? "is turned and has filters"
          : layer.warp && (layer.quad || turned || filters.length)
            ? "is warped and also turned, distorted or filtered"
            : undefined;
      if (reason) {
        ctx.warnings.push(`smart "${layer.id}" ${reason}, so it's written as pixels`);
        return out;
      }
      const transform = part.quad!.flatMap(([x, y]) => [x + ctx.ox, y + ctx.oy]);
      const { id, density } = ctx.symbolFiles.get(layer.symbol)!;
      out.placedLayer = {
        id,
        placed: guid(`placed:${ctx.artboard}:${layer.id}`),
        type: "raster",
        transform,
        nonAffineTransform: transform,
        width: w,
        height: h,
        ...(density ? { resolution: { value: density, units: "Density" as const } } : {}),
        ...(layer.warp ? { warp: customWarp(layer.warp, w, h) } : {}),
        ...(filters.length ? { filter: smartFilters(filters as PsdFilter[]) } : {}),
      };
      return out;
    }
  }
}

/** Symbols placed anywhere in the document, including inside other symbols. */
/** Every layer in the document's artboards and symbols, groups included. */
function allLayers(doc: Doc): Layer[] {
  const out: Layer[] = [];
  const visit = (layers: Layer[]) => layers.forEach((l) => (out.push(l), l.type === "group" && visit(l.children)));
  doc.artboards.forEach((a) => visit(a.layers));
  Object.values(doc.symbols ?? {}).forEach((s) => visit(s.layers));
  return out;
}

function placedSymbols(doc: Doc): string[] {
  const found = new Set<string>();
  const visit = (layers: Layer[]) => {
    for (const layer of layers) {
      if (layer.type === "group") visit(layer.children);
      if (layer.type === "smart" && !found.has(layer.symbol) && doc.symbols?.[layer.symbol]) {
        found.add(layer.symbol);
        visit(doc.symbols[layer.symbol]!.layers);
      }
    }
  };
  for (const artboard of doc.artboards) visit(artboard.layers);
  return [...found];
}

const PLAIN_IMAGE = new Set(["id", "name", "type", "asset", "fit", "focus", "frame", "meta", "visible", "locked", "alt"]);

/**
 * The photo's own file, when that's all a symbol holds: Photoshop embeds a placed photo that way, and it's a
 * fraction of the size of its pixels as layers. Undefined when the file alone could look different: other layers,
 * a crop or an effect, a turned photo, or colours in another space than sRGB.
 */
async function photoFile(symbol: NonNullable<Doc["symbols"]>[string], doc: Doc, loader: AssetLoader): Promise<{ data: Uint8Array; type: string; ext: string; density: number } | undefined> {
  const [layer, ...others] = symbol.layers;
  if (others.length || layer?.type !== "image" || layer.visible === false) return undefined;
  if (Object.entries(layer).some(([key, value]) => value !== undefined && !PLAIN_IMAGE.has(key))) return undefined;
  const { x, y, w, h } = resolveFrame(layer.frame, { x: 0, y: 0, w: symbol.size[0], h: symbol.size[1] });
  const asset = doc.assets[layer.asset];
  if (!asset || x || y || w !== symbol.size[0] || h !== symbol.size[1]) return undefined;
  const data = await loader(asset);
  const meta = await sharp(data).metadata().catch(() => undefined);
  if (!meta || (meta.format !== "jpeg" && meta.format !== "png") || meta.width !== w || meta.height !== h) return undefined;
  if ((meta.orientation ?? 1) !== 1 || meta.space !== "srgb" || meta.depth !== "uchar") return undefined;
  if (meta.icc && !/s\0?R\0?G\0?B/.test(meta.icc.toString("latin1"))) return undefined;
  if (symbol.background && meta.hasAlpha) return undefined;
  return { data, density: meta.density ?? 72, ...(meta.format === "jpeg" ? { type: "JPEG", ext: "jpg" } : { type: "png ", ext: "png" }) };
}

/** Deterministic GUIDs, so the same document always writes the same file. */
function guid(seed: string): string {
  const h = createHash("md5").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function backgroundLayer(artboard: Artboard, ox: number, oy: number): PsdLayer {
  const w = Math.round(artboard.frame.w);
  const h = Math.round(artboard.frame.h);
  const bg = artboard.background!;
  if (typeof bg === "string") {
    // A fill layer: vectorFill without a vector mask covers the whole artboard.
    const [r, g, b] = hex(bg);
    const data = new Uint8Array(w * h * 4);
    for (let i = 0; i < data.length; i += 4) data.set([r, g, b, 255], i);
    return { name: "Background", top: oy, left: ox, bottom: oy + h, right: ox + w, imageData: { width: w, height: h, data }, vectorFill: { type: "color", color: rgb(bg) }, ...(alpha(bg) < 1 ? { fillOpacity: alpha(bg) } : {}) };
  }
  return { name: "Background", top: oy, left: ox, bottom: oy + h, right: ox + w };
}

/** Crops a part's pixels to their non-transparent bounds, placed in document coordinates. */
/** A part's pixels, already cropped to their content, placed in document coordinates. */
function pixelData(part: LayerPart, ctx: Ctx): Partial<PsdLayer> {
  if (!part.pixels || !part.pixelBox) return {};
  const { x, y, w, h } = part.pixelBox;
  return { left: ctx.ox + x, top: ctx.oy + y, right: ctx.ox + x + w, bottom: ctx.oy + y + h, imageData: { width: w, height: h, data: part.pixels } };
}

function maskData(mask: Uint8Array, ctx: Ctx): PsdLayer["mask"] {
  const width = ctx.width;
  const height = mask.length / width;
  const data = new Uint8Array(mask.length * 4);
  for (let i = 0; i < mask.length; i++) data.set([mask[i]!, mask[i]!, mask[i]!, 255], i * 4);
  return { left: ctx.ox, top: ctx.oy, right: ctx.ox + width, bottom: ctx.oy + height, defaultColor: 0, imageData: { width, height, data } };
}

const FONT_CAPS = { none: 0, small: 1, all: 2 } as const;

function psdText(layer: TextLayer, part: LayerPart, ctx: Ctx): NonNullable<PsdLayer["text"]> {
  const { style } = layer;
  const size = part.fontSize ?? style.size;
  const fill = style.fill === undefined ? "#000000" : paintColor(style.fill);
  const align = style.align ?? "start";
  const justification = { start: "left", center: "center", end: "right", justify: "justify-left" } as const;
  const area = layer.box?.kind !== "point";
  if (layer.direction === "rtl") differs(ctx, `text "${layer.id}": RTL paragraph direction is not written to PSD yet`);
  const first = part.lines?.[0];
  const baseline = first ? first.baseline - part.box.y : size * 0.8;
  // Photoshop measures the first baseline from the top of the box itself, so the box goes where that lands on Gesso's.
  const top = area && first ? baseline - (part.firstAscent ?? 0) : 0;
  const height = Math.max(part.box.h - top, (part.textBottom ?? part.box.y) - part.box.y - top);
  // Gesso's own layout starts letter-spaced lines half a space in, which Photoshop doesn't.
  const inset = align === "start" || align === "justify" ? (first?.left ?? part.box.x) - part.box.x : 0;
  const anchor = align === "center" ? part.box.w / 2 : align === "end" ? part.box.w : inset;
  const { leading, runs } = psdLeading(layer, part, size / style.size);
  const paragraphs = psdSpacing(layer, size / style.size);
  byHand(layer, ctx);
  return {
    // A soft line break is Photoshop's Shift+Return.
    text: layer.content.replace(/\n/g, "\r").replaceAll("\u2028", "\u0003"),
    transform: area ? textTransform(part, inset, top, ctx) : textTransform(part, anchor, baseline, ctx),
    shapeType: area ? "box" : "point",
    ...(area ? { boxBounds: [0, 0, part.box.w, height] } : {}),
    style: {
      ...psdFont(style.font, style.weight, ctx),
      fontSize: size,
      fillColor: rgb(fill),
      tracking: style.tracking ?? 0,
      ...(leading ? { leading, autoLeading: false } : { autoLeading: true }),
      ...(style.caps ? { fontCaps: FONT_CAPS[style.caps] } : {}),
      ...psdFeatures(style.features),
    },
    paragraphStyle: { justification: justification[align] },
    ...(paragraphs ? { paragraphStyleRuns: paragraphs } : {}),
    ...(runs ? { styleRuns: textRuns(layer, runs, size, ctx) } : {}),
  };
}

/**
 * The leading Photoshop needs to space the lines as Gesso drew them. Text placed Photoshop's way keeps its own
 * settings. Gesso's own layout has other line heights, so the drawn spacing is written, per line when it varies.
 */
function psdLeading(layer: TextLayer, part: LayerPart, k: number): { leading?: number | undefined; runs?: TextRun[] | undefined } {
  const { style, runs } = layer;
  if ((layer.box?.firstBaseline ?? "half-leading") !== "half-leading") return { leading: style.leading && style.leading * k, runs };
  const lines = part.lines ?? [];
  const steps = lines.slice(1).map((l, i) => l.baseline - lines[i]!.baseline - (l.gap ?? 0));
  if (!steps.length) return { leading: style.leading, runs: runs?.map((run) => ({ ...run, leading: undefined })) };
  const even = steps.every((s) => Math.abs(s - steps[0]!) < 0.05);
  // Capitals can be longer than the letters they stand for (ß), which shifts where lines start.
  const sameLength = (displayRuns(layer) ?? []).reduce((n, r) => n + r.text.length, 0) === layer.content.length || !displayRuns(layer);
  if (even || !sameLength) return { leading: steps[0]!, runs: runs?.map((run) => ({ ...run, leading: undefined })) };
  const starts = lines.map((l) => l.start);
  let at = 0;
  const split = (runs ?? [{ text: layer.content }]).flatMap((run) => {
    const [from, to] = [at, (at += run.text.length)];
    const cuts = [from, ...starts.filter((s) => s > from && s < to), to];
    return cuts.slice(1).map((end, i): TextRun => {
      const line = Math.max(0, starts.filter((s) => s <= cuts[i]!).length - 1);
      return { ...run, text: run.text.slice(cuts[i]! - from, end - from), leading: steps[Math.max(0, line - 1)]! / k };
    });
  });
  return { leading: steps[0]!, runs: split };
}

function psdAdjustment(adjustment: AdjustmentLayer["adjustment"], ctx: Ctx): PsdAdjustment {
  const cmyk = (v?: readonly number[]) => (v ? { c: v[0]!, m: v[1]!, y: v[2]!, k: v[3]! } : { c: 0, m: 0, y: 0, k: 0 });
  const balance = (v?: readonly number[]) => ({ cyanRed: v?.[0] ?? 0, magentaGreen: v?.[1] ?? 0, yellowBlue: v?.[2] ?? 0 });
  const mix = (v: readonly number[] | undefined, fallback: [number, number, number, number]) => {
    const [red, green, blue, constant] = v ?? fallback;
    return { red: red!, green: green!, blue: blue!, constant: constant! };
  };
  switch (adjustment.kind) {
    case "brightness-contrast":
      return { type: "brightness/contrast", brightness: adjustment.brightness, contrast: adjustment.contrast, useLegacy: false };
    case "levels":
      return {
        type: "levels",
        // ag-psd writes its "blue" channel where Photoshop reads green and vice versa; swap them so Photoshop gets the right one.
        [{ rgb: "rgb", red: "red", green: "blue", blue: "green" }[adjustment.channel ?? "rgb"]]: {
          shadowInput: adjustment.inputBlack,
          highlightInput: adjustment.inputWhite,
          midtoneInput: adjustment.gamma,
          shadowOutput: adjustment.outputBlack ?? 0,
          highlightOutput: adjustment.outputWhite ?? 255,
        },
      };
    case "curves": {
      const curve = (points: Array<[number, number]>) => points.map(([input, output]) => ({ input, output }));
      const out: PsdAdjustment & { type: "curves" } = { type: "curves", [adjustment.channel ?? "rgb"]: curve(adjustment.points) };
      for (const channel of ["red", "green", "blue"] as const) if (adjustment[channel]) out[channel] = curve(adjustment[channel]);
      return out;
    }
    case "hue-saturation": {
      // Photoshop's range bounds (a–d, degrees) for each colour, and the shifts within them.
      const bounds = { reds: [315, 345, 15, 45], yellows: [15, 45, 75, 105], greens: [75, 105, 135, 165], cyans: [135, 165, 195, 225], blues: [195, 225, 255, 285], magentas: [255, 285, 315, 345] } as const;
      const out: PsdAdjustment & { type: "hue/saturation" } = {
        type: "hue/saturation",
        master: { a: 0, b: 0, c: 0, d: 0, hue: adjustment.hue, saturation: adjustment.saturation, lightness: adjustment.lightness },
      };
      for (const [name, [a, b, c, d]] of Object.entries(bounds) as Array<[keyof typeof bounds, readonly number[]]>) {
        const shift = adjustment.ranges?.[name];
        out[name] = { a: a!, b: b!, c: c!, d: d!, hue: shift?.hue ?? 0, saturation: shift?.saturation ?? 0, lightness: shift?.lightness ?? 0 };
      }
      return out;
    }
    case "gradient-map":
      return {
        type: "gradient map",
        name: "Gesso gradient",
        gradientType: "solid",
        smoothness: 1,
        reverse: adjustment.reverse ?? false,
        colorStops: adjustment.stops.map((s) => ({ color: rgb(s.color), location: s.offset, midpoint: 0.5 })),
        opacityStops: [
          { opacity: 1, location: 0, midpoint: 0.5 },
          { opacity: 1, location: 1, midpoint: 0.5 },
        ],
      };
    case "exposure":
      return { type: "exposure", exposure: adjustment.exposure, offset: adjustment.offset ?? 0, gamma: adjustment.gamma ?? 1 };
    case "vibrance":
      return { type: "vibrance", vibrance: adjustment.vibrance, saturation: adjustment.saturation ?? 0 };
    case "color-balance":
      return {
        type: "color balance",
        shadows: balance(adjustment.shadows),
        midtones: balance(adjustment.midtones),
        highlights: balance(adjustment.highlights),
        preserveLuminosity: adjustment.preserveLuminosity ?? true,
      };
    case "black-white":
      return {
        type: "black & white",
        reds: adjustment.reds ?? 40,
        yellows: adjustment.yellows ?? 60,
        greens: adjustment.greens ?? 40,
        cyans: adjustment.cyans ?? 60,
        blues: adjustment.blues ?? 20,
        magentas: adjustment.magentas ?? 80,
        useTint: !!adjustment.tint,
        tintColor: rgb(adjustment.tint ?? "#E1D3B3"),
      };
    case "photo-filter":
      return { type: "photo filter", color: rgb(adjustment.color), density: adjustment.density, preserveLuminosity: adjustment.preserveLuminosity ?? true };
    case "channel-mixer":
      return {
        type: "channel mixer",
        monochrome: !!adjustment.monochrome,
        red: mix(adjustment.red, [100, 0, 0, 0]),
        green: mix(adjustment.green, [0, 100, 0, 0]),
        blue: mix(adjustment.blue, [0, 0, 100, 0]),
        gray: mix(adjustment.monochrome, [40, 40, 20, 0]),
      };
    case "color-lookup": {
      const data = ctx.luts.get(adjustment.lut);
      const name = ctx.doc.assets[adjustment.lut]?.uri.split("/").pop() ?? `${adjustment.lut}.cube`;
      return { type: "color lookup", lookupType: "3dlut", name, lutFormat: "cube", dataOrder: "rgb", tableOrder: "bgr", lut3DFileName: name, ...(data ? { lut3DFileData: data } : {}) };
    }
    case "invert":
      return { type: "invert" };
    case "posterize":
      return { type: "posterize", levels: adjustment.levels };
    case "threshold":
      return { type: "threshold", level: adjustment.level };
    case "selective-color":
      return {
        type: "selective color",
        mode: adjustment.mode ?? "relative",
        reds: cmyk(adjustment.reds),
        yellows: cmyk(adjustment.yellows),
        greens: cmyk(adjustment.greens),
        cyans: cmyk(adjustment.cyans),
        blues: cmyk(adjustment.blues),
        magentas: cmyk(adjustment.magentas),
        whites: cmyk(adjustment.whites),
        neutrals: cmyk(adjustment.neutrals),
        blacks: cmyk(adjustment.blacks),
      };
  }
}

const KAPPA = 0.5522847498;

/**
 * Bezier knots for a plain rectangle or ellipse: [in-handle, anchor, out-handle], clockwise. Every other shape
 * is live too, but from the outline the renderer worked out (LayerPart.paths), so it has none here.
 */
export function shapeKnots(shape: Shape, b: Box): BezierKnot[] | undefined {
  const knot = (ix: number, iy: number, x: number, y: number, ox: number, oy: number): BezierKnot => ({
    linked: true,
    points: [ix, iy, x, y, ox, oy],
  });
  const { x, y, w, h } = b;
  if (!isPrimitive(shape)) return undefined;
  if (shape.kind === "ellipse") {
    const [cx, cy, kx, ky] = [x + w / 2, y + h / 2, (w / 2) * KAPPA, (h / 2) * KAPPA];
    return [
      knot(cx - kx, y, cx, y, cx + kx, y),
      knot(x + w, cy - ky, x + w, cy, x + w, cy + ky),
      knot(cx + kx, y + h, cx, y + h, cx - kx, y + h),
      knot(x, cy + ky, x, cy, x, cy - ky),
    ];
  }
  const r = Math.min(shape.radius ?? 0, w / 2, h / 2);
  if (r === 0) return [knot(x, y, x, y, x, y), knot(x + w, y, x + w, y, x + w, y), knot(x + w, y + h, x + w, y + h, x + w, y + h), knot(x, y + h, x, y + h, x, y + h)];
  const k = r * KAPPA;
  return [
    knot(x + r - k, y, x + r, y, x + r, y),
    knot(x + w - r, y, x + w - r, y, x + w - r + k, y),
    knot(x + w, y + r - k, x + w, y + r, x + w, y + r),
    knot(x + w, y + h - r, x + w, y + h - r, x + w, y + h - r + k),
    knot(x + w - r + k, y + h, x + w - r, y + h, x + w - r, y + h),
    knot(x + r, y + h, x + r, y + h, x + r - k, y + h),
    knot(x, y + h - r + k, x, y + h - r, x, y + h - r),
    knot(x, y + r, x, y + r, x, y + r - k),
  ];
}

/**
 * A live shape layer: the outline as a vector mask, with fill and stroke as editable content.
 * Shapes Photoshop can't hold as one (semi-transparent colours, neither fill nor stroke) stay pixels.
 */
function vectorShape(layer: Extract<Layer, { type: "shape" }>, part: LayerPart, ctx: Ctx): Partial<PsdLayer> {
  const turn = part.matrix ? (Math.atan2(part.matrix[1], part.matrix[0]) * 180) / Math.PI : 0;
  const fill = layer.fill === undefined ? undefined : vectorContent(layer.fill, turn);
  const stroke = layer.stroke ? vectorContent(layer.stroke.paint, turn) : undefined;
  if (fill === null || stroke === null || (!fill && !stroke)) return {};
  const outlines = part.paths
    ? part.paths.map((p) => ({ open: !p.closed, knots: pathKnots(p.points, p.closed) }))
    : [{ open: false, knots: shapeKnots(layer.shape, part.box) ?? [] }];
  const paths = outlines
    .filter((p) => p.knots.length > 1)
    // Photoshop starts a shape with "combine"; a subpath without an operation is part of the one before it, such
    // as its hole. A grid's cells are shapes of their own, so each can be picked out.
    .map((p, i) => ({ open: p.open, ...(i === 0 || layer.shape.kind === "grid" ? { operation: "combine" as const } : {}), fillRule: "non-zero" as const, knots: p.knots.map((k) => ({ ...k, points: placePoints(k.points, part.matrix, ctx) })) }));
  if (!paths.length) return {};
  const cap = strokeCap(layer);
  return {
    vectorFill: fill ?? stroke!,
    vectorMask: { paths },
    ...(layer.stroke
      ? {
          vectorStroke: {
            strokeEnabled: true,
            fillEnabled: fill !== undefined,
            lineWidth: { units: "Pixels" as const, value: layer.stroke.width },
            lineAlignment: "center" as const,
            ...(cap ? { lineCapType: cap } : {}),
            ...(layer.stroke.join ? { lineJoinType: layer.stroke.join } : {}),
            // Photoshop counts dashes in stroke widths.
            ...(layer.stroke.dash && layer.stroke.width ? { lineDashSet: layer.stroke.dash.map((v) => ({ units: "None" as const, value: v / layer.stroke!.width })) } : {}),
            content: stroke!,
          },
        }
      : {}),
  };
}

/** The font as Photoshop names it, with Faux Bold where the render thickens the letters itself. */
function psdFont(name: string, weight: number | undefined, ctx: Ctx): { font: { name: string }; fauxBold?: boolean } {
  const choice = fontFor(ctx.fonts, name, weight);
  const faux = choice ? choice.fauxBold : (weight ?? 400) >= 600;
  return { font: { name: postscriptName(choice?.font, name) }, ...(faux ? { fauxBold: true } : {}) };
}

/** Mixed styling as Photoshop style runs, sized like the rendered text. */
function textRuns(layer: TextLayer, runs: TextRun[], size: number, ctx: Ctx): NonNullable<NonNullable<PsdLayer["text"]>["styleRuns"]> {
  const k = size / layer.style.size;
  // A run starts from the layer's style, so it has to switch off a Faux Bold it doesn't share.
  const plain = psdFont(layer.style.font, layer.style.weight, ctx).fauxBold ? { fauxBold: false } : {};
  return runs.map((run) => ({
    length: run.text.length,
    style: {
      ...plain,
      ...psdFont(run.font ?? layer.style.font, run.weight ?? layer.style.weight, ctx),
      fontSize: (run.size ?? layer.style.size) * k,
      ...(run.fill ? { fillColor: rgb(run.fill) } : {}),
      ...(run.tracking !== undefined ? { tracking: run.tracking } : {}),
      ...(run.leading !== undefined ? { leading: run.leading * k, autoLeading: false } : {}),
      ...(run.caps ? { fontCaps: FONT_CAPS[run.caps] } : {}),
      ...psdFeatures(run.features),
    },
  }));
}

/** The features Photoshop keeps with the letters themselves; metrics kerning and ligatures are on unless switched off. */
function psdFeatures({ kern, liga }: Record<string, boolean> = {}): { autoKerning?: boolean; kerning?: number; ligatures?: boolean } {
  return { ...(kern !== undefined ? { autoKerning: kern, kerning: 0 } : {}), ...(liga !== undefined ? { ligatures: liga } : {}) };
}

/** Warns of the features the PSD can't carry, by their names in Photoshop. */
function byHand(layer: TextLayer, ctx: Ctx): void {
  const names: Record<string, string> = { calt: "Contextual Alternates", lnum: "Lining figures", tnum: "Tabular figures", frac: "Fractions" };
  const all = { ...layer.style.features };
  for (const run of layer.runs ?? []) for (const [tag, on] of Object.entries(run.features ?? {})) all[tag] ||= on;
  const on = FONT_FEATURES.filter((tag) => all[tag] && tag !== "kern" && tag !== "liga").map((tag) => names[tag] ?? `Stylistic Set ${Number(tag.slice(2))}`);
  if (on.length) differs(ctx, `text "${layer.id}": turn on ${on.join(", ")} in Photoshop (Character panel menu › OpenType); Gesso can't write ${on.length > 1 ? "them" : "it"} into a PSD yet, so the letters change once the text is edited there`);
  if (layer.style.features?.kern === false || layer.runs?.some((r) => r.features?.kern === false)) ctx.known.push(`text "${layer.id}" has kerning turned off, which the file keeps but Gesso doesn't read back`);
}

/** Paragraph spacing as Photoshop paragraph runs. The first starts at the top and the last ends the text, so neither gets any there. */
function psdSpacing(layer: TextLayer, k: number): NonNullable<PsdLayer["text"]>["paragraphStyleRuns"] {
  const { spaceBefore = 0, spaceAfter = 0 } = layer.style;
  if (!spaceBefore && !spaceAfter) return undefined;
  const paragraphs = layer.content.split("\n");
  const last = paragraphs.length - 1;
  return paragraphs.map((p, i) => ({ length: p.length + (i < last ? 1 : 0), style: { spaceBefore: i ? spaceBefore * k : 0, spaceAfter: i < last ? spaceAfter * k : 0 } }));
}

/** Gesso effects as Photoshop layer styles, with the same defaults the renderer uses. Spread (choke) is a percentage Photoshop stores as a plain number. */
function psdEffects(effects: Effect[]): LayerEffectsInfo {
  const px = (value: number) => ({ units: "Pixels" as const, value });
  const on = { present: true, showInDialog: true, enabled: true };
  const info: LayerEffectsInfo = {};
  for (const e of effects) {
    if (e.kind === "drop-shadow") {
      (info.dropShadow ??= []).push({
        ...on,
        color: rgb(e.color ?? "#000000"),
        opacity: e.opacity ?? 0.35,
        angle: e.angle ?? 120,
        useGlobalLight: false,
        distance: px(e.distance ?? 10),
        size: px(e.size ?? 10),
        choke: px(Math.round((e.spread ?? 0) * 100)),
        blendMode: "multiply",
      });
    } else if (e.kind === "outer-glow") {
      info.outerGlow = { ...on, color: rgb(e.color ?? "#FFFFFF"), opacity: e.opacity ?? 0.75, size: px(e.size ?? 20), choke: px(Math.round((e.spread ?? 0) * 100)), blendMode: "screen" };
    } else if (e.kind === "stroke") {
      (info.stroke ??= []).push({ ...on, size: px(e.width), position: e.position ?? "outside", fillType: "color", color: rgb(e.color), opacity: e.opacity ?? 1, blendMode: "normal" });
    } else if (e.kind === "color-overlay") {
      (info.solidFill ??= []).push({ ...on, color: rgb(e.color), opacity: e.opacity ?? 1, blendMode: psdBlend(e.blend) });
    } else if (e.kind === "inner-shadow") {
      (info.innerShadow ??= []).push({
        ...on,
        color: rgb(e.color ?? "#000000"),
        opacity: e.opacity ?? 0.75,
        angle: e.angle ?? 120,
        useGlobalLight: false,
        distance: px(e.distance ?? 5),
        size: px(e.size ?? 5),
        choke: px(Math.round((e.choke ?? 0) * 100)),
        blendMode: psdBlend(e.blend ?? "multiply"),
      });
    } else if (e.kind === "inner-glow") {
      info.innerGlow = {
        ...on,
        color: rgb(e.color ?? "#FFFFBE"),
        opacity: e.opacity ?? 0.75,
        size: px(e.size ?? 5),
        choke: px(Math.round((e.choke ?? 0) * 100)),
        source: e.source ?? "edge",
        blendMode: psdBlend(e.blend ?? "screen"),
      };
    } else if (e.kind === "bevel") {
      info.bevel = {
        ...on,
        style: ({ "inner-bevel": "inner bevel", "outer-bevel": "outer bevel", emboss: "emboss", "pillow-emboss": "pillow emboss" } as const)[e.style ?? "inner-bevel"],
        technique: "smooth",
        strength: e.depth ?? 100,
        direction: e.direction ?? "up",
        size: px(e.size ?? 5),
        soften: px(e.soften ?? 0),
        angle: e.angle ?? 120,
        altitude: e.altitude ?? 30,
        useGlobalLight: false,
        highlightColor: rgb(e.highlight ?? "#FFFFFF"),
        highlightOpacity: e.highlightOpacity ?? 0.75,
        highlightBlendMode: "screen",
        shadowColor: rgb(e.shadow ?? "#000000"),
        shadowOpacity: e.shadowOpacity ?? 0.75,
        shadowBlendMode: "multiply",
      };
    } else if (e.kind === "satin") {
      info.satin = {
        ...on,
        color: rgb(e.color ?? "#000000"),
        opacity: e.opacity ?? 0.5,
        angle: e.angle ?? 19,
        distance: px(e.distance ?? 11),
        size: px(e.size ?? 14),
        invert: e.invert ?? false,
        blendMode: psdBlend(e.blend ?? "multiply"),
      };
    } else if (e.kind === "gradient-overlay") {
      (info.gradientOverlay ??= []).push({
        ...on,
        opacity: e.opacity ?? 1,
        blendMode: psdBlend(e.blend),
        angle: gradientAngle(e),
        type: e.style ?? "linear",
        scale: e.scale ?? 100,
        reverse: e.reverse ?? false,
        align: true,
        gradient: {
          name: "Gesso gradient",
          type: "solid",
          smoothness: 1,
          colorStops: e.stops.map((st) => ({ color: rgb(st.color), location: st.offset, midpoint: 0.5 })),
          opacityStops: [
            { opacity: 1, location: 0, midpoint: 0.5 },
            { opacity: 1, location: 1, midpoint: 0.5 },
          ],
        },
      });
    }
  }
  return info;
}

/** Photoshop fill content for a paint, or null when it can't be expressed (a mesh, or a translucent flat colour opaqueColours left alone). */
function vectorContent(paint: Paint, turn: number): VectorContent | null {
  if (typeof paint === "string") return alpha(paint) < 1 ? null : { type: "color", color: rgb(paint) };
  // Photoshop has no mesh gradients: those shapes stay pixels.
  if (paint.kind === "mesh-gradient") return null;
  return {
    type: "solid",
    name: "Gesso gradient",
    style: paint.kind === "linear-gradient" ? "linear" : "radial",
    ...(paint.kind === "linear-gradient" ? { angle: gradientAngle(paint) - turn } : {}),
    scale: 100,
    colorStops: paint.stops.map((s) => ({ color: rgb(s.color), location: s.offset, midpoint: 0.5 })),
    opacityStops: paint.stops.map((s) => ({ opacity: alpha(s.color), location: s.offset, midpoint: 0.5 })),
  };
}

/** Cubic subpath points [x0, y0, c1, c2, end, …] as Photoshop knots: [in-handle, anchor, out-handle]. */
export function pathKnots(points: number[], closed: boolean): BezierKnot[] {
  const anchors = [{ x: points[0]!, y: points[1]!, in: [points[0]!, points[1]!], out: [points[0]!, points[1]!] }];
  for (let i = 2; i + 5 < points.length; i += 6) {
    anchors[anchors.length - 1]!.out = [points[i]!, points[i + 1]!];
    anchors.push({ x: points[i + 4]!, y: points[i + 5]!, in: [points[i + 2]!, points[i + 3]!], out: [points[i + 4]!, points[i + 5]!] });
  }
  const first = anchors[0]!;
  const last = anchors[anchors.length - 1]!;
  if (closed && anchors.length > 1 && Math.hypot(last.x - first.x, last.y - first.y) < 0.01) {
    first.in = last.in;
    anchors.pop();
  }
  return anchors.map((a) => ({ linked: false, points: [a.in[0]!, a.in[1]!, a.x, a.y, a.out[0]!, a.out[1]!] }));
}

/** Artboard points, rotated with the layer and placed in document coordinates. */
function placePoints(points: number[], matrix: Affine | undefined, ctx: Ctx): number[] {
  const out: number[] = [];
  for (let i = 0; i < points.length; i += 2) {
    const [x, y] = transformPoint(matrix, points[i]!, points[i + 1]!);
    out.push(x + ctx.ox, y + ctx.oy);
  }
  return out;
}

/** Photoshop's text matrix: the layer's rotation, then the text origin within its box (the baseline for point text). */
function textTransform(part: LayerPart, x: number, y: number, ctx: Ctx): number[] {
  const [a, b, c, d, e, f] = compose(part.matrix, [1, 0, 0, 1, part.box.x + x, part.box.y + y])!;
  return [a, b, c, d, e + ctx.ox, f + ctx.oy];
}

/** A warning about something that will look different in Photoshop, so the health check expects it. */
function differs(ctx: Ctx, message: string): void {
  ctx.warnings.push(message);
  ctx.known.push(message);
}

/** Distorted and warped text and shapes are written as pixels: Photoshop's warp data can't be written here. */
function distorted(layer: Layer, ctx: Ctx): boolean {
  if (layer.filters?.length) return true; // with filters Photoshop has, it's a smart object by now
  if (!layer.warp && !layer.quad) return false;
  ctx.warnings.push(`${layer.type} "${layer.id}" is ${layer.warp ? "warped" : "distorted"}, so it's written as pixels`);
  return true;
}

/** Blend If as Photoshop's blending ranges: grey in the composite pair, colours per channel. */
function blendingRanges(blendIf: NonNullable<Layer["blendIf"]>): NonNullable<PsdLayer["blendingRanges"]> {
  const all = [0, 0, 255, 255];
  const channel = blendIf.channel ?? "gray";
  const pick = (c: string) => (channel === c ? { sourceRange: [...(blendIf.this ?? all)], destRange: [...(blendIf.underlying ?? all)] } : { sourceRange: all, destRange: all });
  return {
    compositeGrayBlendSource: channel === "gray" ? [...(blendIf.this ?? all)] : all,
    compositeGraphBlendDestinationRange: channel === "gray" ? [...(blendIf.underlying ?? all)] : all,
    ranges: ["red", "green", "blue"].map(pick),
  };
}

function psdBlend(blend: BlendMode | undefined): PsdBlendMode {
  return (blend ?? "normal").replace("-", " ") as PsdBlendMode;
}

function hex(color: string): [number, number, number] {
  const n = color.slice(1);
  return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)];
}

function alpha(color: string): number {
  return color.length === 9 ? parseInt(color.slice(7, 9), 16) / 255 : 1;
}

function rgb(color: string) {
  const [r, g, b] = hex(color);
  return { r, g, b };
}

function unionBounds(artboards: Artboard[]) {
  if (artboards.length === 0) throw new Error("Document has no artboards");
  return artboards.reduce(
    (acc, a) => ({
      left: Math.min(acc.left, a.frame.x),
      top: Math.min(acc.top, a.frame.y),
      right: Math.max(acc.right, a.frame.x + a.frame.w),
      bottom: Math.max(acc.bottom, a.frame.y + a.frame.h),
    }),
    { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
  );
}

function blit(dst: Uint8Array, dstW: number, src: Uint8Array, w: number, h: number, ox: number, oy: number): void {
  for (let y = 0; y < h; y++) dst.set(src.subarray(y * w * 4, (y + 1) * w * 4), ((oy + y) * dstW + ox) * 4);
}
