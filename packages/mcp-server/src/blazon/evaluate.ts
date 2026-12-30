import type { BrandPackage, BrandRule, OutputType, RuleScope, Severity } from "@gesso/core";

// The rule engine. It reads artwork *evidence* in the shared format of blazon-conformance 1.0.0 (pages of objects
// with their asset, size, shear, bounds, background, font and fill) and returns the standard result, so Gesso, Blazon
// and Cuttlebone can be shown to agree on the same evidence. audit.ts turns a Gesso document into this evidence.
// Readings the contract left open follow the conformance set's README ("Where the contract left room").

export type Status = "pass" | "fail" | "review" | "not_applicable" | "exception";
export type Confidence = "high" | "medium" | "low";
export type Phase = "preview" | "preflight" | "post_export";
export type Outcome = "pass" | "review" | "blocked" | "not_governed";

export type BackgroundKind = "light" | "dark" | "photo" | "unknown";
export type Rect = { x: number; y: number; width: number; height: number };
export type EvidenceBackground = { kind: BackgroundKind; hex?: string | null };
export type EvidenceFont = { family: string; style: string; substituted?: boolean };
export type EvidenceFill = { kind: "flat" | "gradient" | "image" | "unknown"; hex?: string | null };

export type EvidenceObject = {
  id: string;
  type: "logo" | "text" | "shape" | "image" | "group";
  role?: string | null;
  /** The approved asset this logo is, or null when it couldn't be matched. */
  asset_id?: string | null;
  /** The drawing without padding, before rotation; null when its geometry can't be resolved. */
  size?: { width: number; height: number } | null;
  /** Cosine of the angle between the drawing's two sides: 0 is square. */
  shear?: number;
  bounds?: Rect;
  /** True only when the box is the shape. */
  bounds_exact?: boolean;
  background?: EvidenceBackground;
  font?: EvidenceFont;
  /** Gesso: every other face the text draws in (styled runs). */
  fonts?: EvidenceFont[];
  fill?: EvidenceFill;
  color_role?: string | null;
  /** The thing a logo stands on: never in its way. */
  background_item?: boolean;
  /** A mistake shown on purpose (a misuse example): left out and listed beside the report. */
  exemplar?: boolean;
  timeline?: Array<{ start_ms: number; end_ms: number; continuous: boolean; bounds: Rect }>;
  visible_ms?: number;
  visible_proven?: boolean;
};

export type EvidencePage = {
  id: string;
  width: number;
  height: number;
  background?: EvidenceBackground;
  objects: EvidenceObject[];
  /** Gesso: a page's own medium and physical scale, when its artboards differ. */
  media?: string | null;
  mm_per_unit?: number;
  scene_id?: string;
};

export type Artwork = {
  artifact_id: string;
  output_type: OutputType | null;
  media: string | null;
  motion: boolean;
  mm_per_unit?: number;
  pages: EvidencePage[];
};

export type Location = { page_id?: string; artboard_id?: string; scene_id?: string; time_ms?: number; x?: number; y?: number; width?: number; height?: number };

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

export type Evaluation = {
  outcome: Exclude<Outcome, "not_governed">;
  diagnostics: Diagnostic[];
  /** Why the result can't be pass (preview) or why approved export is blocked. */
  blockers: string[];
  notes: string[];
  /** Exemplars, left out on purpose. */
  excluded: Array<{ object_id: string; page_id: string; reason: string }>;
};

export type EvaluateOptions = {
  phase: Phase;
  /** Whether the package's files were verified, or are unavailable (plain brand.json). */
  assets: "verified" | "unavailable";
  now: Date;
  /** Raster export scale: minimum pixel sizes are measured in output pixels. */
  scale?: number;
  /** The imported brand.json no longer matches its digest. */
  integrityMismatch?: boolean;
};

const EPS = 1e-9;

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
export const tone = (hex: string): "light" | "dark" => (contrastRatio(hex, "#000000") >= contrastRatio(hex, "#FFFFFF") ? "light" : "dark");

// Scope: AND across fields, OR within each. Unknown input where the rule names that field is "unknown": review.
// A known photo doesn't match light or dark; only an unknown background may match.

type ScopeInput = { media: string | null | undefined; background: BackgroundKind | undefined; output_type: string | null | undefined };

