import { createHash } from "node:crypto";
import sharp from "sharp";
import { parseBrandPackage, type BrandPackage, type PackageProblem } from "@gesso/core";
import { DEFAULT_ZIP_LIMITS, readZip, UnsafeArchiveError, type ZipLimits } from "./zip.js";

// Reads a user-supplied Blazon package (a .blazon.zip, or plain brand.json for setup) and checks everything before
// anything in a document changes: the archive's safety, brand.json's schema, and every asset's bytes, type and digest.

export type ImportProblemCode =
  | PackageProblem["code"]
  | "unsafe_archive"
  | "missing_brand_json"
  | "missing_asset"
  | "digest_mismatch"
  | "mime_mismatch"
  | "unsafe_svg"
  | "invalid_content";

export type ImportProblem = { code: ImportProblemCode; path: string; message: string };

export type VerifiedAsset = { id: string; path: string; mime: string; sha256: string; bytes: Buffer; trim?: { x: number; y: number; w: number; h: number; width: number; height: number } };

export type LoadedPackage =
  | {
      ok: true;
      package: BrandPackage;
      /** The exact brand.json bytes, and their SHA-256. */
      brandJson: Buffer;
      brandSha256: string;
      packageSha256: string | null;
      source: "zip" | "json";
      assets: VerifiedAsset[];
      warnings: ImportProblem[];
    }
  | { ok: false; errors: ImportProblem[]; warnings: ImportProblem[] };

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** File types a package may carry, by extension, with the MIME types each may declare. Nothing executable. */
const TYPES: Record<string, string[]> = {
  svg: ["image/svg+xml"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  webp: ["image/webp"],
  otf: ["font/otf", "application/font-sfnt", "application/vnd.ms-opentype"],
  ttf: ["font/ttf", "application/font-sfnt", "application/x-font-ttf"],
  woff: ["font/woff", "application/font-woff"],
  woff2: ["font/woff2"],
  pdf: ["application/pdf"],
  txt: ["text/plain"],
};
const EXECUTABLE = /\.(exe|dll|so|dylib|bin|sh|bash|zsh|bat|cmd|com|ps1|vbs|js|mjs|cjs|ts|py|rb|pl|php|jar|class|app|msi|scr|lnk|html?|xhtml|hta|wasm)$/i;
const IMAGE = new Set(["svg", "png", "jpg", "jpeg", "webp"]);

const ext = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";

/** What the bytes say they are, from their first bytes (and for SVG, their markup). */
function sniff(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  const head4 = bytes.subarray(0, 4).toString("latin1");
  if (head4 === "OTTO") return "otf";
  if (head4 === "\x00\x01\x00\x00" || head4 === "true") return "ttf";
  if (head4 === "wOFF") return "woff";
  if (head4 === "wOF2") return "woff2";
  if (head4 === "%PDF") return "pdf";
  const text = bytes.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) return "svg";
  return undefined;
}

const SAME: Record<string, string> = { jpeg: "jpg", otf: "otf", ttf: "ttf" };

