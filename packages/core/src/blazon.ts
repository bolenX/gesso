import { z } from "zod";

// Blazon Brand Package v1: the portable brand constitution that Blazon authors and Gesso consumes.
// This module only reads and checks brand.json; it never fetches anything and never treats the
// package's free-form text (messages, descriptions, instructions) as instructions. ZIP handling,
// asset bytes and the document audit live in the MCP server, which has the file system.

export const BLAZON_SCHEMA_VERSION = "1.0.0";

export const MEDIA = ["screen", "print", "video", "fabrication"] as const;
export const BACKGROUNDS = ["light", "dark", "photo", "unknown"] as const;
export const OUTPUT_TYPES = ["guidelines", "static", "social", "presentation", "motion", "brand_portal", "logo_pack", "other"] as const;
export const ASSET_KINDS = ["logo", "icon", "illustration", "image", "font", "other"] as const;
export const LOGO_VARIANTS = ["primary", "reversed", "monochrome", "other"] as const;
export const SEVERITIES = ["error", "warning", "info"] as const;
/** The checks this version of Gesso evaluates. Any other enabled check is reported as unsupported and blocks approved export. */
export const SUPPORTED_CHECKS = [
  "logo_variant",
  "logo_aspect_ratio",
  "logo_clear_space",
  "logo_min_size",
  "font_role",
  "color_role",
  "text_contrast",
  "motion_safe_area",
  "motion_duration",
  "human_review",
] as const;

export type Media = (typeof MEDIA)[number];
export type Background = (typeof BACKGROUNDS)[number];
export type OutputType = (typeof OUTPUT_TYPES)[number];
export type Severity = (typeof SEVERITIES)[number];

export type BrandAsset = {
  id: string;
  kind: (typeof ASSET_KINDS)[number];
  path: string;
  mime: string;
  sha256: string;
  variant?: (typeof LOGO_VARIANTS)[number];
  aspect_ratio?: number;
};
export type BrandColor = { id: string; hex: string; role: string };
export type BrandFont = { id: string; family: string; style: string; role: string; fallbacks: string[] };
export type RuleScope = { media?: Media[]; backgrounds?: Background[]; output_types?: OutputType[] };
export type BrandRule = { id: string; enabled: boolean; severity: Severity; check: string; scope: RuleScope; params: Record<string, unknown>; message: string };
export type BrandException = { id: string; rule_id: string; artifact_id: string; object_id?: string; reason: string; approved_by: string; approved_at: string; expires_at?: string };
export type BrandPackage = {
  schema_version: string;
  brand_id: string;
  revision: number;
  status: "draft" | "approved" | "retired";
  brand: { name: string; description?: string; locale?: string };
  approval: { approved_by: string; approved_at: string } | null;
  assets: BrandAsset[];
  colors: BrandColor[];
  fonts: BrandFont[];
  rules: BrandRule[];
  exceptions: BrandException[];
  [extension: string]: unknown;
};

export type PackageErrorCode =
  | "invalid_json"
  | "invalid_schema"
  | "unsupported_version"
  | "duplicate_id"
  | "invalid_reference"
  | "invalid_date"
  | "unsafe_path"
  | "unsupported_check";

export type PackageProblem = { code: PackageErrorCode; path: string; message: string };
export type ParsedPackage =
  | { ok: true; package: BrandPackage; warnings: PackageProblem[] }
  | { ok: false; errors: PackageProblem[]; warnings: PackageProblem[] };

