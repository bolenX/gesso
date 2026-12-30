import { createHash } from "node:crypto";
import { PRESETS, type Artboard, type Background, type BrandAsset, type BrandContext, type BrandFont, type BrandPackage, type BrandRule, type Doc, type Layer, type Media, type Op, type OutputType, type RuleScope, type Severity } from "@gesso/core";
import { compose, fontFor, layerTransform, loadFonts, resolveFrame, settleDoc, textFit, transformPoint, type Affine, type AssetLoader, type Box, type LoadedFont, type TextFit } from "@gesso/render";

// The brand audit: Gesso's adapter from documents (artboards, layers, transforms, fonts, fills) to the shared Blazon
// v1 rule semantics, and the standard validation result. Every objective check is a typed, deterministic validator;
// anything it can't measure with confidence (photos, gradients, masks, warps, unmapped text) is "review", never a pass.

export type Status = "pass" | "fail" | "review" | "not_applicable" | "exception";
export type Confidence = "high" | "medium" | "low";
export type Phase = "preview" | "preflight" | "post_export";
export type Outcome = "pass" | "review" | "blocked" | "not_governed";

export type Location = { page_id?: string; artboard_id?: string; x?: number; y?: number; width?: number; height?: number };

export type Diagnostic = {
  rule_id: string;
  status: Status;
  severity: Severity;
  object_id?: string;
  location?: Location;
  observed: Record<string, unknown> | null;
  expected: Record<string, unknown> | null;
  message: string;
  suggested_fix?: string;
  confidence: Confidence;
  exception_id?: string;
};

/** A reversible edit for one diagnostic, as canvas_patch ops. Applied only when the user asks. */
export type Fix = { rule_id: string; object_id: string; ops: Op[]; note: string };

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
    /** Why approved export is blocked, beyond failing error rules. */
    blockers: string[];
    /** What this audit could not check, or checked only approximately. */
    limitations: string[];
    notes: string[];
    fixes: Fix[];
    counts: Record<Status, number>;
    output_type: OutputType | null;
    package_status: string | null;
    import_status: string | null;
    integrity: Integrity;
  };
};

export type Integrity = "verified" | "unverified" | "mismatch";

export type AuditOptions = {
  phase?: Phase;
  /** What is being produced; scopes rules by output_types. Left out, the artboards' brand_scope says, else unknown. */
  outputType?: OutputType;
  /** Export scale for raster output: minimum sizes are measured in output pixels. */
  scale?: number;
  /** Only these artboards. */
  artboards?: string[];
  /** Whether the imported brand.json still matches its digest in the project cache. */
  integrity?: Integrity;
  /** For exceptions' expiry; defaults to now. */
  now?: Date;
};

const DEFAULT_COUNTS = (): Record<Status, number> => ({ pass: 0, fail: 0, review: 0, not_applicable: 0, exception: 0 });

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

// Colour maths: sRGB hex, WCAG relative luminance in linear light, Euclidean RGB distance.

export function parseHex(hex: string): { r: number; g: number; b: number; a: number } | undefined {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(hex);
  if (!m) return undefined;
  return { r: parseInt(m[1]!, 16), g: parseInt(m[2]!, 16), b: parseInt(m[3]!, 16), a: m[4] ? parseInt(m[4], 16) / 255 : 1 };
}