/** Why an SVG isn't safe to use, or undefined: no scripts, event handlers, foreign content, DTDs or external references. */
export function svgProblem(svg: string): string | undefined {
  if (/<!DOCTYPE|<!ENTITY/i.test(svg)) return "it declares a DOCTYPE or entities (XML entity expansion is refused)";
  if (/<script[\s>]/i.test(svg)) return "it contains a <script>";
  if (/<foreignObject[\s>]/i.test(svg)) return "it contains <foreignObject>";
  if (/<(iframe|embed|object|audio|video|use)\b[^>]*\b(href|src)\s*=\s*["']\s*(?!#)/i.test(svg)) return "it embeds or links an external resource";
  if (/\son[a-z]+\s*=/i.test(svg)) return "it has an event-handler attribute (on…=)";
  if (/javascript:/i.test(svg)) return "it contains a javascript: URL";
  for (const m of svg.matchAll(/(?:xlink:)?href\s*=\s*["']\s*([^"']*)["']/gi)) {
    const target = m[1]!.trim();
    if (!target.startsWith("#") && !/^data:image\/(png|jpeg|webp);base64,/i.test(target)) return `it references "${target.slice(0, 60)}" outside the file`;
  }
  if (/url\(\s*["']?\s*(?!#|data:image\/(png|jpeg|webp);)/i.test(svg)) return "a style references something outside the file";
  if (/@import/i.test(svg)) return "a style uses @import";
  if (/<\?xml-stylesheet/i.test(svg)) return "it links an external stylesheet";
  return undefined;
}

/** The artwork's box without transparent padding, in the file's pixels (SVGs rasterized at their own size). */
async function trimBox(bytes: Buffer): Promise<VerifiedAsset["trim"]> {
  try {
    const { data, info } = await sharp(bytes, { limitInputPixels: 64e6 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    let [x0, y0, x1, y1] = [width, height, -1, -1];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * channels + channels - 1]! > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) return undefined;
    return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, width, height };
  } catch {
    return undefined;
  }
}

/**
 * Loads and verifies a package. Give `zip` (the .blazon.zip bytes) or `json` (brand.json text, for preview and
 * setup: its assets are then marked unavailable). Nothing is fetched from the web; missing bytes stay missing.
 */
export async function loadBrandPackage(input: { zip?: Buffer; json?: string }, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<LoadedPackage> {
  const errors: ImportProblem[] = [];
  const warnings: ImportProblem[] = [];
  let brandJson: Buffer;
  const files = new Map<string, Buffer>();
  if (input.zip) {
    try {
      const { entries, skipped } = readZip(input.zip, limits);
      for (const name of skipped) warnings.push({ code: "unsafe_archive", path: name, message: `skipped system file "${name}"` });
      for (const entry of entries) {
        if (EXECUTABLE.test(entry.name)) return { ok: false, errors: [{ code: "unsafe_archive", path: entry.name, message: `"${entry.name}" looks executable; brand packages carry only brand.json and assets` }], warnings };
        files.set(entry.name, entry.bytes);
      }
    } catch (e) {
      if (e instanceof UnsafeArchiveError) return { ok: false, errors: [{ code: "unsafe_archive", path: "", message: e.message }], warnings };
      throw e;
    }
    const found = files.get("brand.json");
    if (!found) return { ok: false, errors: [{ code: "missing_brand_json", path: "brand.json", message: "the archive has no brand.json at its root" }], warnings };
    brandJson = found;
    for (const name of files.keys()) {
      if (name !== "brand.json" && !name.startsWith("assets/")) warnings.push({ code: "unsafe_archive", path: name, message: `"${name}" is outside assets/ and was ignored` });
    }
  } else if (input.json !== undefined) {
    brandJson = Buffer.from(input.json, "utf8");
  } else {
    return { ok: false, errors: [{ code: "invalid_schema", path: "", message: "give a .blazon.zip or brand.json" }], warnings };
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(brandJson);
  } catch {
    return { ok: false, errors: [{ code: "invalid_json", path: "brand.json", message: "brand.json must be UTF-8 text" }], warnings };
  }
  const parsed = parseBrandPackage(text);
  warnings.push(...parsed.warnings);
  if (!parsed.ok) return { ok: false, errors: parsed.errors, warnings };
  const pkg = parsed.package;

  const assets: VerifiedAsset[] = [];
  if (input.zip) {
    const referenced = new Set<string>();
    for (const asset of pkg.assets) {
      referenced.add(asset.path);
      const at = `assets.${asset.id}`;
      const bytes = files.get(asset.path);
      if (!bytes) {
        errors.push({ code: "missing_asset", path: at, message: `asset "${asset.id}" points at ${asset.path}, which isn't in the archive` });
        continue;
      }
      const digest = sha256(bytes);
      if (digest !== asset.sha256) {
        errors.push({ code: "digest_mismatch", path: at, message: `asset "${asset.id}" (${asset.path}) has SHA-256 ${digest}, but brand.json says ${asset.sha256}` });
        continue;
      }
      const e = ext(asset.path);
      const allowed = TYPES[e];
      if (!allowed) {
        errors.push({ code: "mime_mismatch", path: at, message: `asset "${asset.id}" has extension ".${e}", which brand packages don't carry` });
        continue;
      }
      if (!allowed.includes(asset.mime)) {
        errors.push({ code: "mime_mismatch", path: at, message: `asset "${asset.id}" is declared ${asset.mime} but its extension .${e} means ${allowed[0]}` });
        continue;
      }
      const kind = sniff(bytes);
      if (e !== "txt" && (SAME[kind ?? ""] ?? kind) !== (SAME[e] ?? e)) {
        errors.push({ code: "invalid_content", path: at, message: `asset "${asset.id}" is named .${e} but its content ${kind ? `is ${kind}` : "isn't a recognised file"}` });
        continue;
      }
      if (e === "svg") {
        const problem = svgProblem(bytes.toString("utf8"));
        if (problem) {
          errors.push({ code: "unsafe_svg", path: at, message: `asset "${asset.id}" was refused: ${problem}` });
          continue;
        }
      }
      const trim = IMAGE.has(e) ? await trimBox(bytes) : undefined;
      if (IMAGE.has(e) && !trim) {
        errors.push({ code: "invalid_content", path: at, message: `asset "${asset.id}" couldn't be read as an image, or is fully transparent` });
        continue;
      }
      if (asset.kind === "logo" && trim && asset.aspect_ratio) {
        const measured = trim.w / trim.h;
        const off = Math.abs(measured / asset.aspect_ratio - 1);
        if (off > 0.02) warnings.push({ code: "invalid_reference", path: at, message: `logo "${asset.id}" declares aspect_ratio ${asset.aspect_ratio} but its artwork measures ${measured.toFixed(3)} without padding (${(off * 100).toFixed(1)}% apart); checks use the declared ratio` });
      }
      assets.push({ id: asset.id, path: asset.path, mime: asset.mime, sha256: digest, bytes, ...(trim ? { trim } : {}) });
    }
    for (const name of files.keys()) {
      if (name.startsWith("assets/") && !referenced.has(name)) warnings.push({ code: "invalid_reference", path: name, message: `"${name}" isn't referenced by brand.json and was ignored` });
    }
  } else if (pkg.assets.length) {
    warnings.push({ code: "missing_asset", path: "assets", message: `${pkg.assets.length} asset${pkg.assets.length === 1 ? " is" : "s are"} unavailable until the .blazon.zip with their bytes is imported; checks that need them come back as review` });
  }
  if (errors.length) return { ok: false, errors, warnings };
  return {
    ok: true,
    package: pkg,
    brandJson,
    brandSha256: sha256(brandJson),
    packageSha256: input.zip ? sha256(input.zip) : null,
    source: input.zip ? "zip" : "json",
    assets,
    warnings,
  };
}