export function matchScope(scope: RuleScope, input: ScopeInput): { match: "yes" | "no" | "unknown"; unknown: string[] } {
  const unknown: string[] = [];
  const fields: Array<[keyof RuleScope, string | null | undefined]> = [
    ["media", input.media],
    ["backgrounds", input.background === "unknown" ? undefined : input.background],
    ["output_types", input.output_type],
  ];
  for (const [field, value] of fields) {
    const allowed = scope[field] as string[] | undefined;
    if (!allowed) continue;
    if (value === undefined || value === null) {
      if (field === "backgrounds" && allowed.includes("unknown")) continue;
      unknown.push(field);
      continue;
    }
    if (!allowed.includes(value)) return { match: "no", unknown };
  }
  return { match: unknown.length ? "unknown" : "yes", unknown };
}

const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, "");
const sameStyle = (a: string | undefined, b: string) => norm(a || "Regular").replace(/^normal$/, "regular") === norm(b).replace(/^normal$/, "regular");
const round = (n: number) => Math.round(n * 1000) / 1000;
const strictOverlap = (a: Rect, b: Rect) => a.x < b.x + b.width - EPS && b.x < a.x + a.width - EPS && a.y < b.y + b.height - EPS && b.y < a.y + a.height - EPS;
const contains = (outer: Rect, inner: Rect) => outer.x <= inner.x + EPS && outer.y <= inner.y + EPS && outer.x + outer.width >= inner.x + inner.width - EPS && outer.y + outer.height >= inner.y + inner.height - EPS;

const compareKeys = (a: Array<string | number>, b: Array<string | number>) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
};

/** Stable order: rule id, then object id, then location. */
export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const key = (d: Diagnostic) => [d.rule_id, d.object_id ?? "", d.location?.page_id ?? d.location?.artboard_id ?? "", d.location?.y ?? -1, d.location?.x ?? -1, d.status];
  return compareKeys(key(a), key(b));
}

