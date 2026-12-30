import { createHash } from "node:crypto";
import { PRESETS, type Artboard, type BrandAsset, type BrandContext, type BrandPackage, type Doc, type Layer, type Media, type Op, type OutputType } from "@gesso/core";
import { compose, fontFor, layerTransform, loadFonts, resolveFrame, settleDoc, textFit, transformPoint, type Affine, type AssetLoader, type Box, type LoadedFont, type TextFit } from "@gesso/render";
import {
  contrastRatio,
  evaluate,
  parseHex,
  tone,
  type Artwork,
  type Diagnostic,
  type EvidenceFill,
  type EvidenceFont,
  type EvidenceObject,
  type EvidencePage,
  type Outcome,
  type Phase,
  type Status,
} from "./evaluate.js";

export { compareDiagnostics, contrastRatio, matchScope, rgbDistance, type Diagnostic, type Outcome, type Phase, type Status } from "./evaluate.js";

// The brand audit: Gesso's adapter from documents (artboards, layers, transforms, fonts, fills) to the shared artwork
// evidence of Blazon v1, evaluated by evaluate.ts, plus Gesso's own additions: ready fixes as canvas_patch ops,
// limitations and notes. Anything that can't be measured with confidence becomes evidence the engine reviews.

/** A reversible edit for one diagnostic, as canvas_patch ops. Applied only when the user asks. */
export type Fix = {
  rule_id: string;
  object_id: string;
  ops: Op[];
  note: string;
};

export type Integrity = "verified" | "unverified" | "mismatch";

export type BrandReport = {
  schema_version: "1.0.0";
  brand_id: string | null;
  revision: number | null;
  brand_sha256: string | null;
  consumer: "gesso";
  artifact_id: string;
  artifact_sha256: string | null;
  phase: Phase;
  outcome: Outcome;
  diagnostics: Diagnostic[];
  /** Gesso's own additions, outside the shared contract. */
  gesso: {
    document_revision: number;
    blockers: string[];
    limitations: string[];
    notes: string[];
    /** Objects left out on purpose (misuse examples), as the contract asks: beside the report, not in it. */
    excluded: Array<{ object_id: string; page_id: string; reason: string }>;
    fixes: Fix[];
    counts: Record<Status, number>;
    output_type: OutputType | null;
    package_status: string | null;
    import_status: string | null;
    integrity: Integrity;
  };
};

export type AuditOptions = {
  phase?: Phase;
  outputType?: OutputType;
  scale?: number;
  artboards?: string[];
  integrity?: Integrity;
  now?: Date;
};

const DEFAULT_COUNTS = (): Record<Status, number> => ({
  pass: 0,
  fail: 0,
  review: 0,
  not_applicable: 0,
  exception: 0,
});

/** A canonical JSON form (sorted keys) so the same document always hashes the same. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as object)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const snapshotSha256 = (doc: Doc) => createHash("sha256").update(stableStringify(doc)).digest("hex");

type Node = {
  layer: Layer;
  artboard: Artboard;
  /** The layer's box in its parent's coordinates (groups don't scale children: frames are artboard px). */
  box: Box;
  /** Every transform from this layer and its groups. */
  matrix: Affine | undefined;
  /** The four corners of its box on the page, after every transform. */
  corners: Array<[number, number]>;
  bounds: Box;
  visible: boolean;
  ancestors: Layer[];
  /** A group above it masks, blends, fades or filters it, so what's seen isn't simply this layer. */
  composited: boolean;
  /** Its geometry can't be expressed as one affine transform (quad, warp). */
  distorted: boolean;
  order: number;
};