export function luminance(hex: string): number {
  const c = parseHex(hex)!;
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

export function contrastRatio(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function rgbDistance(a: string, b: string): number {
  const [x, y] = [parseHex(a)!, parseHex(b)!];
  return Math.hypot(x.r - y.r, x.g - y.g, x.b - y.b);
}

/** Light when black text would contrast more than white on it. */
const tone = (hex: string): "light" | "dark" => (contrastRatio(hex, "#000000") >= contrastRatio(hex, "#FFFFFF") ? "light" : "dark");

// Scope: AND across fields, OR within each. An unknown value where the rule names that field is "unknown": review.

type ScopeInput = { media: Media | undefined; background: Background | undefined; output_type: OutputType | undefined };

export function matchScope(scope: RuleScope, input: ScopeInput): { match: "yes" | "no" | "unknown"; unknown: string[] } {
  const unknown: string[] = [];
  const fields: Array<[keyof RuleScope, string | undefined]> = [
    ["media", input.media],
    ["backgrounds", input.background === "unknown" ? undefined : input.background],
    ["output_types", input.output_type],
  ];
  for (const [field, value] of fields) {
    const allowed = scope[field] as string[] | undefined;
    if (!allowed) continue;
    if (value === undefined) {
      // A rule that includes "unknown" backgrounds applies to unknown backgrounds.
      if (field === "backgrounds" && allowed.includes("unknown")) continue;
      unknown.push(field);
      continue;
    }
    if (!allowed.includes(value)) return { match: "no", unknown };
  }
  return { match: unknown.length ? "unknown" : "yes", unknown };
}

// The document, flattened for rules: every layer in paint order with its box, its full transform, and its page bounds.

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
const rect = (b: Box) => ({ x: round(b.x), y: round(b.y), width: round(b.w), height: round(b.h) });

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
      nodes.push({ layer, artboard, box, matrix, corners, bounds: aabb(corners), visible: shown, ancestors, composited, distorted: warped, order: order++ });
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
function stretch(m: Affine | undefined): { ratio: number; shear: number; sx: number; sy: number } {
  if (!m) return { ratio: 1, shear: 0, sx: 1, sy: 1 };
  const [a, b, c, d] = m;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  const shear = Math.abs((a * c + b * d) / (sx * sy));
  return { ratio: sx / sy, shear, sx, sy };
}

const SOCIAL = /instagram|tiktok|facebook|linkedin|^x-|youtube|pinterest|og-image|iab-/;

/** The artboard's medium: as its brand_scope says, else print for presets sized in dpi, screen for social and web presets. */
function mediaOf(artboard: Artboard): { media: Media | undefined; inferred: boolean } {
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
    if (l.type === "adjustment") return { kind: "unknown", by: l.id, why: "an adjustment layer changes what's below" };
    if (l.type === "image" || l.type === "smart") return contains(n.bounds, box) ? { kind: "photo", by: l.id } : { kind: "unknown", by: l.id, why: "a photo partly covers it" };
    const plain = (l.opacity ?? 1) === 1 && (l.fillOpacity ?? 1) === 1 && (l.blend ?? "normal") === "normal" && !l.mask && !l.filters?.length && !n.composited && !n.distorted;
    if (l.type === "shape") {
      const fill = l.fill;
      const rectangular = l.shape.kind === "rect" && !l.shape.radius && (!n.matrix || Math.abs(n.matrix[1]) < 1e-9 || Math.abs(n.matrix[0]) < 1e-9);
      if (typeof fill === "string" && parseHex(fill)!.a === 1 && plain && rectangular && contains(n.bounds, box)) return { kind: "flat", color: fill.slice(0, 7).toUpperCase(), by: l.id };
      return { kind: "unknown", by: l.id, why: typeof fill === "string" ? "a shape partly covers it, or is see-through, rounded or turned" : "a gradient is behind it" };
    }
    if (l.type === "text") return { kind: "unknown", by: l.id, why: "other text overlaps it" };
  }
  const bg = target.artboard.background;
  if (typeof bg === "string" && parseHex(bg)!.a === 1) return { kind: "flat", color: bg.slice(0, 7).toUpperCase(), by: `artboard ${target.artboard.id}` };
  if (bg === undefined) return { kind: "unknown", by: `artboard ${target.artboard.id}`, why: "the artboard has no background (transparent)" };
  return { kind: "unknown", by: `artboard ${target.artboard.id}`, why: "the artboard's background is a gradient" };
}

const backgroundOf = (under: Under): Background => (under.kind === "flat" ? tone(under.color) : under.kind === "photo" ? "photo" : "unknown");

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
  return { node, assetId, claimed, identity, art, pageArt, cropped, exact, ...(why ? { why } : {}) };
}

// Text: the role it plays, and the fonts it really draws in.

const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
const STYLE_WEIGHT: Record<string, number> = { thin: 100, hairline: 100, extralight: 200, ultralight: 200, light: 300, regular: 400, normal: 400, book: 400, medium: 500, semibold: 600, demibold: 600, bold: 700, extrabold: 800, ultrabold: 800, black: 900, heavy: 900 };
const styleWeight = (style: string) => STYLE_WEIGHT[norm(style).replace(/italic|oblique/, "") || "regular"] ?? 400;
const sameStyle = (a: string | undefined, b: string) => norm(a || "Regular").replace(/^normal$/, "regular") === norm(b).replace(/^normal$/, "regular");

type FontUse = { font: string; weight: number | undefined; where: string };