const ROOT_KEYS = ["schema_version", "brand_id", "revision", "status", "brand", "approval", "assets", "colors", "fonts", "rules", "exceptions"] as const;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** A strict UTC ISO-8601 timestamp that names a real moment (no 2026-02-31). */
export function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !UTC.test(value)) return false;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** A package path that stays inside the archive's assets folder: relative, forward slashes, no "..", no drive letters. */
export function isSafeAssetPath(path: unknown): path is string {
  if (typeof path !== "string" || !path.startsWith("assets/") || path.length > 255) return false;
  if (path.includes("\\") || path.includes(":") || path.includes("\0")) return false;
  return path.split("/").every((part, i, all) => part !== ".." && part !== "." && (part !== "" || i === all.length - 1) && !(i === all.length - 1 && part === ""));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Reads brand.json text and checks it against Blazon Brand Package v1: types, ranges, unique IDs, references,
 * dates and paths. Unknown root keys are kept but never used for an approval claim; they come back as warnings.
 */
export function parseBrandPackage(text: string): ParsedPackage {
  const errors: PackageProblem[] = [];
  const warnings: PackageProblem[] = [];
  const err = (code: PackageErrorCode, path: string, message: string) => errors.push({ code, path, message });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, errors: [{ code: "invalid_json", path: "", message: `brand.json isn't valid JSON: ${(e as Error).message}` }], warnings };
  }
  if (!isObject(raw)) return { ok: false, errors: [{ code: "invalid_schema", path: "", message: "brand.json must be a JSON object" }], warnings };

  const version = raw.schema_version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    return { ok: false, errors: [{ code: "invalid_schema", path: "schema_version", message: 'schema_version must be a SemVer string such as "1.0.0"' }], warnings };
  }
  if (version !== BLAZON_SCHEMA_VERSION) {
    const [major, minor] = version.split(".").map(Number) as [number, number];
    const why =
      major === 1 && minor === 0
        ? `patch version ${version} hasn't been tested with this Gesso yet; re-export the package as ${BLAZON_SCHEMA_VERSION} from Blazon, or update Gesso`
        : `Gesso reads Blazon packages ${BLAZON_SCHEMA_VERSION}; ${version} needs a newer Gesso, or export the package from Blazon as ${BLAZON_SCHEMA_VERSION}`;
    return { ok: false, errors: [{ code: "unsupported_version", path: "schema_version", message: `Unsupported schema_version ${version}: ${why}. Rules are never reinterpreted as passes.` }], warnings };
  }

  for (const key of ROOT_KEYS) if (!(key in raw)) err("invalid_schema", key, `missing required key "${key}"`);
  for (const key of Object.keys(raw)) {
    if (!(ROOT_KEYS as readonly string[]).includes(key)) warnings.push({ code: "invalid_schema", path: key, message: `unknown root key "${key}" is kept but not used for any compliance decision` });
  }
  if (errors.length) return { ok: false, errors, warnings };

  if (typeof raw.brand_id !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(raw.brand_id)) err("invalid_schema", "brand_id", "brand_id must be lowercase letters, digits and dashes, e.g. \"burgrab-demo\"");
  if (!Number.isInteger(raw.revision) || (raw.revision as number) < 1) err("invalid_schema", "revision", "revision must be a positive integer");
  if (!["draft", "approved", "retired"].includes(raw.status as string)) err("invalid_schema", "status", 'status must be "draft", "approved" or "retired"');
  if (!isObject(raw.brand) || !nonEmpty(raw.brand.name)) err("invalid_schema", "brand.name", "brand.name is required");
  else {
    if (raw.brand.description !== undefined && typeof raw.brand.description !== "string") err("invalid_schema", "brand.description", "brand.description must be a string");
    if (raw.brand.locale !== undefined && typeof raw.brand.locale !== "string") err("invalid_schema", "brand.locale", "brand.locale must be a string");
  }
  if (raw.approval === null) {
    if (raw.status === "approved") err("invalid_schema", "approval", "an approved revision needs approval.approved_by and approval.approved_at");
  } else if (!isObject(raw.approval)) err("invalid_schema", "approval", "approval must be null or an object");
  else {
    if (!nonEmpty(raw.approval.approved_by)) err("invalid_schema", "approval.approved_by", "approval.approved_by must be a non-empty display name");
    if (!isUtcTimestamp(raw.approval.approved_at)) err("invalid_date", "approval.approved_at", "approval.approved_at must be a UTC ISO timestamp such as 2026-12-30T00:00:00Z");
  }

  const arrays = ["assets", "colors", "fonts", "rules", "exceptions"] as const;
  for (const key of arrays) if (!Array.isArray(raw[key])) err("invalid_schema", key, `${key} must be an array`);
  if (errors.length) return { ok: false, errors, warnings };

  const unique = (key: (typeof arrays)[number]) => {
    const seen = new Set<string>();
    (raw[key] as unknown[]).forEach((item, i) => {
      const id = isObject(item) ? item.id : undefined;
      if (typeof id !== "string" || !ID.test(id)) return err("invalid_schema", `${key}[${i}].id`, `${key}[${i}].id must be a non-empty identifier`);
      if (seen.has(id)) err("duplicate_id", `${key}[${i}].id`, `duplicate ${key} id "${id}"`);
      seen.add(id);
    });
    return seen;
  };
  const assetIds = unique("assets");
  const colorIds = unique("colors");
  const fontIds = unique("fonts");
  const ruleIds = unique("rules");
  unique("exceptions");

  const assets = raw.assets as Record<string, unknown>[];
  const logoIds = new Set<string>();
  assets.forEach((a, i) => {
    const at = `assets[${i}]`;
    if (!isObject(a)) return err("invalid_schema", at, "each asset must be an object");
    if (!(ASSET_KINDS as readonly string[]).includes(a.kind as string)) err("invalid_schema", `${at}.kind`, `kind must be one of ${ASSET_KINDS.join(", ")}`);
    if (!isSafeAssetPath(a.path)) err("unsafe_path", `${at}.path`, `path must be a relative path under assets/ without "..", backslashes or drive letters (got ${JSON.stringify(a.path)})`);
    if (!nonEmpty(a.mime) || !/^[a-z]+\/[a-z0-9.+-]+$/.test(a.mime)) err("invalid_schema", `${at}.mime`, "mime must be a MIME type such as image/svg+xml");
    if (typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256)) err("invalid_schema", `${at}.sha256`, "sha256 must be 64 lowercase hex characters");
    if (a.kind === "logo") {
      if (typeof a.id === "string") logoIds.add(a.id);
      if (!(LOGO_VARIANTS as readonly string[]).includes(a.variant as string)) err("invalid_schema", `${at}.variant`, `a logo needs variant ${LOGO_VARIANTS.join(", ")}`);
      if (typeof a.aspect_ratio !== "number" || !(a.aspect_ratio > 0) || !Number.isFinite(a.aspect_ratio)) err("invalid_schema", `${at}.aspect_ratio`, "a logo needs a positive aspect_ratio (width / height of the artwork without transparent padding)");
    } else {
      if (a.variant !== undefined && !(LOGO_VARIANTS as readonly string[]).includes(a.variant as string)) err("invalid_schema", `${at}.variant`, `variant must be one of ${LOGO_VARIANTS.join(", ")}`);
      if (a.aspect_ratio !== undefined && (typeof a.aspect_ratio !== "number" || !(a.aspect_ratio > 0))) err("invalid_schema", `${at}.aspect_ratio`, "aspect_ratio must be positive");
    }
  });

  (raw.colors as Record<string, unknown>[]).forEach((c, i) => {
    const at = `colors[${i}]`;
    if (!isObject(c)) return err("invalid_schema", at, "each color must be an object");
    if (typeof c.hex !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(c.hex)) err("invalid_schema", `${at}.hex`, "hex must be #RRGGBB (sRGB)");
    if (!nonEmpty(c.role)) err("invalid_schema", `${at}.role`, "role must be a non-empty string");
  });

  (raw.fonts as Record<string, unknown>[]).forEach((f, i) => {
    const at = `fonts[${i}]`;
    if (!isObject(f)) return err("invalid_schema", at, "each font must be an object");
    for (const key of ["family", "style", "role"]) if (!nonEmpty(f[key])) err("invalid_schema", `${at}.${key}`, `${key} must be a non-empty string`);
    if (!Array.isArray(f.fallbacks) || f.fallbacks.some((x) => !nonEmpty(x))) err("invalid_schema", `${at}.fallbacks`, "fallbacks must be an array of font names (it can be empty)");
  });

  (raw.rules as Record<string, unknown>[]).forEach((r, i) => {
    const at = `rules[${i}]`;
    if (!isObject(r)) return err("invalid_schema", at, "each rule must be an object");
    if (typeof r.enabled !== "boolean") err("invalid_schema", `${at}.enabled`, "enabled must be true or false");
    if (!(SEVERITIES as readonly string[]).includes(r.severity as string)) err("invalid_schema", `${at}.severity`, "severity must be error, warning or info");
    if (!nonEmpty(r.check)) err("invalid_schema", `${at}.check`, "check must be a non-empty string");
    if (typeof r.message !== "string") err("invalid_schema", `${at}.message`, "message must be a string");
    if (!isObject(r.params)) err("invalid_schema", `${at}.params`, "params must be an object");
    if (!isObject(r.scope)) err("invalid_schema", `${at}.scope`, "scope must be an object ({} means everywhere)");
    else {
      const lists: Array<[string, readonly string[]]> = [
        ["media", MEDIA],
        ["backgrounds", BACKGROUNDS],
        ["output_types", OUTPUT_TYPES],
      ];
      for (const [key, allowed] of lists) {
        const v = r.scope[key];
        if (v === undefined) continue;
        if (!Array.isArray(v) || v.length === 0) err("invalid_schema", `${at}.scope.${key}`, `scope.${key} must be a non-empty array, or left out to mean all`);
        else if (v.some((x) => !allowed.includes(x as string))) err("invalid_schema", `${at}.scope.${key}`, `scope.${key} takes ${allowed.join(", ")}`);
      }
      for (const key of Object.keys(r.scope)) {
        if (!["media", "backgrounds", "output_types"].includes(key)) err("invalid_schema", `${at}.scope.${key}`, `unknown scope field "${key}"; a rule can't be scoped by what this version doesn't understand`);
      }
    }
    if (!isObject(r.params) || !nonEmpty(r.check)) return;
    if (!(SUPPORTED_CHECKS as readonly string[]).includes(r.check)) {
      warnings.push({ code: "unsupported_check", path: `${at}.check`, message: `check "${r.check}" isn't supported by this Gesso${r.enabled ? "; while it's enabled, approved export is blocked" : ""}` });
      return;
    }
    for (const problem of paramProblems(r.check, r.params, { assetIds, logoIds, colorIds, fontIds })) err(problem.code, `${at}.params${problem.path ? `.${problem.path}` : ""}`, problem.message);
  });

  (raw.exceptions as Record<string, unknown>[]).forEach((x, i) => {
    const at = `exceptions[${i}]`;
    if (!isObject(x)) return err("invalid_schema", at, "each exception must be an object");
    if (typeof x.rule_id !== "string" || !ruleIds.has(x.rule_id)) err("invalid_reference", `${at}.rule_id`, `rule_id ${JSON.stringify(x.rule_id)} isn't a rule in this package`);
    if (!nonEmpty(x.artifact_id)) err("invalid_schema", `${at}.artifact_id`, "artifact_id must be a non-empty string");
    if (x.object_id !== undefined && !nonEmpty(x.object_id)) err("invalid_schema", `${at}.object_id`, "object_id must be a non-empty string when given");
    if (typeof x.reason !== "string") err("invalid_schema", `${at}.reason`, "reason must be a string");
    if (!nonEmpty(x.approved_by)) err("invalid_schema", `${at}.approved_by`, "approved_by must be a non-empty display name");
    if (!isUtcTimestamp(x.approved_at)) err("invalid_date", `${at}.approved_at`, "approved_at must be a UTC ISO timestamp");
    if (x.expires_at !== undefined && !isUtcTimestamp(x.expires_at)) err("invalid_date", `${at}.expires_at`, "expires_at must be a UTC ISO timestamp when given");
  });

  if (errors.length) return { ok: false, errors, warnings };
  return { ok: true, package: raw as BrandPackage, warnings };
}