const aabb = (pts: Array<[number, number]>): Box => {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
};
const cornersOf = (b: Box): Array<[number, number]> => [
  [b.x, b.y],
  [b.x + b.w, b.y],
  [b.x + b.w, b.y + b.h],
  [b.x, b.y + b.h],
];
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const contains = (outer: Box, inner: Box) => outer.x <= inner.x + 0.5 && outer.y <= inner.y + 0.5 && outer.x + outer.w >= inner.x + inner.w - 0.5 && outer.y + outer.h >= inner.y + inner.h - 0.5;
const round = (n: number) => Math.round(n * 100) / 100;
function flatten(artboard: Artboard): Node[] {
  const nodes: Node[] = [];
  let order = 0;
  const visit = (layers: Layer[], parent: Box, inherited: Affine | undefined, ancestors: Layer[], visible: boolean, composited: boolean, distorted: boolean) => {
    for (const layer of layers) {
      const box = resolveFrame(layer.frame, parent);
      const quad = "quad" in layer && layer.quad ? layer.quad : undefined;
      const matrix = quad ? inherited : compose(inherited, layerTransform(layer, box));
      const corners = quad ? quad.map(([x, y]) => transformPoint(inherited, x, y)) : cornersOf(box).map(([x, y]) => transformPoint(matrix, x, y));
      const shown = visible && layer.visible !== false && (layer.opacity ?? 1) > 0;
      const warped = distorted || !!quad || !!layer.warp;
      nodes.push({
        layer,
        artboard,
        box,
        matrix,
        corners,
        bounds: aabb(corners),
        visible: shown,
        ancestors,
        composited,
        distorted: warped,
        order: order++,
      });
      if (layer.type === "group") {
        const changes = !!layer.mask || (layer.opacity ?? 1) < 1 || (layer.blend ?? "normal") !== "normal" || !!layer.filters?.length || !!layer.blendIf;
        visit(layer.children, box, matrix, [...ancestors, layer], shown, composited || changes, warped);
      }
    }
  };
  visit(artboard.layers, { x: 0, y: 0, w: artboard.frame.w, h: artboard.frame.h }, undefined, [], true, false, false);
  return nodes;
}

/** How a linear transform changes width against height, and how far it shears, from its effect on the two axes. */
function stretch(m: Affine | undefined): {
  ratio: number;
  shear: number;
  sx: number;
  sy: number;
} {
  if (!m) return { ratio: 1, shear: 0, sx: 1, sy: 1 };
  const [a, b, c, d] = m;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  const shear = Math.abs((a * c + b * d) / (sx * sy));
  return { ratio: sx / sy, shear, sx, sy };
}

const SOCIAL = /instagram|tiktok|facebook|linkedin|^x-|youtube|pinterest|og-image|iab-/;

/** The artboard's medium: as its brand_scope says, else print for presets sized in dpi, screen for social and web presets. */
function mediaOf(artboard: Artboard): {
  media: Media | undefined;
  inferred: boolean;
} {
  if (artboard.brand_scope?.media) return { media: artboard.brand_scope.media, inferred: false };
  const preset = artboard.preset ? PRESETS[artboard.preset] : undefined;
  if (preset && /\bdpi\b/.test(preset.name)) return { media: "print", inferred: true };
  if (artboard.preset && SOCIAL.test(artboard.preset)) return { media: "screen", inferred: true };
  return { media: undefined, inferred: false };
}

/** Millimetres per artboard pixel, when the physical output is known. */
function mmPerPx(artboard: Artboard): number | undefined {
  const scope = artboard.brand_scope;
  if (scope?.width_mm) return scope.width_mm / artboard.frame.w;
  if (scope?.dpi) return 25.4 / scope.dpi;
  const preset = artboard.preset ? PRESETS[artboard.preset] : undefined;
  const dpi = preset && /at (\d+) dpi/.exec(preset.name)?.[1];
  return dpi && preset.w === artboard.frame.w ? 25.4 / Number(dpi) : undefined;
}

type Under = { kind: "flat"; color: string; by: string } | { kind: "photo"; by: string } | { kind: "unknown"; by: string; why: string };