function fontUses(l: Extract<Layer, { type: "text" }>): FontUse[] {
  const uses: FontUse[] = [{ font: l.style.font, weight: l.style.weight, where: "style" }];
  (l.runs ?? []).forEach((r, i) => {
    if (r.font !== undefined || r.weight !== undefined) uses.push({ font: r.font ?? l.style.font, weight: r.weight ?? l.style.weight, where: `runs.${i}` });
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

/**
 * Audits a document against its brand package. Deterministic: the same document, package and options give the
 * same sorted diagnostics.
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
  if (!ctx) {
    return {
      ...base,
      brand_id: null,
      revision: null,
      brand_sha256: null,
      outcome: "not_governed",
      diagnostics: [],
      gesso: { document_revision: original.revision, blockers: [], limitations: ["This document has no brand package, so nothing was checked against a brand. Its output is ungoverned."], notes: [], fixes: [], counts, output_type: options.outputType ?? null, package_status: null, import_status: null, integrity: "unverified" },
    };
  }
  const pkg = ctx.package as unknown as BrandPackage;
  const doc = await settleDoc(original, { loader });
  const integrity = options.integrity ?? "unverified";
  const now = options.now ?? new Date();
  const scale = options.scale ?? 1;
  const diagnostics: Diagnostic[] = [];
  const fixes: Fix[] = [];
  const limitations = new Set<string>();
  const notes: string[] = [];
  const blockers: string[] = [];

  if (pkg.status !== "approved") blockers.push(`The brand package is ${pkg.status}, not approved: approved export needs an approved revision.`);
  if (ctx.import_status !== "verified") blockers.push("The package was imported as plain JSON, so its asset bytes are unverified: import the .blazon.zip for approved export.");
  if (integrity === "mismatch") blockers.push("The imported brand.json no longer matches its SHA-256 in the project cache: re-import the package.");
  if (integrity === "unverified") limitations.add("The cached brand.json couldn't be re-read to confirm its digest; the copy stored in the document was used.");

  const logos = new Map(pkg.assets.filter((a) => a.kind === "logo").map((a) => [a.id, a]));
  const fontsById = new Map(pkg.fonts.map((f) => [f.id, f]));
  const colorsById = new Map(pkg.colors.map((c) => [c.id, c]));
  const { fonts } = await loadFonts(doc, loader);
  const artboards = doc.artboards.filter((a) => !options.artboards || options.artboards.includes(a.id));
  const perBoard = new Map<string, { nodes: Node[]; logos: LogoInfo[]; fits: Map<string, TextFit>; media: Media | undefined; inferred: boolean }>();
  for (const artboard of artboards) {
    const nodes = flatten(artboard);
    const found = nodes.filter((n) => n.layer.type !== "adjustment").flatMap((n) => {
      // A logo inside a logo group is part of that group's logo, not another one.
      if (n.ancestors.some((a) => logos.has(a.meta?.brand_asset_id ?? "") || a.meta?.role === "logo")) return [];
      const info = logoInfo(doc, ctx, pkg, n, logos);
      return info ? [info] : [];
    });
    let fits = new Map<string, TextFit>();
    try {
      fits = new Map((await textFit(doc, artboard.id, { loader })).map((f) => [f.layer, f]));
    } catch {
      limitations.add("Text couldn't be laid out, so text boxes are measured by their frames.");
    }
    const { media, inferred } = mediaOf(artboard);
    if (inferred) notes.push(`Artboard "${artboard.id}" is treated as ${media}, from its preset "${artboard.preset}"; set its brand_scope to say otherwise.`);
    perBoard.set(artboard.id, { nodes, logos: found, fits, media, inferred });
  }
  const outputOf = (a: Artboard): OutputType | undefined => options.outputType ?? a.brand_scope?.output_type;

  const textBox = (n: Node, fits: Map<string, TextFit>): { box: Box; exact: boolean } => {
    const ink = fits.get(n.layer.id)?.ink;
    if (ink && !n.matrix && !n.distorted) return { box: ink, exact: true };
    return { box: n.bounds, exact: false };
  };

  const add = (rule: BrandRule, d: Omit<Diagnostic, "rule_id" | "severity" | "message"> & { message?: string }) =>
    diagnostics.push({ rule_id: rule.id, severity: rule.severity, message: d.message ?? rule.message, ...d });
  const where = (n: Node, box?: Box): Location => ({ artboard_id: n.artboard.id, ...rect(box ?? n.bounds) });

  /** Scope for one object: rules scoped by something unknown come back as review, naming what's unknown. */
  const scoped = (rule: BrandRule, artboard: Artboard, background: Background | undefined, n?: Node): boolean => {
    const { media } = perBoard.get(artboard.id)!;
    const s = matchScope(rule.scope, { media, background: artboard.brand_scope?.background ?? background, output_type: outputOf(artboard) });
    if (s.match === "yes") return true;
    if (s.match === "unknown") {
      add(rule, {
        status: "review",
        ...(n ? { object_id: n.layer.id, location: where(n) } : { location: { artboard_id: artboard.id } }),
        observed: { unknown_scope: s.unknown, media: media ?? null, output_type: outputOf(artboard) ?? null, background: background ?? null },
        expected: { scope: rule.scope },
        suggested_fix: `Say what this artboard is for with brand_scope (${s.unknown.map((u) => (u === "backgrounds" ? "background" : u === "output_types" ? "output_type" : u)).join(", ")}) so the rule can be decided.`,
        confidence: "low",
      });
    }
    return false;
  };

  for (const rule of [...pkg.rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!rule.enabled) continue;
    const before = diagnostics.length;
    const params = rule.params as Record<string, unknown>;
    switch (rule.check) {
      case "logo_variant": {
        const allowed = params.allowed_asset_ids as string[];
        for (const artboard of artboards) {
          const board = perBoard.get(artboard.id)!;
          for (const logo of board.logos) {
            const n = logo.node;
            if (!n.visible) continue;
            const under = underneath(board.nodes, n, aabb(logo.pageArt), new Set(n.ancestors.map((a) => a.id)));
            const background = backgroundOf(under);
            if (!scoped(rule, artboard, background, n)) continue;
            const observed = { asset_id: logo.assetId ?? null, background: artboard.brand_scope?.background ?? background, background_from: under.by, ...(logo.claimed && logo.identity === "conflict" ? { bound_asset_id: logo.claimed } : {}) };
            if (logo.identity === "unidentified" || logo.identity === "conflict") {
              add(rule, {
                status: "review",
                object_id: n.layer.id,
                location: where(n),
                observed: { ...observed, identity: logo.identity },
                expected: { allowed_asset_ids: allowed },
                suggested_fix:
                  logo.identity === "conflict"
                    ? `The layer says it is "${logo.claimed}" but its image isn't that asset's bytes. Point it at the approved asset (set "asset" to the brand asset's doc asset) or correct meta.brand_asset_id.`
                    : "This looks like a logo but isn't bound to an approved brand asset. Replace it with an approved logo asset, or set meta.brand_asset_id if it is one.",
                confidence: "low",
              });
              continue;
            }
            if (allowed.includes(logo.assetId!)) {
              add(rule, { status: "pass", object_id: n.layer.id, location: where(n), observed, expected: { allowed_asset_ids: allowed }, confidence: under.kind === "flat" || artboard.brand_scope?.background ? "high" : "medium" });
              continue;
            }
            const bg = artboard.brand_scope?.background ?? background;
            const prefer = allowed.map((id) => logos.get(id)!).filter((a) => ctx.assets[a.id]?.doc_asset);
            const pick = prefer.find((a) => (bg === "dark" ? a.variant === "reversed" : a.variant === "primary")) ?? prefer[0];
            add(rule, {
              status: "fail",
              object_id: n.layer.id,
              location: where(n),
              observed,
              expected: { allowed_asset_ids: allowed },
              suggested_fix: pick ? `Swap to the approved "${pick.id}" asset (${pick.variant}); position and size stay the same.` : `Use one of: ${allowed.join(", ")}.`,
              confidence: "high",
            });
            if (pick && n.layer.type === "image") {
              fixes.push({
                rule_id: rule.id,
                object_id: n.layer.id,
                note: `Swap "${n.layer.id}" to "${pick.id}", keeping its frame.`,
                ops: [
                  { op: "set", target: `#${n.layer.id}`, path: "asset", value: ctx.assets[pick.id]!.doc_asset },
                  { op: "set", target: `#${n.layer.id}`, path: "meta.brand_asset_id", value: pick.id },
                ],
              });
            }
          }
        }
        break;
      }
      case "logo_aspect_ratio": {
        const tol = params.max_relative_error as number;
        for (const artboard of artboards) {
          for (const logo of perBoard.get(artboard.id)!.logos) {
            const n = logo.node;
            if (!n.visible || !scoped(rule, artboard, undefined, n)) continue;
            const ref = logo.assetId ? logos.get(logo.assetId)!.aspect_ratio! : undefined;
            if (!ref || logo.identity === "unidentified" || logo.identity === "conflict") {
              add(rule, { status: "review", object_id: n.layer.id, location: where(n), observed: { identity: logo.identity, note: "no approved reference ratio for an unidentified logo" }, expected: { max_relative_error: tol }, suggested_fix: "Bind the logo to an approved brand asset so its proportions can be checked.", confidence: "low" });
              continue;
            }
            if (!logo.exact && logo.why && n.layer.type === "image") {
              add(rule, { status: "review", object_id: n.layer.id, location: where(n), observed: { note: logo.why }, expected: { aspect_ratio: ref, max_relative_error: tol }, suggested_fix: "Remove the mask, warp or perspective from the logo, or check it by eye.", confidence: "low" });
              continue;
            }
            const st = stretch(n.matrix);
            const ratio = (logo.art.w / logo.art.h) * st.ratio;
            const error = Math.abs(ratio / ref - 1);
            const shearing = st.shear > tol;
            const observed = { aspect_ratio: round(ratio * 1000) / 1000, relative_error: round(error * 10000) / 10000, ...(st.shear > 1e-6 ? { shear: round(st.shear * 1000) / 1000 } : {}), ...(logo.cropped ? { cropped: true } : {}) };
            const source = [n.layer, ...n.ancestors].reverse().find((l) => l.skew && (l.skew[0] || l.skew[1]));
            if (error <= tol && !shearing && !logo.cropped) {
              add(rule, { status: "pass", object_id: n.layer.id, location: where(n), observed, expected: { aspect_ratio: ref, max_relative_error: tol }, confidence: logo.exact ? "high" : "medium" });
              continue;
            }
            const fix = logo.cropped
              ? `The frame crops the logo (fit "cover"); set fit to "contain" or give the frame the logo's ${ref}:1 proportions.`
              : source && source.id !== n.layer.id
                ? `The distortion comes from group "${source.id}"'s skew; take the logo out of that group or remove the skew.`
                : source
                  ? `Remove the skew on "${n.layer.id}".`
                  : `Restore the logo's ${ref}:1 proportions (scale it evenly).`;
            add(rule, { status: "fail", object_id: n.layer.id, location: where(n), observed, expected: { aspect_ratio: ref, max_relative_error: tol }, suggested_fix: fix, confidence: logo.exact ? "high" : "medium" });
            const l = n.layer;
            if (l.type === "image" && "x" in l.frame && !logo.cropped && !source && st.shear < 1e-6 && Math.abs(st.ratio - 1) < 1e-6 && (l.fit ?? "cover") === "fill") {
              const trim = ctx.assets[logo.assetId!]?.trim;
              const asset = doc.assets[l.asset];
              const [W, H] = [trim?.width ?? asset?.width ?? 1, trim?.height ?? asset?.height ?? 1];
              const [tw, th] = [trim?.w ?? W, trim?.h ?? H];
              const h = round((tw * l.frame.w * H) / (W * th * ref));
              const y = round(l.frame.y + (l.frame.h - h) / 2);
              fixes.push({ rule_id: rule.id, object_id: l.id, note: `Make "${l.id}" ${l.frame.w}×${h} (centred where it is) so the logo keeps its proportions.`, ops: [{ op: "set", target: `#${l.id}`, path: "frame", value: { ...l.frame, y, h } }] });
            }
          }
        }
        break;
      }
      case "logo_clear_space": {
        const k = params.min_ratio_to_logo_height as number;
        for (const artboard of artboards) {
          const board = perBoard.get(artboard.id)!;
          for (const logo of board.logos) {
            const n = logo.node;
            if (!n.visible || !scoped(rule, artboard, undefined, n)) continue;
            const art = aabb(logo.pageArt);
            const height = logo.art.h * stretch(n.matrix).sy;
            const pad = height * k;
            const zone = { x: art.x - pad, y: art.y - pad, w: art.w + 2 * pad, h: art.h + 2 * pad };
            const mine = new Set([n.layer.id, ...n.ancestors.map((a) => a.id)]);
            const inside = (l: Layer): string[] => (l.type === "group" ? [l.id, ...l.children.flatMap(inside)] : [l.id]);
            for (const id of inside(n.layer)) mine.add(id);
            const hits: Array<{ id: string; exact: boolean }> = [];
            for (const other of board.nodes) {
              const l = other.layer;
              if (!other.visible || mine.has(l.id) || l.type === "group" || l.type === "adjustment") continue;
              if (l.meta?.role === "background" || l.meta?.semantic_role === "background" || l.meta?.role === "grade" || l.meta?.role === "overlay") continue;
              const covers = other.bounds.w >= artboard.frame.w - 0.5 && other.bounds.h >= artboard.frame.h - 0.5;
              if (covers) continue; // full-bleed layers are backgrounds, whatever they're called
              const { box, exact } = l.type === "text" ? textBox(other, board.fits) : { box: other.bounds, exact: l.type === "shape" && !other.matrix && !other.distorted };
              if (overlaps(box, zone) && !contains(box, art)) hits.push({ id: l.id, exact });
            }
            const edge = zone.x < -0.5 || zone.y < -0.5 || zone.x + zone.w > artboard.frame.w + 0.5 || zone.y + zone.h > artboard.frame.h + 0.5;
            const observed = { clear_space_px: round(pad), intruders: hits.map((h) => h.id), ...(edge ? { too_close_to_edge: true } : {}) };
            const expected = { min_ratio_to_logo_height: k, clear_space_px: round(pad) };
            if (!hits.length && !edge) add(rule, { status: "pass", object_id: n.layer.id, location: where(n, art), observed, expected, confidence: logo.exact ? "high" : "medium" });
            else if (edge || hits.some((h) => h.exact)) add(rule, { status: "fail", object_id: n.layer.id, location: where(n, zone), observed, expected, suggested_fix: `Keep ${round(pad)} px clear around the logo${hits.length ? `: move ${hits.map((h) => `"${h.id}"`).join(", ")} out of it` : ""}${edge ? ", and away from the artboard edge" : ""}.`, confidence: "medium" });
            else add(rule, { status: "review", object_id: n.layer.id, location: where(n, zone), observed, expected, suggested_fix: "Check by eye: only bounding boxes overlap the clear space (photos or turned layers).", confidence: "low" });
          }
        }
        break;
      }
      case "logo_min_size": {
        for (const artboard of artboards) {
          const board = perBoard.get(artboard.id)!;
          for (const logo of board.logos) {
            const n = logo.node;
            if (!n.visible || !scoped(rule, artboard, undefined, n)) continue;
            const widthPx = logo.art.w * stretch(n.matrix).sx;
            const physical = board.media === "print" || board.media === "fabrication";
            if (physical && params.min_width_mm !== undefined) {
              const mm = mmPerPx(artboard);
              if (!mm) {
                add(rule, { status: "review", object_id: n.layer.id, location: where(n), observed: { width_px: round(widthPx), physical_size: "unknown" }, expected: { min_width_mm: params.min_width_mm as number }, suggested_fix: "Give the artboard its physical size (brand_scope.dpi or width_mm) so print size can be checked.", confidence: "low" });
                continue;
              }
              const widthMm = widthPx * mm;
              const ok = widthMm >= (params.min_width_mm as number);
              add(rule, { status: ok ? "pass" : "fail", object_id: n.layer.id, location: where(n), observed: { width_mm: round(widthMm) }, expected: { min_width_mm: params.min_width_mm as number }, ...(ok ? {} : { suggested_fix: `Make the logo at least ${params.min_width_mm} mm wide.` }), confidence: logo.exact ? "high" : "medium" });
            } else if (!physical && params.min_width_px !== undefined) {
              const out = widthPx * scale;
              const ok = out >= (params.min_width_px as number);
              add(rule, { status: ok ? "pass" : "fail", object_id: n.layer.id, location: where(n), observed: { width_px: round(out), output_scale: scale }, expected: { min_width_px: params.min_width_px as number }, ...(ok ? {} : { suggested_fix: `Make the logo at least ${params.min_width_px} px wide in the output.` }), confidence: logo.exact ? "high" : "medium" });
            } else {
              add(rule, { status: "review", object_id: n.layer.id, location: where(n), observed: { media: board.media ?? null }, expected: params, suggested_fix: physical ? "This rule gives a pixel minimum; print needs min_width_mm." : "This rule gives a millimetre minimum; screen output needs min_width_px.", confidence: "low" });
            }
          }
        }
        break;
      }
      case "font_role": {
        const role = params.role as string;
        const allowed = (params.allowed_font_ids as string[]).map((id) => fontsById.get(id)!) as BrandFont[];
        const fallbackOk = params.allow_fallbacks === true;
        for (const artboard of artboards) {
          const board = perBoard.get(artboard.id)!;
          for (const n of board.nodes) {
            const l = n.layer;
            if (l.type !== "text" || !n.visible || !l.content.trim()) continue;
            const r = textRole(l, pkg);
            if (r === undefined) {
              if (!scoped(rule, artboard, undefined, n)) continue;
              add(rule, { status: "review", object_id: l.id, location: where(n), observed: { semantic_role: null, font: l.style.font }, expected: { role, allowed_font_ids: allowed.map((f) => f.id) }, suggested_fix: "Say what this text is for (meta.semantic_role or meta.font_token_id) so its font can be checked.", confidence: "low" });
              continue;
            }
            if (norm(r) !== norm(role) || !scoped(rule, artboard, undefined, n)) continue;
            const problems: Array<{ where: string; observed: string; status: "fail" | "review"; why: string }> = [];
            let seen = "";
            for (const use of fontUses(l)) {
              const choice = fontFor(fonts, use.font, use.weight);
              if (!choice) {
                problems.push({ where: use.where, observed: use.font, status: "review", why: "the font is missing, so a substitute would be drawn" });
                continue;
              }
              const face: LoadedFont = choice.font;
              const family = face.family ?? face.alias ?? use.font;
              const style = choice.fauxBold ? `${face.style ?? "Regular"} (faux bold)` : (face.style ?? "Regular");
              seen = `${family} ${style}`;
              const match = allowed.find((f) => norm(f.family) === norm(family) && sameStyle(style, f.style));
              if (match) continue;
              const fallback = allowed.find((f) => f.fallbacks.some((fb) => norm(fb) === norm(family)));
              if (fallback && fallbackOk) continue;
              if (fallback) problems.push({ where: use.where, observed: `${family} ${style}`, status: "review", why: `"${family}" is a fallback for ${fallback.family}, which needs approval` });
              else if (choice.fauxBold) problems.push({ where: use.where, observed: `${family} ${style}`, status: "review", why: "drawn as a thickened (faux bold) face" });
              else problems.push({ where: use.where, observed: `${family} ${style}`, status: "fail", why: "not an approved font for this role" });
            }
            const expected = { role, allowed_font_ids: allowed.map((f) => f.id), fonts: allowed.map((f) => `${f.family} ${f.style}`) };
            if (!problems.length) {
              add(rule, { status: "pass", object_id: l.id, location: where(n), observed: { semantic_role: r, font: seen }, expected, confidence: "high" });
              continue;
            }
            const worst = problems.some((p) => p.status === "fail") ? "fail" : "review";
            const target = allowed[0]!;
            add(rule, {
              status: worst,
              object_id: l.id,
              location: where(n),
              observed: { semantic_role: r, fonts: problems.map((p) => ({ at: p.where, font: p.observed, note: p.why })) },
              expected,
              suggested_fix: `Set the text in ${target.family} ${target.style}${problems.some((p) => p.why.includes("missing")) ? " (add the font with font_list / asset_import if it's missing)" : ""}.`,
              confidence: worst === "fail" ? "high" : "low",
            });
            if (worst === "fail") {
              const weight = styleWeight(target.style);
              const ops: Op[] = [
                { op: "set", target: `#${l.id}`, path: "style.font", value: target.family },
                { op: "set", target: `#${l.id}`, path: "style.weight", value: weight },
                { op: "set", target: `#${l.id}`, path: "meta.font_token_id", value: target.id },
              ];
              for (const p of problems) if (p.where.startsWith("runs.")) ops.push({ op: "set", target: `#${l.id}`, path: `${p.where}.font`, value: target.family }, { op: "set", target: `#${l.id}`, path: `${p.where}.weight`, value: weight });
              fixes.push({ rule_id: rule.id, object_id: l.id, note: `Set "${l.id}" in ${target.family} ${target.style}.`, ops });
            }
          }
        }
        break;
      }
      case "color_role": {
        const role = params.role as string;
        const allowed = (params.allowed_color_ids as string[]).map((id) => colorsById.get(id)!);
        const max = (params.max_rgb_distance as number | undefined) ?? 0;
        for (const artboard of artboards) {
          for (const n of perBoard.get(artboard.id)!.nodes) {
            const l = n.layer;
            if (!n.visible || (l.type !== "shape" && l.type !== "text")) continue;
            const r = colorRole(l, pkg);
            if (r === undefined || norm(r) !== norm(role) || !scoped(rule, artboard, undefined, n)) continue;
            const path = l.type === "shape" ? "fill" : "style.fill";
            const paint = l.type === "shape" ? l.fill : (l.style.fill ?? "#000000");
            const expected = { role, allowed_color_ids: allowed.map((c) => c.id), hex: allowed.map((c) => c.hex.toUpperCase()), max_rgb_distance: max };
            if (typeof paint !== "string" || parseHex(paint)!.a < 1) {
              add(rule, { status: "review", object_id: l.id, location: where(n), observed: { fill: typeof paint === "string" ? paint : (paint?.kind ?? null) }, expected, suggested_fix: "Gradients, transparent and missing fills aren't checked by colour rules; check by eye or use a flat approved colour.", confidence: "low" });
              continue;
            }
            const best = allowed.map((c) => ({ c, d: rgbDistance(paint, c.hex) })).sort((a, b) => a.d - b.d)[0]!;
            const ok = best.d <= max + 1e-9;
            add(rule, { status: ok ? "pass" : "fail", object_id: l.id, location: where(n), observed: { hex: paint.toUpperCase(), nearest: best.c.id, rgb_distance: round(best.d) }, expected, ...(ok ? {} : { suggested_fix: `Use ${best.c.id} (${best.c.hex.toUpperCase()}).` }), confidence: "high" });
            if (!ok) fixes.push({ rule_id: rule.id, object_id: l.id, note: `Set "${l.id}" to ${best.c.id}.`, ops: [{ op: "set", target: `#${l.id}`, path, value: best.c.hex.toUpperCase() }, { op: "set", target: `#${l.id}`, path: "meta.color_token_id", value: best.c.id }] });
          }
        }
        break;
      }
      case "text_contrast": {
        const min = params.minimum_ratio as number;
        for (const artboard of artboards) {
          const board = perBoard.get(artboard.id)!;
          for (const n of board.nodes) {
            const l = n.layer;
            if (l.type !== "text" || !n.visible || !l.content.trim()) continue;
            const { box } = textBox(n, board.fits);
            const under = underneath(board.nodes, n, box, new Set(n.ancestors.map((a) => a.id)));
            if (!scoped(rule, artboard, backgroundOf(under), n)) continue;
            const fills = [l.style.fill ?? "#000000", ...(l.runs ?? []).map((r) => r.fill).filter((f): f is string => !!f)];
            const flatText = fills.every((f) => typeof f === "string" && parseHex(f)!.a === 1);
            const plain = (l.opacity ?? 1) === 1 && (l.fillOpacity ?? 1) === 1 && (l.blend ?? "normal") === "normal" && !l.effects?.length && !l.mask && !n.composited;
            if (under.kind !== "flat" || !flatText || !plain) {
              const why = under.kind === "unknown" ? under.why : under.kind === "photo" ? `it sits on a photo ("${under.by}")` : !flatText ? "the text has a gradient or see-through colour" : "the text is faded, blended, masked or has effects";
              add(rule, { status: "review", object_id: l.id, location: where(n, box), observed: { note: why }, expected: { minimum_ratio: min }, suggested_fix: "Check contrast by eye or with canvas_inspect samples; put the text on a flat approved colour to make it measurable.", confidence: "low" });
              continue;
            }
            const worst = fills.map((f) => ({ f: (f as string).slice(0, 7).toUpperCase(), r: contrastRatio(f as string, under.color) })).sort((a, b) => a.r - b.r)[0]!;
            const ok = worst.r + 1e-9 >= min;
            add(rule, { status: ok ? "pass" : "fail", object_id: l.id, location: where(n, box), observed: { ratio: round(worst.r), foreground: worst.f, background: under.color, background_from: under.by }, expected: { minimum_ratio: min }, ...(ok ? {} : { suggested_fix: `Raise contrast to at least ${min}:1: use a darker or lighter approved text colour, or a different background.` }), confidence: "high" });
          }
        }
        break;
      }
      case "motion_safe_area":
      case "motion_duration": {
        for (const artboard of artboards) {
          const out = outputOf(artboard);
          if (out === "motion") add(rule, { status: "review", location: { artboard_id: artboard.id }, observed: { output_type: out }, expected: params, suggested_fix: "Gesso makes still images; check this in the motion tool that animates them.", confidence: "low" });
          else if (out === undefined && rule.scope.output_types?.includes("motion")) scoped(rule, artboard, undefined);
          else add(rule, { status: "not_applicable", location: { artboard_id: artboard.id }, observed: { output_type: out ?? "static" }, expected: null, confidence: "high" });
        }
        break;
      }
      case "human_review": {
        for (const artboard of artboards) {
          if (!scoped(rule, artboard, undefined)) continue;
          add(rule, { status: "review", location: { artboard_id: artboard.id }, observed: { instruction: params.instruction as string }, expected: { human_decision: "recorded" }, suggested_fix: "A person reviews this; record their decision as a scoped exception in Blazon.", confidence: "low" });
        }
        break;
      }
      default: {
        add(rule, { status: "review", observed: { unsupported_check: rule.check }, expected: null, message: `${rule.message} (check "${rule.check}" isn't supported by this Gesso)`, suggested_fix: "Update Gesso, or approve a brand revision without this check.", confidence: "low" });
        blockers.push(`Rule "${rule.id}" uses check "${rule.check}", which this Gesso doesn't support.`);
      }
    }
    if (diagnostics.length === before) add(rule, { status: "not_applicable", observed: { applicable_objects: 0 }, expected: null, confidence: "high" });
  }

  // Exceptions: explicit, scoped, current, unexpired. The diagnostic stays, marked exception.
  for (const d of diagnostics) {
    if (d.status !== "fail" && d.status !== "review") continue;
    const match = pkg.exceptions.find((x) => x.rule_id === d.rule_id && x.artifact_id === original.id && (x.object_id === undefined || x.object_id === d.object_id));
    if (!match) continue;
    if (match.expires_at && Date.parse(match.expires_at) <= now.getTime()) {
      notes.push(`Exception "${match.id}" for rule "${d.rule_id}"${d.object_id ? ` on "${d.object_id}"` : ""} expired at ${match.expires_at}, so it doesn't apply.`);
      continue;
    }
    d.status = "exception";
    d.exception_id = match.id;
  }

  diagnostics.sort(compareDiagnostics);
  for (const d of diagnostics) counts[d.status]++;
  const errorFails = diagnostics.filter((d) => d.status === "fail" && d.severity === "error");
  const unresolved = diagnostics.some((d) => d.status === "review" || d.status === "fail");
  const outcome: Outcome = blockers.length || errorFails.length ? "blocked" : unresolved ? "review" : "pass";
  if (phase !== "post_export") limitations.add("The audit reads the document; exported pixels are checked separately after export.");
  return {
    ...base,
    brand_id: ctx.brand_id,
    revision: ctx.revision,
    brand_sha256: ctx.brand_sha256,
    outcome,
    diagnostics,
    gesso: {
      document_revision: original.revision,
      blockers,
      limitations: [...limitations].sort(),
      notes,
      fixes: fixes.sort((a, b) => compareKeys([a.rule_id, a.object_id], [b.rule_id, b.object_id])),
      counts,
      output_type: options.outputType ?? null,
      package_status: pkg.status,
      import_status: ctx.import_status,
      integrity,
    },
  };
}

const compareKeys = (a: Array<string | number>, b: Array<string | number>) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
};

/** Stable order: rule id, then object id, then location (artboard, y, x). */
export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const key = (d: Diagnostic) => [d.rule_id, d.object_id ?? "", d.location?.artboard_id ?? "", d.location?.y ?? -1, d.location?.x ?? -1, d.status];
  return compareKeys(key(a), key(b));
}

/** A short human summary of a report: the outcome, then each unresolved issue with its object and fix. */
export function summarize(report: BrandReport): string {
  if (report.outcome === "not_governed") return "Not governed: this document has no brand package.";
  const lines = [`Brand ${report.brand_id} r${report.revision}: ${report.outcome.toUpperCase()} (${Object.entries(report.gesso.counts).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(", ")})`];
  for (const b of report.gesso.blockers) lines.push(`BLOCKED: ${b}`);
  for (const d of report.diagnostics) {
    if (d.status !== "fail" && d.status !== "review") continue;
    lines.push(`- [${d.status} · ${d.severity}] ${d.rule_id}${d.object_id ? ` on "${d.object_id}"` : ""}${d.location?.artboard_id ? ` (${d.location.artboard_id})` : ""}: ${d.message}${d.suggested_fix ? ` Fix: ${d.suggested_fix}` : ""}`);
  }
  return lines.join("\n");
}