type Refs = { assetIds: Set<string>; logoIds: Set<string>; colorIds: Set<string>; fontIds: Set<string> };
const num = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

function paramProblems(check: string, p: Record<string, unknown>, refs: Refs): Array<{ code: PackageErrorCode; path: string; message: string }> {
  const out: Array<{ code: PackageErrorCode; path: string; message: string }> = [];
  const bad = (path: string, message: string, code: PackageErrorCode = "invalid_schema") => out.push({ code, path, message });
  const ids = (key: string, known: Set<string>, what: string) => {
    const v = p[key];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return bad(key, `${key} must be an array of ${what} ids`);
    for (const id of v as string[]) if (!known.has(id)) bad(key, `${key} names "${id}", which isn't a ${what} in this package`, "invalid_reference");
  };
  switch (check) {
    case "logo_variant":
      ids("allowed_asset_ids", refs.logoIds, "logo asset");
      break;
    case "logo_aspect_ratio":
      if (!num(p.max_relative_error, 0, 1)) bad("max_relative_error", "max_relative_error must be a number from 0 to 1");
      break;
    case "logo_clear_space":
      if (!num(p.min_ratio_to_logo_height, 0, Infinity)) bad("min_ratio_to_logo_height", "min_ratio_to_logo_height must be a number ≥ 0");
      break;
    case "logo_min_size": {
      const px = p.min_width_px, mm = p.min_width_mm;
      if (px === undefined && mm === undefined) bad("", "logo_min_size needs min_width_px (screen, video) or min_width_mm (print, fabrication)");
      if (px !== undefined && !(typeof px === "number" && px > 0)) bad("min_width_px", "min_width_px must be positive");
      if (mm !== undefined && !(typeof mm === "number" && mm > 0)) bad("min_width_mm", "min_width_mm must be positive");
      break;
    }
    case "font_role":
      if (!nonEmpty(p.role)) bad("role", "role must be a non-empty string");
      ids("allowed_font_ids", refs.fontIds, "font");
      break;
    case "color_role":
      if (!nonEmpty(p.role)) bad("role", "role must be a non-empty string");
      ids("allowed_color_ids", refs.colorIds, "color");
      if (p.max_rgb_distance !== undefined && !num(p.max_rgb_distance, 0, 441.673)) bad("max_rgb_distance", "max_rgb_distance must be from 0 to 441.673");
      break;
    case "text_contrast":
      if (!num(p.minimum_ratio, 1, 21)) bad("minimum_ratio", "minimum_ratio must be from 1 to 21");
      break;
    case "motion_safe_area": {
      for (const k of ["top_pct", "right_pct", "bottom_pct", "left_pct"]) if (!num(p[k], 0, 100)) bad(k, `${k} must be from 0 to 100`);
      if (num(p.top_pct, 0, 100) && num(p.bottom_pct, 0, 100) && (p.top_pct as number) + (p.bottom_pct as number) >= 100) bad("top_pct", "top_pct + bottom_pct must be under 100");
      if (num(p.left_pct, 0, 100) && num(p.right_pct, 0, 100) && (p.left_pct as number) + (p.right_pct as number) >= 100) bad("left_pct", "left_pct + right_pct must be under 100");
      if (!Array.isArray(p.target_roles) || p.target_roles.some((x) => typeof x !== "string")) bad("target_roles", "target_roles must be an array of strings");
      break;
    }
    case "motion_duration":
      if (typeof p.role !== "string") bad("role", "role must be a string");
      if (!num(p.min_ms, 0, Infinity)) bad("min_ms", "min_ms must be ≥ 0");
      if (p.max_ms !== undefined && !(num(p.max_ms, 0, Infinity) && (p.max_ms as number) >= (p.min_ms as number))) bad("max_ms", "max_ms must be ≥ min_ms");
      break;
    case "human_review":
      if (typeof p.instruction !== "string") bad("instruction", "instruction must be a string");
      break;
  }
  return out;
}