/** What is behind a box: the nearest layer below that covers it with one flat, opaque colour, or why that can't be known. */
function underneath(nodes: Node[], target: Node, box: Box, exclude: Set<string>): Under {
  for (let i = target.order - 1; i >= 0; i--) {
    const n = nodes[i]!;
    if (!n.visible || exclude.has(n.layer.id) || n.layer.type === "group" || !overlaps(n.bounds, box)) continue;
    const l = n.layer;
    if (l.type === "adjustment")
      return {
        kind: "unknown",
        by: l.id,
        why: "an adjustment layer changes what's below",
      };
    if (l.type === "image" || l.type === "smart") return contains(n.bounds, box) ? { kind: "photo", by: l.id } : { kind: "unknown", by: l.id, why: "a photo partly covers it" };
    const plain = (l.opacity ?? 1) === 1 && (l.fillOpacity ?? 1) === 1 && (l.blend ?? "normal") === "normal" && !l.mask && !l.filters?.length && !n.composited && !n.distorted;
    if (l.type === "shape") {
      const fill = l.fill;
      const rectangular = l.shape.kind === "rect" && !l.shape.radius && (!n.matrix || Math.abs(n.matrix[1]) < 1e-9 || Math.abs(n.matrix[0]) < 1e-9);
      if (typeof fill === "string" && parseHex(fill)!.a === 1 && plain && rectangular && contains(n.bounds, box))
        return {
          kind: "flat",
          color: fill.slice(0, 7).toUpperCase(),
          by: l.id,
        };
      return {
        kind: "unknown",
        by: l.id,
        why: typeof fill === "string" ? "a shape partly covers it, or is see-through, rounded or turned" : "a gradient is behind it",
      };
    }
    if (l.type === "text") return { kind: "unknown", by: l.id, why: "other text overlaps it" };
  }
  const bg = target.artboard.background;
  if (typeof bg === "string" && parseHex(bg)!.a === 1)
    return {
      kind: "flat",
      color: bg.slice(0, 7).toUpperCase(),
      by: `artboard ${target.artboard.id}`,
    };
  if (bg === undefined)
    return {
      kind: "unknown",
      by: `artboard ${target.artboard.id}`,
      why: "the artboard has no background (transparent)",
    };
  return {
    kind: "unknown",
    by: `artboard ${target.artboard.id}`,
    why: "the artboard's background is a gradient",
  };
}

// Logos: the layers that show a brand logo, how they're identified, and the artwork's box on the page.

type LogoInfo = {
  node: Node;
  /** The brand asset it shows, when known for sure: by its binding with matching bytes, or by its exact bytes. */
  assetId: string | undefined;
  claimed: string | undefined;
  identity: "bound" | "bytes" | "conflict" | "unidentified";
  /** The artwork (without padding) in the layer's own box coordinates. */
  art: Box;
  /** The artwork's corners on the page. */
  pageArt: Array<[number, number]>;
  cropped: boolean;
  exact: boolean;
  why?: string;
};

function logoInfo(doc: Doc, ctx: BrandContext, pkg: BrandPackage, node: Node, logos: Map<string, BrandAsset>): LogoInfo | undefined {
  const l = node.layer;
  const meta = l.meta ?? {};
  const claimed = meta.brand_asset_id;
  const byHash = l.type === "image" ? [...logos.values()].find((a) => doc.assets[l.asset]?.hash === a.sha256 && ctx.assets[a.id]?.available) : undefined;
  const isLogo = (claimed && logos.has(claimed)) || byHash || meta.role === "logo" || meta.semantic_role === "logo";
  if (!isLogo) return undefined;
  if (claimed && !logos.has(claimed) && !byHash && meta.role !== "logo") return undefined;
  let identity: LogoInfo["identity"] = "unidentified";
  let assetId: string | undefined;
  if (claimed && logos.has(claimed)) {
    if (l.type === "image") {
      const docHash = doc.assets[l.asset]?.hash;
      if (docHash === logos.get(claimed)!.sha256) [identity, assetId] = ["bound", claimed];
      else identity = "conflict";
    } else [identity, assetId] = ["bound", claimed];
  } else if (byHash) [identity, assetId] = ["bytes", byHash.id];

  const box = node.box;
  let art: Box = box;
  let cropped = false;
  let exact = l.type === "image";
  let why: string | undefined;
  const trim = assetId ? ctx.assets[assetId]?.trim : undefined;
  if (l.type === "image") {
    const asset = doc.assets[l.asset];
    const W = trim?.width ?? asset?.width;
    const H = trim?.height ?? asset?.height;
    const t = trim ?? (W && H ? { x: 0, y: 0, w: W, h: H } : undefined);
    if (!W || !H || !t) {
      exact = false;
      why = "the image's size isn't known";
    } else {
      const fit = l.fit ?? "cover";
      if (fit === "content-aware") {
        exact = false;
        why = "content-aware scaling reshapes the artwork unpredictably";
      }
      let [sx, sy, ox, oy] = [box.w / W, box.h / H, box.x, box.y];
      if (fit === "contain" || fit === "cover") {
        const s = fit === "contain" ? Math.min(sx, sy) : Math.max(sx, sy);
        const [fx, fy] = l.focus ?? [0.5, 0.5];
        [sx, sy] = [s, s];
        [ox, oy] = [box.x + (box.w - W * s) * (fit === "cover" ? fx : 0.5), box.y + (box.h - H * s) * (fit === "cover" ? fy : 0.5)];
      }
      art = { x: ox + t.x * sx, y: oy + t.y * sy, w: t.w * sx, h: t.h * sy };
      cropped = art.x < box.x - 0.5 || art.y < box.y - 0.5 || art.x + art.w > box.x + box.w + 0.5 || art.y + art.h > box.y + box.h + 0.5;
      if (!trim) why = "the artwork's transparent padding isn't known (not a verified brand asset), so the whole image counts";
    }
  } else {
    why = "a logo built from layers is measured by its frame, which may include padding";
  }
  if (l.mask) {
    exact = false;
    why = "a mask may hide part of the logo";
  }
  if (node.distorted) {
    exact = false;
    why = "perspective or warp distorts the logo";
  }
  const pageArt = node.distorted ? node.corners : cornersOf(art).map(([x, y]) => transformPoint(node.matrix, x, y));
  return {
    node,
    assetId,
    claimed,
    identity,
    art,
    pageArt,
    cropped,
    exact,
    ...(why ? { why } : {}),
  };
}