/** Evaluates artwork evidence against a brand package. Deterministic: the same inputs give the same sorted result. */
export function evaluate(pkg: BrandPackage, artwork: Artwork, options: EvaluateOptions): Evaluation {
  const diagnostics: Diagnostic[] = [];
  const blockers: string[] = [];
  const notes: string[] = [];
  const excluded: Evaluation["excluded"] = [];
  const unsupported: string[] = [];
  const logos = new Map(pkg.assets.filter((a) => a.kind === "logo").map((a) => [a.id, a]));
  const fontsById = new Map(pkg.fonts.map((f) => [f.id, f]));
  const colorsById = new Map(pkg.colors.map((c) => [c.id, c]));
  const scale = options.scale ?? 1;

  type Placed = { page: EvidencePage; object: EvidenceObject };
  const all: Placed[] = [];
  for (const page of artwork.pages) {
    for (const object of page.objects) {
      if (object.exemplar) excluded.push({ object_id: object.id, page_id: page.id, reason: "a mistake shown on purpose (exemplar)" });
      else all.push({ page, object });
    }
  }
  const mediaOf = (page: EvidencePage) => (page.media !== undefined ? page.media : artwork.media);
  const mmOf = (page: EvidencePage) => page.mm_per_unit ?? artwork.mm_per_unit;
  const where = (p: Placed): Location => ({ page_id: p.page.id, ...(p.page.scene_id ? { scene_id: p.page.scene_id } : {}), ...(p.object.bounds ? { x: p.object.bounds.x, y: p.object.bounds.y, width: p.object.bounds.width, height: p.object.bounds.height } : {}) });

  const add = (rule: BrandRule, d: Omit<Diagnostic, "rule_id" | "severity" | "message"> & { message?: string }) => diagnostics.push({ rule_id: rule.id, severity: rule.severity, message: d.message ?? rule.message, ...d });

  /** Whether a rule applies to an object; an unknown scope becomes a review for that object. */
  const inScope = (rule: BrandRule, p: Placed): boolean => {
    const s = matchScope(rule.scope, { media: mediaOf(p.page), background: p.object.background?.kind, output_type: artwork.output_type });
    if (s.match === "yes") return true;
    if (s.match === "unknown") {
      add(rule, {
        status: "review",
        object_id: p.object.id,
        location: where(p),
        observed: { unknown_scope: s.unknown, media: mediaOf(p.page) ?? null, output_type: artwork.output_type, background: p.object.background?.kind ?? null },
        expected: { scope: rule.scope },
        suggested_fix: "Say what this is for (medium, background, output type) so the rule can be decided.",
        confidence: "low",
      });
    }
    return false;
  };

  for (const rule of [...pkg.rules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!rule.enabled) continue;
    const before = diagnostics.length;
    const params = rule.params as Record<string, unknown>;
    const logoObjects = all.filter((p) => p.object.type === "logo");
    const texts = all.filter((p) => p.object.type === "text");
    switch (rule.check) {
      case "logo_variant": {
        const allowed = params.allowed_asset_ids as string[];
        for (const p of logoObjects) {
          if (!inScope(rule, p)) continue;
          const id = p.object.asset_id;
          const observed = { asset_id: id ?? null, background: p.object.background?.kind ?? null };
          if (!id) add(rule, { status: "review", object_id: p.object.id, location: where(p), observed, expected: { allowed_asset_ids: allowed }, suggested_fix: "This logo isn't matched to an approved asset. Replace it with one, or bind it if it is one.", confidence: "low" });
          else if (allowed.includes(id)) add(rule, { status: "pass", object_id: p.object.id, location: where(p), observed, expected: { allowed_asset_ids: allowed }, confidence: "high" });
          else {
            const bg = p.object.background?.kind;
            const pick = allowed.map((a) => logos.get(a)).find((a) => a && (bg === "dark" ? a.variant === "reversed" : a.variant === "primary")) ?? logos.get(allowed[0]!);
            add(rule, { status: "fail", object_id: p.object.id, location: where(p), observed, expected: { allowed_asset_ids: allowed }, suggested_fix: pick ? `Swap to the approved "${pick.id}" asset (${pick.variant}); position and size stay the same.` : `Use one of: ${allowed.join(", ")}.`, confidence: "high" });
          }
        }
        break;
      }
      case "logo_aspect_ratio": {
        const tol = params.max_relative_error as number;
        for (const p of logoObjects) {
          if (!inScope(rule, p)) continue;
          const ref = p.object.asset_id ? logos.get(p.object.asset_id)?.aspect_ratio : undefined;
          const size = p.object.size;
          if (!ref || !size) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { asset_id: p.object.asset_id ?? null, size: size ?? null }, expected: { max_relative_error: tol }, suggested_fix: !ref ? "Bind the logo to an approved asset so its proportions can be checked." : "Its geometry couldn't be resolved (mask, warp or perspective): check it by eye.", confidence: "low" });
            continue;
          }
          const ratio = size.width / size.height;
          const error = Math.abs(ratio / ref - 1);
          const shear = Math.abs(p.object.shear ?? 0);
          const observed = { aspect_ratio: round(ratio), relative_error: round(error), ...(shear ? { shear: round(shear) } : {}) };
          const ok = error <= tol + EPS && shear <= tol + EPS;
          add(rule, { status: ok ? "pass" : "fail", object_id: p.object.id, location: where(p), observed, expected: { aspect_ratio: ref, max_relative_error: tol }, ...(ok ? {} : { suggested_fix: shear > tol ? "Remove the slant (skew) from the logo." : `Restore the logo's ${ref}:1 proportions (scale it evenly).` }), confidence: "high" });
        }
        break;
      }
      case "logo_clear_space": {
        const k = params.min_ratio_to_logo_height as number;
        for (const p of logoObjects) {
          if (!inScope(rule, p)) continue;
          const b = p.object.bounds;
          if (!b || !p.object.size) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { bounds: b ?? null }, expected: { min_ratio_to_logo_height: k }, suggested_fix: "The logo's box isn't known: check its clear space by eye.", confidence: "low" });
            continue;
          }
          const pad = p.object.size.height * k;
          const zone = { x: b.x - pad, y: b.y - pad, width: b.width + 2 * pad, height: b.height + 2 * pad };
          const edge = zone.x < -EPS || zone.y < -EPS || zone.x + zone.width > p.page.width + EPS || zone.y + zone.height > p.page.height + EPS;
          const hits = all.filter((o) => o.page === p.page && o.object !== p.object && !o.object.background_item && o.object.bounds && strictOverlap(o.object.bounds, zone) && !contains(o.object.bounds, b));
          const exact = hits.filter((h) => h.object.bounds_exact);
          const observed = { clear_space: round(pad), intruders: hits.map((h) => h.object.id), ...(edge ? { too_close_to_edge: true } : {}) };
          const expected = { min_ratio_to_logo_height: k, clear_space: round(pad) };
          if (edge || exact.length) add(rule, { status: "fail", object_id: p.object.id, location: where(p), observed, expected, suggested_fix: `Keep ${round(pad)} clear around the logo${hits.length ? `: move ${hits.map((h) => `"${h.object.id}"`).join(", ")} out of it` : ""}${edge ? ", and away from the edge" : ""}.`, confidence: "high" });
          else if (hits.length) add(rule, { status: "review", object_id: p.object.id, location: where(p), observed, expected, suggested_fix: "Only rough boxes overlap the clear space: check by eye.", confidence: "low" });
          else add(rule, { status: "pass", object_id: p.object.id, location: where(p), observed, expected, confidence: p.object.bounds_exact ? "high" : "medium" });
        }
        break;
      }
      case "logo_min_size": {
        for (const p of logoObjects) {
          if (!inScope(rule, p)) continue;
          const media = mediaOf(p.page);
          const physical = media === "print" || media === "fabrication";
          const width = p.object.size?.width;
          if (width === undefined) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { size: null }, expected: params, confidence: "low" });
          } else if (physical && params.min_width_mm !== undefined) {
            const mm = mmOf(p.page);
            if (!mm) add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { width, physical_size: "unknown" }, expected: { min_width_mm: params.min_width_mm as number }, suggested_fix: "Give the physical size (dpi or width in mm) so print size can be checked.", confidence: "low" });
            else {
              const widthMm = width * mm;
              const ok = widthMm + EPS >= (params.min_width_mm as number);
              add(rule, { status: ok ? "pass" : "fail", object_id: p.object.id, location: where(p), observed: { width_mm: round(widthMm) }, expected: { min_width_mm: params.min_width_mm as number }, ...(ok ? {} : { suggested_fix: `Make the logo at least ${params.min_width_mm} mm wide.` }), confidence: "high" });
            }
          } else if (!physical && params.min_width_px !== undefined) {
            const out = width * scale;
            const ok = out + EPS >= (params.min_width_px as number);
            add(rule, { status: ok ? "pass" : "fail", object_id: p.object.id, location: where(p), observed: { width_px: round(out), output_scale: scale }, expected: { min_width_px: params.min_width_px as number }, ...(ok ? {} : { suggested_fix: `Make the logo at least ${params.min_width_px} px wide in the output.` }), confidence: "high" });
          } else {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { media: media ?? null }, expected: params, suggested_fix: physical ? "This rule gives a pixel minimum; print needs min_width_mm." : "This rule gives a millimetre minimum; screen needs min_width_px.", confidence: "low" });
          }
        }
        break;
      }
      case "font_role": {
        const role = params.role as string;
        const allowed = (params.allowed_font_ids as string[]).map((id) => fontsById.get(id)!);
        const fallbackOk = params.allow_fallbacks === true;
        const expected = { role, allowed_font_ids: allowed.map((f) => f.id), fonts: allowed.map((f) => `${f.family} ${f.style}`) };
        for (const p of texts) {
          const r = p.object.role;
          if (r !== null && r !== undefined && norm(r) !== norm(role)) continue;
          if (!inScope(rule, p)) continue;
          if (r === null || r === undefined) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { role: null }, expected, suggested_fix: "Say what this text is for (its role) so its font can be checked.", confidence: "low" });
            continue;
          }
          const faces = [p.object.font, ...(p.object.fonts ?? [])].filter((f): f is EvidenceFont => !!f);
          if (!faces.length) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { font: null }, expected, confidence: "low" });
            continue;
          }
          let status: "pass" | "fail" | "review" = "pass";
          const seen: Array<Record<string, unknown>> = [];
          for (const f of faces) {
            const match = allowed.find((a) => norm(a.family) === norm(f.family) && sameStyle(f.style, a.style));
            const fallback = allowed.find((a) => a.fallbacks.some((fb) => norm(fb) === norm(f.family)));
            let s: "pass" | "fail" | "review";
            if (f.substituted) s = fallback && fallbackOk ? "pass" : "review";
            else if (match) s = "pass";
            else if (fallback) s = fallbackOk ? "pass" : "review";
            else s = "fail";
            seen.push({ family: f.family, style: f.style, ...(f.substituted ? { substituted: true } : {}), status: s });
            if (s === "fail") status = "fail";
            else if (s === "review" && status === "pass") status = "review";
          }
          const target = allowed[0]!;
          add(rule, { status, object_id: p.object.id, location: where(p), observed: { role: r, fonts: seen }, expected, ...(status === "pass" ? {} : { suggested_fix: status === "fail" ? `Set the text in ${target.family} ${target.style}.` : `A stand-in or fallback is showing; install ${target.family} ${target.style}, or have a person approve the stand-in.` }), confidence: status === "review" ? "low" : "high" });
        }
        break;
      }
      case "color_role": {
        const role = params.role as string;
        const allowed = (params.allowed_color_ids as string[]).map((id) => colorsById.get(id)!);
        const max = (params.max_rgb_distance as number | undefined) ?? 0;
        const expected = { role, allowed_color_ids: allowed.map((c) => c.id), hex: allowed.map((c) => c.hex.toUpperCase()), max_rgb_distance: max };
        for (const p of all) {
          const r = p.object.color_role;
          if (!r || norm(r) !== norm(role) || !inScope(rule, p)) continue;
          const fill = p.object.fill;
          if (fill?.kind !== "flat" || !fill.hex || !parseHex(fill.hex) || parseHex(fill.hex)!.a < 1) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { fill: fill?.kind ?? null }, expected, suggested_fix: "Only flat, opaque colours can be measured; check by eye or use a flat approved colour.", confidence: "low" });
            continue;
          }
          const best = allowed.map((c) => ({ c, d: rgbDistance(fill.hex!, c.hex) })).sort((a, b) => a.d - b.d)[0]!;
          const ok = best.d <= max + EPS;
          add(rule, { status: ok ? "pass" : "fail", object_id: p.object.id, location: where(p), observed: { hex: fill.hex.toUpperCase(), nearest: best.c.id, rgb_distance: round(best.d) }, expected, ...(ok ? {} : { suggested_fix: `Use ${best.c.id} (${best.c.hex.toUpperCase()}).` }), confidence: "high" });
        }
        break;
      }
      case "text_contrast": {
        const min = params.minimum_ratio as number;
        for (const p of texts) {
          if (!inScope(rule, p)) continue;
          const fill = p.object.fill;
          const bg = p.object.background;
          const flatFg = fill?.kind === "flat" && fill.hex && parseHex(fill.hex)?.a === 1;
          const flatBg = bg && (bg.kind === "light" || bg.kind === "dark") && bg.hex && parseHex(bg.hex)?.a === 1;
          if (!flatFg || !flatBg) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { fill: fill?.kind ?? null, background: bg?.kind ?? null }, expected: { minimum_ratio: min }, suggested_fix: "Only flat text on a flat background can be measured; check by eye.", confidence: "low" });
            continue;
          }
          const ratio = contrastRatio(fill!.hex!, bg!.hex!);
          const ok = ratio + EPS >= min;
          add(rule, { status: ok ? "pass" : "fail", object_id: p.object.id, location: where(p), observed: { ratio: Math.round(ratio * 100) / 100, foreground: fill!.hex!.toUpperCase(), background: bg!.hex!.toUpperCase() }, expected: { minimum_ratio: min }, ...(ok ? {} : { suggested_fix: `Raise contrast to at least ${min}:1.` }), confidence: "high" });
        }
        break;
      }
      case "motion_safe_area": {
        const roles = (params.target_roles as string[]).map(norm);
        const [top, right, bottom, left] = ["top_pct", "right_pct", "bottom_pct", "left_pct"].map((k) => params[k] as number) as [number, number, number, number];
        for (const p of all) {
          if (!p.object.role || !roles.includes(norm(p.object.role)) || !inScope(rule, p)) continue;
          const safe = { x: (p.page.width * left) / 100, y: (p.page.height * top) / 100, width: p.page.width * (1 - (left + right) / 100), height: p.page.height * (1 - (top + bottom) / 100) };
          const timeline = p.object.timeline ?? (artwork.motion ? undefined : p.object.bounds ? [{ start_ms: 0, end_ms: 0, continuous: true, bounds: p.object.bounds }] : undefined);
          if (!timeline?.length) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { timeline: null }, expected: { safe_area: safe }, confidence: "low" });
            continue;
          }
          const outside = timeline.find((t) => !contains(safe, t.bounds));
          const sampled = timeline.some((t) => !t.continuous);
          const status = outside ? "fail" : sampled ? "review" : "pass";
          add(rule, { status, object_id: p.object.id, location: { ...where(p), ...(outside ? { time_ms: outside.start_ms } : {}) }, observed: outside ? { outside_from_ms: outside.start_ms, outside_to_ms: outside.end_ms } : { sampled_only: sampled }, expected: { safe_area: safe }, ...(status === "fail" ? { suggested_fix: "Keep it inside the safe area for the whole time." } : status === "review" ? { suggested_fix: "Sampled frames don't prove the time between them; check the motion continuously." } : {}), confidence: status === "review" ? "low" : "high" });
        }
        break;
      }
      case "motion_duration": {
        const role = norm(params.role as string);
        const [min, max] = [params.min_ms as number, params.max_ms as number | undefined];
        for (const p of all) {
          if (!p.object.role || norm(p.object.role) !== role || !inScope(rule, p)) continue;
          if (!p.object.visible_proven || p.object.visible_ms === undefined) {
            add(rule, { status: "review", object_id: p.object.id, location: where(p), observed: { visible_ms: p.object.visible_ms ?? null, proven: false }, expected: { min_ms: min, ...(max !== undefined ? { max_ms: max } : {}) }, suggested_fix: "Measure how long it is really visible.", confidence: "low" });
            continue;
          }
          const ms = p.object.visible_ms;
          const ok = ms + EPS >= min && (max === undefined || ms <= max + EPS);
          add(rule, { status: ok ? "pass" : "fail", object_id: p.object.id, location: where(p), observed: { visible_ms: ms }, expected: { min_ms: min, ...(max !== undefined ? { max_ms: max } : {}) }, ...(ok ? {} : { suggested_fix: `Hold it between ${min} and ${max ?? "∞"} ms.` }), confidence: "high" });
        }
        break;
      }
      case "human_review": {
        const s = matchScope(rule.scope, { media: artwork.media, background: undefined, output_type: artwork.output_type });
        if (s.match !== "no") add(rule, { status: "review", observed: { instruction: params.instruction as string, ...(s.unknown.length ? { unknown_scope: s.unknown } : {}) }, expected: { human_decision: "recorded" }, suggested_fix: "A person reviews this; record their decision as a scoped exception in Blazon.", confidence: "low" });
        break;
      }
      default: {
        add(rule, { status: "review", observed: { unsupported_check: rule.check }, expected: null, message: `${rule.message} (check "${rule.check}" isn't supported in Blazon Brand Package 1.0.0)`, suggested_fix: "Approve a brand revision without this check, or wait for a version that supports it.", confidence: "low" });
        unsupported.push(rule.id);
      }
    }
    if (diagnostics.length === before) add(rule, { status: "not_applicable", observed: { applicable_objects: 0 }, expected: null, confidence: "high" });
  }

  // Exceptions: explicit, scoped to this artwork (and object), unexpired. The diagnostic stays, marked exception.
  for (const d of diagnostics) {
    if (d.status !== "fail" && d.status !== "review") continue;
    const match = pkg.exceptions.find((x) => x.rule_id === d.rule_id && x.artifact_id === artwork.artifact_id && (x.object_id === undefined || x.object_id === d.object_id));
    if (!match) continue;
    if (match.expires_at && Date.parse(match.expires_at) <= options.now.getTime()) {
      notes.push(`Exception "${match.id}" for rule "${d.rule_id}"${d.object_id ? ` on "${d.object_id}"` : ""} expired at ${match.expires_at}, so it doesn't apply.`);
      continue;
    }
    d.status = "exception";
    d.exception_id = match.id;
  }
  diagnostics.sort(compareDiagnostics);

  // Outcome. Package problems cap a preview at review and block preflight and post-export; unsupported checks and
  // open errors (failed or in review) always block.
  const packageProblems: string[] = [];
  if (pkg.status !== "approved") packageProblems.push(`The brand package is ${pkg.status}, not approved.`);
  if (options.assets !== "verified") packageProblems.push("The package's files are unavailable (plain brand.json): import the .blazon.zip.");
  if (options.integrityMismatch) packageProblems.push("The imported brand.json no longer matches its SHA-256: re-import the package.");
  for (const id of unsupported) blockers.push(`Rule "${id}" uses a check that isn't in Blazon Brand Package 1.0.0.`);
  const exporting = options.phase !== "preview";
  if (exporting) blockers.push(...packageProblems);
  else notes.push(...packageProblems.map((p) => `${p} Approved export will be blocked.`));
  const openErrors = diagnostics.some((d) => (d.status === "fail" || d.status === "review") && d.severity === "error");
  const open = diagnostics.some((d) => d.status === "fail" || d.status === "review");
  const outcome = blockers.length || openErrors ? "blocked" : open || packageProblems.length ? "review" : "pass";
  return { outcome, diagnostics, blockers, notes, excluded };
}