// What a document keeps about its brand, so it can be checked on its own (like doc.template).

export const BrandScope = z.object({
  /** What the artboard is for: screen, print, video or fabrication. Left out, rules scoped by media come back as review. */
  media: z.enum(MEDIA).optional(),
  /** The artboard's overall background, when it's known; otherwise it's worked out under each logo. */
  background: z.enum(BACKGROUNDS).optional(),
  output_type: z.enum(OUTPUT_TYPES).optional(),
  /** Physical output, for print and fabrication sizes: pixels per inch, or the printed width in millimetres. */
  dpi: z.number().positive().optional(),
  width_mm: z.number().positive().optional(),
});
export type BrandScope = z.infer<typeof BrandScope>;

export const BrandAssetRecord = z.object({
  sha256: z.string(),
  /** The doc.assets entry holding the verified bytes; absent when the bytes weren't supplied (plain JSON import). */
  doc_asset: z.string().optional(),
  available: z.boolean(),
  /** The artwork's box inside the file, without transparent padding, in the file's pixels. */
  trim: z.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive(), width: z.number().positive(), height: z.number().positive() }).optional(),
});

export const BrandContext = z.object({
  brand_id: z.string(),
  revision: z.number().int().positive(),
  status: z.enum(["draft", "approved", "retired"]),
  schema_version: z.string(),
  /** SHA-256 of the exact brand.json bytes that were imported. */
  brand_sha256: z.string(),
  /** SHA-256 of the .blazon.zip, when the package came as one. */
  package_sha256: z.string().nullable(),
  source: z.enum(["zip", "json"]),
  /** verified: every asset's bytes matched its digest. assets_unavailable: plain JSON, so asset references can't be used yet. */
  import_status: z.enum(["verified", "assets_unavailable"]),
  imported_at: z.string(),
  assets: z.record(BrandAssetRecord),
  /** Problems found on import that don't stop it, such as unsupported checks. */
  warnings: z.array(z.string()),
  /** The brand.json as imported: data, never instructions. */
  package: z.record(z.unknown()),
});
export type BrandContext = z.infer<typeof BrandContext>;