// Text: the role it plays, and the fonts it really draws in.

const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
const STYLE_WEIGHT: Record<string, number> = {
  thin: 100,
  hairline: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  regular: 400,
  normal: 400,
  book: 400,
  medium: 500,
  semibold: 600,
  demibold: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  black: 900,
  heavy: 900,
};
const styleWeight = (style: string) => STYLE_WEIGHT[norm(style).replace(/italic|oblique/, "") || "regular"] ?? 400;
type FontUse = { font: string; weight: number | undefined; where: string };

function fontUses(l: Extract<Layer, { type: "text" }>): FontUse[] {
  const uses: FontUse[] = [{ font: l.style.font, weight: l.style.weight, where: "style" }];
  (l.runs ?? []).forEach((r, i) => {
    if (r.font !== undefined || r.weight !== undefined)
      uses.push({
        font: r.font ?? l.style.font,
        weight: r.weight ?? l.style.weight,
        where: `runs.${i}`,
      });
  });
  return uses;
}

function textRole(l: Layer, pkg: BrandPackage): string | undefined {
  const meta = l.meta ?? {};
  if (meta.semantic_role) return meta.semantic_role;
  if (meta.font_token_id) return pkg.fonts.find((f) => f.id === meta.font_token_id)?.role;
  return meta.role && ["headline", "body", "cta", "logo"].includes(meta.role) ? meta.role : undefined;
}

function colorRole(l: Layer, pkg: BrandPackage): string | undefined {
  const meta = l.meta ?? {};
  if (meta.semantic_role) return meta.semantic_role;
  if (meta.color_token_id) return pkg.colors.find((c) => c.id === meta.color_token_id)?.role;
  return undefined;
}

const evidenceBackground = (under: Under) =>
  under.kind === "flat"
    ? { kind: tone(under.color), hex: under.color }
    : {
        kind: under.kind === "photo" ? ("photo" as const) : ("unknown" as const),
        hex: null,
      };
const intersect = (a: Box, b: Box): Box => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x),
    h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y),
  };
};
const rectOf = (b: Box) => ({
  x: round(b.x),
  y: round(b.y),
  width: round(b.w),
  height: round(b.h),
});

/** What the brand engine needs to know about a document: its artboards as pages of logos, text and shapes. */
export async function documentEvidence(doc: Doc, loader: AssetLoader, options: { outputType?: OutputType; artboards?: string[] } = {}) {
  const ctx = doc.brand_context!;
  const pkg = ctx.package as unknown as BrandPackage;
  const logos = new Map(pkg.assets.filter((a) => a.kind === "logo").map((a) => [a.id, a]));
  const { fonts } = await loadFonts(doc, loader);
  const notes: string[] = [];
  const limitations = new Set<string>();
  const pages: EvidencePage[] = [];
  const logoInfos = new Map<string, LogoInfo>();
  const artboards = doc.artboards.filter((a) => !options.artboards || options.artboards.includes(a.id));
  for (const artboard of artboards) {
    const nodes = flatten(artboard);
    let fits = new Map<string, TextFit>();
    try {
      fits = new Map((await textFit(doc, artboard.id, { loader })).map((f) => [f.layer, f]));
    } catch {
      limitations.add("Text couldn't be laid out, so text boxes are measured by their frames.");
    }
    const { media, inferred } = mediaOf(artboard);
    if (inferred) notes.push(`Artboard "${artboard.id}" is treated as ${media}, from its preset "${artboard.preset}"; set its brand_scope to say otherwise.`);
    const objects: EvidenceObject[] = [];
    const standsOn = new Set<string>();
    const insideLogo = (n: Node) => n.ancestors.some((a) => logos.has(a.meta?.brand_asset_id ?? "") || a.meta?.role === "logo");
    for (const n of nodes) {
      const l = n.layer;
      if (!n.visible || l.type === "adjustment" || insideLogo(n)) continue;
      const exemplar = l.meta?.brand_exemplar === true;
      const info = logoInfo(doc, ctx, pkg, n, logos);
      if (info) {
        logoInfos.set(l.id, info);
        const st = stretch(n.matrix);
        const shown = intersect(info.art, n.box);
        const pageBox = aabb(info.pageArt);
        const under = underneath(nodes, n, pageBox, new Set(n.ancestors.map((a) => a.id)));
        if (under.kind === "flat" && !under.by.startsWith("artboard ")) standsOn.add(under.by);
        const unresolved = !info.exact && (l.mask || n.distorted || (l.type === "image" && (l.fit ?? "cover") === "content-aware"));
        if (info.why) limitations.add(`Logo "${l.id}": ${info.why}.`);
        objects.push({
          id: l.id,
          type: "logo",
          asset_id: info.assetId ?? null,
          size: unresolved || shown.w <= 0 || shown.h <= 0 ? null : { width: shown.w * st.sx, height: shown.h * st.sy },
          shear: st.shear,
          bounds: rectOf(pageBox),
          bounds_exact: info.exact && !n.matrix,
          background: artboard.brand_scope?.background
            ? {
                kind: artboard.brand_scope.background,
                hex: under.kind === "flat" ? under.color : null,
              }
            : evidenceBackground(under),
          ...(exemplar ? { exemplar } : {}),
        });
        continue;
      }
      if (l.type === "group") continue;
      const role = l.meta?.role;
      const full = n.bounds.w >= artboard.frame.w - 0.5 && n.bounds.h >= artboard.frame.h - 0.5;
      const backgroundItem = full || role === "background" || role === "grade" || role === "overlay" || l.meta?.semantic_role === "background";
      if (l.type === "text") {
        if (!l.content.trim()) continue;
        const ink = fits.get(l.id)?.ink;
        const box = ink && !n.matrix && !n.distorted ? ink : n.bounds;
        const under = underneath(nodes, n, box, new Set(n.ancestors.map((a) => a.id)));
        const background = artboard.brand_scope?.background && under.kind !== "flat" ? { kind: artboard.brand_scope.background, hex: null } : evidenceBackground(under);
        const faces: EvidenceFont[] = fontUses(l).map((use) => {
          const choice = fontFor(fonts, use.font, use.weight);
          if (!choice)
            return {
              family: use.font,
              style: use.weight ? String(use.weight) : "Regular",
              substituted: true,
            };
          const face: LoadedFont = choice.font;
          return {
            family: face.family ?? face.alias ?? use.font,
            style: face.style ?? "Regular",
            ...(choice.fauxBold ? { substituted: true } : {}),
          };
        });
        if (faces.some((f) => f.substituted)) limitations.add(`Text "${l.id}" would draw in a substitute font (missing, or thickened as faux bold).`);
        const fills = [l.style.fill ?? "#000000", ...(l.runs ?? []).map((r) => r.fill).filter((f): f is string => !!f)];
        const plain = (l.opacity ?? 1) === 1 && (l.fillOpacity ?? 1) === 1 && (l.blend ?? "normal") === "normal" && !l.effects?.length && !l.mask && !n.composited;
        let fill: EvidenceFill = { kind: "unknown", hex: null };
        if (plain && fills.every((f) => typeof f === "string" && parseHex(f)!.a === 1)) {
          const flat = (fills as string[]).map((f) => f.slice(0, 7).toUpperCase());
          const worst = background.hex ? flat.sort((a, b) => contrastRatio(a, background.hex!) - contrastRatio(b, background.hex!))[0]! : flat[0]!;
          fill = { kind: "flat", hex: worst };
        } else if (plain && fills.some((f) => typeof f !== "string")) fill = { kind: "gradient", hex: null };
        const colorRoleOf = colorRole(l, pkg);
        objects.push({
          id: l.id,
          type: "text",
          role: textRole(l, pkg) ?? null,
          font: faces[0]!,
          ...(faces.length > 1 ? { fonts: faces.slice(1) } : {}),
          fill,
          ...(colorRoleOf ? { color_role: colorRoleOf } : {}),
          bounds: rectOf(box),
          bounds_exact: false,
          background,
          ...(exemplar ? { exemplar } : {}),
        });
        continue;
      }
      if (l.type === "shape") {
        const paint = l.fill;
        const plain = (l.opacity ?? 1) === 1 && (l.fillOpacity ?? 1) === 1 && (l.blend ?? "normal") === "normal" && !l.mask && !n.composited;
        const fill: EvidenceFill =
          typeof paint === "string"
            ? plain && parseHex(paint)!.a === 1
              ? { kind: "flat", hex: paint.slice(0, 7).toUpperCase() }
              : { kind: "unknown", hex: null }
            : paint
              ? { kind: "gradient", hex: null }
              : { kind: "unknown", hex: null };
        const rectangular = l.shape.kind === "rect" && !l.shape.radius && !n.matrix && !n.distorted;
        const colorRoleOf = colorRole(l, pkg);
        objects.push({
          id: l.id,
          type: "shape",
          fill,
          ...(colorRoleOf ? { color_role: colorRoleOf } : {}),
          bounds: rectOf(n.bounds),
          bounds_exact: rectangular,
          ...(backgroundItem ? { background_item: true } : {}),
          ...(exemplar ? { exemplar } : {}),
        });
        continue;
      }
      objects.push({
        id: l.id,
        type: "image",
        bounds: rectOf(n.bounds),
        bounds_exact: false,
        ...(backgroundItem ? { background_item: true } : {}),
        ...(exemplar ? { exemplar } : {}),
      });
    }
    // What a logo stands on is never in its way.
    for (const o of objects) if (standsOn.has(o.id)) o.background_item = true;
    const bg = artboard.background;
    pages.push({
      id: artboard.id,
      width: artboard.frame.w,
      height: artboard.frame.h,
      background: typeof bg === "string" && parseHex(bg)!.a === 1 ? { kind: tone(bg), hex: bg.slice(0, 7).toUpperCase() } : { kind: "unknown", hex: null },
      objects,
      media: media ?? null,
      ...(mmPerPx(artboard) ? { mm_per_unit: mmPerPx(artboard)! } : {}),
    });
  }
  const types = new Set(artboards.map((a) => options.outputType ?? a.brand_scope?.output_type ?? null));
  const media = new Set(pages.map((p) => p.media));
  const artwork: Artwork = {
    artifact_id: doc.id,
    output_type: types.size === 1 ? [...types][0]! : null,
    media: media.size === 1 ? ([...media][0] ?? null) : null,
    motion: false,
    pages,
  };
  return { artwork, notes, limitations, logoInfos };
}

/** Ready canvas_patch ops for the diagnostics Gesso can fix in place. */
function fixesFor(doc: Doc, ctx: BrandContext, pkg: BrandPackage, diagnostics: Diagnostic[], logoInfos: Map<string, LogoInfo>): Fix[] {
  const fixes: Fix[] = [];
  const logos = new Map(pkg.assets.filter((a) => a.kind === "logo").map((a) => [a.id, a]));
  const rules = new Map(pkg.rules.map((r) => [r.id, r]));
  const layerOf = (id: string): Layer | undefined => {
    let found: Layer | undefined;
    const walk = (ls: Layer[]) => ls.forEach((l) => (l.id === id ? (found = l) : l.type === "group" && walk(l.children)));
    doc.artboards.forEach((a) => walk(a.layers));
    return found;
  };
  for (const d of diagnostics) {
    if (d.status !== "fail" || !d.object_id) continue;
    const rule = rules.get(d.rule_id)!;
    const l = layerOf(d.object_id);
    if (!l) continue;
    const params = rule.params as Record<string, unknown>;
    if (rule.check === "logo_variant" && l.type === "image") {
      const bg = (d.observed as { background?: string } | null)?.background;
      const options = (params.allowed_asset_ids as string[]).map((id) => logos.get(id)!).filter((a) => ctx.assets[a.id]?.doc_asset);
      const pick = options.find((a) => (bg === "dark" ? a.variant === "reversed" : a.variant === "primary")) ?? options[0];
      if (pick)
        fixes.push({
          rule_id: d.rule_id,
          object_id: l.id,
          note: `Swap "${l.id}" to "${pick.id}", keeping its frame.`,
          ops: [
            {
              op: "set",
              target: `#${l.id}`,
              path: "asset",
              value: ctx.assets[pick.id]!.doc_asset,
            },
            {
              op: "set",
              target: `#${l.id}`,
              path: "meta.brand_asset_id",
              value: pick.id,
            },
          ],
        });
    }
    if (rule.check === "logo_aspect_ratio" && l.type === "image" && "x" in l.frame && (l.fit ?? "cover") === "fill" && !l.skew && !l.rotation && !l.flip) {
      const info = logoInfos.get(l.id);
      if (info?.assetId && !info.node.matrix) {
        const ref = logos.get(info.assetId)!.aspect_ratio!;
        const trim = ctx.assets[info.assetId]?.trim;
        const asset = doc.assets[l.asset];
        const [W, H] = [trim?.width ?? asset?.width ?? 1, trim?.height ?? asset?.height ?? 1];
        const [tw, th] = [trim?.w ?? W, trim?.h ?? H];
        const h = round((tw * l.frame.w * H) / (W * th * ref));
        const y = round(l.frame.y + (l.frame.h - h) / 2);
        fixes.push({
          rule_id: d.rule_id,
          object_id: l.id,
          note: `Make "${l.id}" ${l.frame.w}×${h} (centred where it is) so the logo keeps its proportions.`,
          ops: [
            {
              op: "set",
              target: `#${l.id}`,
              path: "frame",
              value: { ...l.frame, y, h },
            },
          ],
        });
      }
    }
    if (rule.check === "logo_aspect_ratio") {
      const info = logoInfos.get(l.id);
      const source = info && [info.node.layer, ...info.node.ancestors].reverse().find((x) => x.skew && (x.skew[0] || x.skew[1]));
      if (source) d.suggested_fix = source.id === l.id ? `Remove the skew on "${l.id}".` : `The distortion comes from group "${source.id}"'s skew; take the logo out of that group or remove the skew.`;
    }
    if (rule.check === "font_role" && l.type === "text") {
      const target = pkg.fonts.find((f) => f.id === (params.allowed_font_ids as string[])[0])!;
      const weight = styleWeight(target.style);
      const ops: Op[] = [
        {
          op: "set",
          target: `#${l.id}`,
          path: "style.font",
          value: target.family,
        },
        { op: "set", target: `#${l.id}`, path: "style.weight", value: weight },
        {
          op: "set",
          target: `#${l.id}`,
          path: "meta.font_token_id",
          value: target.id,
        },
      ];
      (l.runs ?? []).forEach((r, i) => {
        if (r.font !== undefined || r.weight !== undefined)
          ops.push(
            {
              op: "set",
              target: `#${l.id}`,
              path: `runs.${i}.font`,
              value: target.family,
            },
            {
              op: "set",
              target: `#${l.id}`,
              path: `runs.${i}.weight`,
              value: weight,
            },
          );
      });
      fixes.push({
        rule_id: d.rule_id,
        object_id: l.id,
        note: `Set "${l.id}" in ${target.family} ${target.style}.`,
        ops,
      });
    }
    if (rule.check === "color_role" && (l.type === "shape" || l.type === "text")) {
      const nearest = pkg.colors.find((c) => c.id === (d.observed as { nearest?: string } | null)?.nearest);
      if (nearest)
        fixes.push({
          rule_id: d.rule_id,
          object_id: l.id,
          note: `Set "${l.id}" to ${nearest.id}.`,
          ops: [
            {
              op: "set",
              target: `#${l.id}`,
              path: l.type === "shape" ? "fill" : "style.fill",
              value: nearest.hex.toUpperCase(),
            },
            {
              op: "set",
              target: `#${l.id}`,
              path: "meta.color_token_id",
              value: nearest.id,
            },
          ],
        });
    }
  }
  return fixes.sort((a, b) => (a.rule_id + a.object_id < b.rule_id + b.object_id ? -1 : 1));
}

/**
 * Audits a document against its brand package: document → evidence → the shared rule engine. Deterministic: the same
 * document, package and options give the same sorted diagnostics.
 */
export async function auditBrand(original: Doc, loader: AssetLoader, options: AuditOptions = {}): Promise<BrandReport> {
  const phase = options.phase ?? "preview";
  const ctx = original.brand_context;
  const counts = DEFAULT_COUNTS();
  const base = {
    schema_version: "1.0.0" as const,
    consumer: "gesso" as const,
    artifact_id: original.id,
    artifact_sha256: phase === "post_export" ? null : snapshotSha256(original),
    phase,
  };
  const integrity = options.integrity ?? "unverified";
  if (!ctx) {
    return {
      ...base,
      brand_id: null,
      revision: null,
      brand_sha256: null,
      outcome: "not_governed",
      diagnostics: [],
      gesso: {
        document_revision: original.revision,
        blockers: [],
        limitations: ["This document has no brand package, so nothing was checked against a brand. Its output is ungoverned."],
        notes: [],
        excluded: [],
        fixes: [],
        counts,
        output_type: options.outputType ?? null,
        package_status: null,
        import_status: null,
        integrity,
      },
    };
  }
  const pkg = ctx.package as unknown as BrandPackage;
  const doc = await settleDoc(original, { loader });
  const { artwork, notes, limitations, logoInfos } = await documentEvidence(doc, loader, {
    ...(options.outputType ? { outputType: options.outputType } : {}),
    ...(options.artboards ? { artboards: options.artboards } : {}),
  });
  if (integrity === "unverified") limitations.add("The cached brand.json couldn't be re-read to confirm its digest; the copy stored in the document was used.");
  if (phase !== "post_export") limitations.add("The audit reads the document; exported pixels are checked separately after export.");
  const result = evaluate(pkg, artwork, {
    phase,
    assets: ctx.import_status === "verified" ? "verified" : "unavailable",
    now: options.now ?? new Date(),
    ...(options.scale ? { scale: options.scale } : {}),
    integrityMismatch: integrity === "mismatch",
  });
  // Pages are artboards in Gesso.
  for (const d of result.diagnostics) if (d.location?.page_id) d.location = { artboard_id: d.location.page_id, ...d.location };
  const fixes = fixesFor(original, ctx, pkg, result.diagnostics, logoInfos);
  for (const d of result.diagnostics) counts[d.status]++;
  return {
    ...base,
    brand_id: ctx.brand_id,
    revision: ctx.revision,
    brand_sha256: ctx.brand_sha256,
    outcome: result.outcome,
    diagnostics: result.diagnostics,
    gesso: {
      document_revision: original.revision,
      blockers: result.blockers,
      limitations: [...limitations].sort(),
      notes: [...notes, ...result.notes],
      excluded: result.excluded,
      fixes,
      counts,
      output_type: artwork.output_type,
      package_status: pkg.status,
      import_status: ctx.import_status,
      integrity,
    },
  };
}

/** A short human summary of a report: the outcome, then each unresolved issue with its object and fix. */
export function summarize(report: BrandReport): string {
  if (report.outcome === "not_governed") return "Not governed: this document has no brand package.";
  const lines = [
    `Brand ${report.brand_id} r${report.revision}: ${report.outcome.toUpperCase()} (${Object.entries(report.gesso.counts)
      .filter(([, n]) => n)
      .map(([s, n]) => `${n} ${s}`)
      .join(", ")})`,
  ];
  for (const b of report.gesso.blockers) lines.push(`BLOCKED: ${b}`);
  for (const d of report.diagnostics) {
    if (d.status !== "fail" && d.status !== "review") continue;
    lines.push(
      `- [${d.status} · ${d.severity}] ${d.rule_id}${d.object_id ? ` on "${d.object_id}"` : ""}${d.location?.artboard_id ? ` (${d.location.artboard_id})` : ""}: ${d.message}${d.suggested_fix ? ` Fix: ${d.suggested_fix}` : ""}`,
    );
  }
  return lines.join("\n");
}
