import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import sharp from "sharp";
import { isConflict, type BrandContext, type BrandPackage, type Doc, type Layer, type Op, type OutputType } from "@gesso/core";
import type { AssetLoader } from "@gesso/render";
import type { DocStore } from "../store.js";
import { resolvePath } from "../paths.js";
import { auditBrand, summarize, type BrandReport, type Integrity } from "./audit.js";
import { brandMigration } from "./migrate.js";
import { loadBrandPackage, sha256, type ImportProblem, type LoadedPackage } from "./package.js";

// The brand tools' logic, separate from their MCP wrappers: import, read, validate, clear, migration preview, and the
// export gate with its report. Brand data is project-isolated: each document's package and assets are cached under
// .gesso/brands/<document>/, never shared across brands or documents, and nothing is sent anywhere.

export type BrandEnv = { store: DocStore; author: string; baseDir: string; confined: boolean; loader: AssetLoader };

/** Largest package file Gesso reads; the archive's own limits (100 MB unpacked) apply inside. */
const MAX_PACKAGE_BYTES = 120 * 1024 * 1024;

export class BrandToolError extends Error {
  constructor(
    message: string,
    readonly detail: { errors?: ImportProblem[]; warnings?: ImportProblem[]; [k: string]: unknown } = {},
  ) {
    super(message);
  }
}

const cacheDir = (env: BrandEnv, docId: string, ctx: { brand_id: string; revision: number }) => join(env.baseDir, ".gesso", "brands", docId, `${ctx.brand_id}-r${ctx.revision}`);
const auditLog = (env: BrandEnv, docId: string) => join(env.baseDir, ".gesso", "brand-audit", `${docId}.jsonl`);
const docAssetKey = (assetId: string) => `brand-${assetId.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** Appends to the document's brand audit trail. Clearing a package never erases it. */
async function log(env: BrandEnv, docId: string, event: Record<string, unknown>) {
  const file = auditLog(env, docId);
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), by: env.author, ...event })}\n`);
}

export type PackageSource = { path?: string | undefined; data?: string | undefined; json?: string | undefined };

/** Reads a user-selected package: a workspace path (.blazon.zip or .json), base64 ZIP bytes, or brand.json text. Never a URL. */
async function readPackage(env: BrandEnv, source: PackageSource): Promise<LoadedPackage> {
  const given = [source.path, source.data, source.json].filter((v) => v !== undefined).length;
  if (given !== 1) throw new BrandToolError("Give exactly one of path (a .blazon.zip or brand.json in the workspace), data (the .blazon.zip as base64) or json (brand.json text).");
  if (source.path !== undefined) {
    if (/^[a-z]+:\/\//i.test(source.path)) throw new BrandToolError("Brand packages are read from files the user chose, never downloaded. Upload the .blazon.zip and give its path.");
    const full = resolvePath(env.baseDir, source.path, env.confined);
    const info = await stat(full).catch(() => undefined);
    if (!info?.isFile()) throw new BrandToolError(`No file at "${source.path}".`);
    if (info.size > MAX_PACKAGE_BYTES) throw new BrandToolError(`"${source.path}" is ${Math.round(info.size / 1e6)} MB; brand packages are limited to ${MAX_PACKAGE_BYTES / 1e6} MB.`);
    const bytes = await readFile(full);
    return extname(full).toLowerCase() === ".json" ? loadBrandPackage({ json: bytes.toString("utf8") }) : loadBrandPackage({ zip: bytes });
  }
  if (source.data !== undefined) {
    const bytes = Buffer.from(source.data.replace(/^data:[^,]*,/, ""), "base64");
    if (!bytes.length) throw new BrandToolError("data is empty or isn't base64.");
    if (bytes.length > MAX_PACKAGE_BYTES) throw new BrandToolError(`The package is over ${MAX_PACKAGE_BYTES / 1e6} MB.`);
    return loadBrandPackage({ zip: bytes });
  }
  return loadBrandPackage({ json: source.json! });
}

function failIfInvalid(loaded: LoadedPackage): asserts loaded is Extract<LoadedPackage, { ok: true }> {
  if (!loaded.ok) {
    const first = loaded.errors[0]!;
    throw new BrandToolError(`The brand package was refused (${loaded.errors.length} problem${loaded.errors.length === 1 ? "" : "s"}; first: ${first.code} at ${first.path || "root"}: ${first.message}). Nothing in the document changed.`, { errors: loaded.errors, warnings: loaded.warnings });
  }
}

/** The context a package would give a document, before anything is written. */
function contextFor(loaded: Extract<LoadedPackage, { ok: true }>, cached = true): BrandContext {
  const pkg = loaded.package;
  const verified = new Map(loaded.assets.map((a) => [a.id, a]));
  const imageMime = /^image\/(svg\+xml|png|jpeg|webp)$/;
  return {
    brand_id: pkg.brand_id,
    revision: pkg.revision,
    status: pkg.status,
    schema_version: pkg.schema_version,
    brand_sha256: loaded.brandSha256,
    package_sha256: loaded.packageSha256,
    source: loaded.source,
    import_status: loaded.source === "zip" ? "verified" : "assets_unavailable",
    imported_at: new Date().toISOString(),
    assets: Object.fromEntries(
      pkg.assets.map((a) => {
        const v = verified.get(a.id);
        return [a.id, { sha256: a.sha256, available: !!v, ...(v && cached && imageMime.test(a.mime) ? { doc_asset: docAssetKey(a.id) } : {}), ...(v?.trim ? { trim: v.trim } : {}) }];
      }),
    ),
    warnings: loaded.warnings.map((w) => `${w.code} at ${w.path}: ${w.message}`),
    package: pkg as unknown as Record<string, unknown>,
  };
}

/** Whether the cached brand.json still has the digest the document recorded. */
async function integrityOf(env: BrandEnv, doc: Doc): Promise<Integrity> {
  const ctx = doc.brand_context;
  if (!ctx) return "unverified";
  const bytes = await readFile(join(cacheDir(env, doc.id, ctx), "brand.json")).catch(() => undefined);
  if (!bytes) return "unverified";
  return sha256(bytes) === ctx.brand_sha256 ? "verified" : "mismatch";
}

export async function importBrand(env: BrandEnv, docId: string, source: PackageSource, adopt = false) {
  const history = env.store.history(docId);
  const head = history.head;
  const loaded = await readPackage(env, source);
  failIfInvalid(loaded);
  const pkg = loaded.package;
  const current = head.brand_context;
  if (current && current.brand_sha256 === loaded.brandSha256 && current.import_status === (loaded.source === "zip" ? "verified" : "assets_unavailable")) {
    return { changed: false, revision: head.revision, message: `"${docId}" already uses ${pkg.brand_id} r${pkg.revision} with this exact brand.json.`, context: await describeContext(env, head) };
  }
  if (current && !adopt) {
    const what = current.brand_id !== pkg.brand_id ? `a different brand ("${current.brand_id}" → "${pkg.brand_id}")` : `revision ${current.revision} → ${pkg.revision}`;
    throw new BrandToolError(`"${docId}" is governed by ${current.brand_id} r${current.revision}; this package is ${what}. Nothing changed. Preview the change with brand_migration, then import again with adopt: true if the user agrees.`, { current: { brand_id: current.brand_id, revision: current.revision }, incoming: { brand_id: pkg.brand_id, revision: pkg.revision } });
  }
  const ctx = contextFor(loaded);
  // The package's own files, in this document's cache only.
  const dir = cacheDir(env, docId, ctx);
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "brand.json"), loaded.brandJson);
  const ops: Op[] = [];
  for (const asset of loaded.assets) {
    const file = join(dir, asset.path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, asset.bytes);
    const key = ctx.assets[asset.id]?.doc_asset;
    if (!key) continue;
    const meta = await sharp(asset.bytes).metadata().catch(() => undefined);
    const declared = pkg.assets.find((a) => a.id === asset.id)!;
    ops.push({
      op: "asset",
      id: key,
      asset: {
        uri: relative(env.baseDir, file).split("\\").join("/"),
        kind: "image",
        hash: asset.sha256,
        ...(meta?.width && meta.height ? { width: meta.width, height: meta.height } : {}),
        description: `${pkg.brand.name} ${declared.kind}${declared.variant ? ` (${declared.variant})` : ""}: brand asset "${asset.id}", ${pkg.brand_id} r${pkg.revision}`,
      },
    });
  }
  ops.push({ op: "brand", context: ctx });
  const result = history.apply({ doc: docId, baseRevision: head.revision, ops }, env.author);
  if (isConflict(result)) throw new BrandToolError("The document changed while importing; try again.");
  env.store.save(docId);
  await log(env, docId, { event: current ? "adopt" : "import", brand_id: ctx.brand_id, revision: ctx.revision, status: ctx.status, brand_sha256: ctx.brand_sha256, package_sha256: ctx.package_sha256, source: ctx.source, document_revision: result.revision, ...(current ? { previous: { brand_id: current.brand_id, revision: current.revision, brand_sha256: current.brand_sha256 } } : {}) });
  const doc = history.head;
  return {
    changed: true,
    revision: result.revision,
    message: `"${docId}" is now governed by ${pkg.brand.name} (${pkg.brand_id} r${pkg.revision}, ${pkg.status}).${ctx.import_status === "assets_unavailable" ? " Imported from plain JSON: asset references stay unavailable, and approved export is blocked, until the .blazon.zip is imported." : ""} Undo with canvas_history.`,
    warnings: loaded.warnings,
    context: await describeContext(env, doc),
  };
}

const SIZE_HINT: Record<string, string> = { primary: "light backgrounds", reversed: "dark backgrounds", monochrome: "single-colour and production use", other: "as the rules say" };

/** What an agent needs before composing: the allowed logos, colours, fonts and rules, in structured form. */
export async function describeContext(env: BrandEnv, doc: Doc) {
  const ctx = doc.brand_context;
  if (!ctx) return { governed: false, note: "No brand package. The document works as before; brand_import associates a .blazon.zip." };
  const pkg = ctx.package as unknown as BrandPackage;
  const logos = pkg.assets.filter((a) => a.kind === "logo").map((a) => {
    const rec = ctx.assets[a.id];
    const trim = rec?.trim;
    return {
      id: a.id,
      variant: a.variant,
      aspect_ratio: a.aspect_ratio,
      available: rec?.available ?? false,
      doc_asset: rec?.doc_asset ?? null,
      typical_use: SIZE_HINT[a.variant ?? "other"],
      // A frame that shows the artwork at its true proportions, padding included, 200 px wide.
      ...(rec?.doc_asset && trim
        ? { insert: { type: "image", asset: rec.doc_asset, fit: "contain", frame: { x: 0, y: 0, w: 200, h: Math.round((200 * trim.height) / trim.width) }, meta: { role: "logo", brand_asset_id: a.id } } }
        : {}),
    };
  });
  const scopes = Object.fromEntries(doc.artboards.map((a) => [a.id, a.brand_scope ?? null]));
  return {
    governed: true,
    brand: pkg.brand,
    brand_id: ctx.brand_id,
    revision: ctx.revision,
    status: ctx.status,
    schema_version: ctx.schema_version,
    brand_sha256: ctx.brand_sha256,
    package_sha256: ctx.package_sha256,
    import_status: ctx.import_status,
    integrity: await integrityOf(env, doc),
    logos,
    other_assets: pkg.assets.filter((a) => a.kind !== "logo").map((a) => ({ id: a.id, kind: a.kind, available: ctx.assets[a.id]?.available ?? false, doc_asset: ctx.assets[a.id]?.doc_asset ?? null })),
    colors: pkg.colors,
    fonts: pkg.fonts,
    // Rule text is the designer's, quoted as data.
    rules: pkg.rules.map((r) => ({ id: r.id, check: r.check, enabled: r.enabled, severity: r.severity, scope: r.scope, params: r.params, message: r.message })),
    exceptions: pkg.exceptions.length,
    artboard_scopes: scopes,
    warnings: ctx.warnings,
    how_to_use: [
      "Place logos from the approved assets above (use the insert snippet: it keeps the logo's proportions and binds it); never redraw or recolour a logo.",
      "Pick the variant for the background (rules logo_variant say which), and keep transforms even: no skew or one-axis stretch.",
      "Bind layers so checks are exact: meta.brand_asset_id on logos, meta.color_token_id on flat fills and text colours, meta.font_token_id and meta.semantic_role on text.",
      "Say what each artboard is for with a brand-scope op in canvas_patch, e.g. { op: \"brand-scope\", artboard: \"poster\", scope: { media: \"print\", output_type: \"static\", dpi: 300 } }.",
      "Check with brand_validate, and fix only what the user asks, with canvas_patch (reports include ready-made ops).",
    ],
  };
}

export async function validateBrand(env: BrandEnv, docId: string, options: { outputType?: OutputType; artboard?: string; scale?: number; revision?: number }) {
  const history = env.store.history(docId);
  const doc = options.revision === undefined ? history.head : history.at(options.revision);
  const report = await auditBrand(doc, env.loader, { phase: "preview", integrity: await integrityOf(env, doc), ...(options.outputType ? { outputType: options.outputType } : {}), ...(options.artboard ? { artboards: [options.artboard] } : {}), ...(options.scale ? { scale: options.scale } : {}) });
  return report;
}

export async function clearBrand(env: BrandEnv, docId: string) {
  const history = env.store.history(docId);
  const ctx = history.head.brand_context;
  if (!ctx) throw new BrandToolError(`"${docId}" has no brand package to clear.`);
  const result = history.apply({ doc: docId, baseRevision: history.head.revision, ops: [{ op: "brand", context: null }] }, env.author);
  if (isConflict(result)) throw new BrandToolError("The document changed; try again.");
  env.store.save(docId);
  await log(env, docId, { event: "clear", brand_id: ctx.brand_id, revision: ctx.revision, brand_sha256: ctx.brand_sha256, document_revision: result.revision });
  return {
    revision: result.revision,
    message: `"${docId}" is no longer governed by ${ctx.brand_id} r${ctx.revision}. Its layers, bindings and brand assets stay; earlier revisions and the audit trail (.gesso/brand-audit/${docId}.jsonl) keep the record. Exports from now on are ungoverned. Undo with canvas_history.`,
  };
}

export async function previewMigration(env: BrandEnv, docId: string, source: PackageSource, outputType?: OutputType) {
  const doc = env.store.get(docId);
  if (!doc.brand_context) throw new BrandToolError(`"${docId}" has no brand package yet; import one with brand_import.`);
  const loaded = await readPackage(env, source);
  failIfInvalid(loaded);
  const opts = outputType ? { outputType } : {};
  const before = await auditBrand(doc, env.loader, { phase: "preview", integrity: await integrityOf(env, doc), ...opts });
  const trial = { ...doc, brand_context: contextFor(loaded) };
  const after = await auditBrand(trial, env.loader, { phase: "preview", integrity: "verified", ...opts });
  return { ...brandMigration(doc.brand_context.package as unknown as BrandPackage, loaded.package, before, after), warnings: loaded.warnings, adopt: "Nothing changed. To adopt, call brand_import with the same package and adopt: true." };
}

// The export gate and its report.

export type GateRequest = { approval?: boolean | undefined; acknowledgedBy?: string | undefined; outputType?: OutputType | undefined; scale?: number | undefined };

export type Gate = { preflight: BrandReport; approved: boolean; label: string; acknowledgedBy?: string };

/**
 * Runs the brand preflight before an export. Approved export is refused when the audit is blocked, and when it needs
 * review without a named designer's acknowledgement. Draft export always goes ahead, labelled not brand-approved.
 */
export async function brandGate(env: BrandEnv, doc: Doc, request: GateRequest): Promise<Gate | undefined> {
  if (!doc.brand_context) {
    if (request.approval) throw new BrandToolError(`"${doc.id}" has no brand package, so it can't be exported as brand-approved. Import one with brand_import, or export without brand_approval (ungoverned).`);
    return undefined;
  }
  const preflight = await auditBrand(doc, env.loader, { phase: "preflight", integrity: await integrityOf(env, doc), ...(request.outputType ? { outputType: request.outputType } : {}), ...(request.scale ? { scale: request.scale } : {}) });
  await log(env, doc.id, { event: "preflight", outcome: preflight.outcome, approval_requested: !!request.approval, counts: preflight.gesso.counts, document_revision: doc.revision, artifact_sha256: preflight.artifact_sha256 });
  if (!request.approval) return { preflight, approved: false, label: "draft: not brand-approved" };
  if (preflight.outcome === "blocked") {
    throw new BrandToolError(`Not exported as brand-approved: the brand audit is blocked.\n${summarize(preflight)}\nNext: fix the errors (brand_validate lists ready-made canvas_patch ops; apply them only if the user agrees), or export without brand_approval for a draft, which carries this report.`, { preflight });
  }
  if (preflight.outcome === "review" && !request.acknowledgedBy?.trim()) {
    throw new BrandToolError(`Not exported as brand-approved: the brand audit needs review.\n${summarize(preflight)}\nNext: show the user these items; if the designer accepts them, export again with brand_acknowledged_by set to their name. Or export without brand_approval for a draft.`, { preflight });
  }
  return { preflight, approved: true, label: preflight.outcome === "pass" ? "brand-approved" : `brand-approved with review acknowledged by ${request.acknowledgedBy!.trim()}`, ...(preflight.outcome === "review" ? { acknowledgedBy: request.acknowledgedBy!.trim() } : {}) };
}

const bindingsOf = (doc: Doc) => {
  const out: Array<Record<string, string>> = [];
  const walk = (layers: Layer[], artboard: string) => {
    for (const l of layers) {
      const m = l.meta ?? {};
      if (m.brand_asset_id || m.color_token_id || m.font_token_id || m.semantic_role) {
        out.push({ artboard, object_id: l.id, name: l.name, ...(m.brand_asset_id ? { brand_asset_id: m.brand_asset_id } : {}), ...(m.color_token_id ? { color_token_id: m.color_token_id } : {}), ...(m.font_token_id ? { font_token_id: m.font_token_id } : {}), ...(m.semantic_role ? { semantic_role: m.semantic_role } : {}) });
      }
      if (l.type === "group") walk(l.children, artboard);
    }
  };
  for (const a of doc.artboards) walk(a.layers, a.id);
  return out;
};

/**
 * After the files are written: hashes each one, binds the report to the primary file's exact bytes, says what was
 * and wasn't re-verified, and writes <document>.brand-report.json beside them. Proof of what was checked, not a badge.
 */
export async function writeBrandReport(env: BrandEnv, doc: Doc, gate: Gate, dir: string, format: string, files: Array<{ path: string; health?: unknown }>): Promise<{ path: string; summary: Record<string, unknown> }> {
  const hashed = [];
  for (const f of files) {
    const bytes = await readFile(f.path);
    hashed.push({ file: basename(f.path), sha256: sha256(bytes), bytes: bytes.length });
  }
  const primary = hashed[0];
  const report = await auditBrand(doc, env.loader, { phase: "post_export", integrity: gate.preflight.gesso.integrity, ...(gate.preflight.gesso.output_type ? { outputType: gate.preflight.gesso.output_type } : {}) });
  const psd = files.find((f) => extname(f.path).toLowerCase() === ".psd");
  const verification = [
    psd?.health
      ? "The PSD was reopened by Gesso's health check before it was written: its layer structure and its look match the document."
      : format === "psd"
        ? "The PSD's health check result wasn't available."
        : `The ${format.toUpperCase()} was rendered from the audited document revision; its pixels weren't parsed back for brand objects.`,
    "Brand bindings (brand_asset_id, color_token_id, font_token_id, semantic_role) aren't stored in exported files; they're listed under gesso.bindings here and kept in the .gesso document.",
    "Rendering in Photoshop or another external app wasn't verified.",
  ];
  const final: BrandReport & { gesso: Record<string, unknown> } = {
    ...report,
    artifact_sha256: primary?.sha256 ?? null,
    gesso: {
      ...report.gesso,
      label: gate.label,
      approved: gate.approved,
      ...(gate.acknowledgedBy ? { acknowledged_by: gate.acknowledgedBy } : {}),
      preflight: { outcome: gate.preflight.outcome, snapshot_sha256: gate.preflight.artifact_sha256 },
      format,
      files: hashed,
      verification,
      bindings: bindingsOf(doc),
      limitations: [...report.gesso.limitations.filter((l) => !l.startsWith("The audit reads the document")), ...verification.slice(1)],
    },
  };
  if (!primary) final.gesso.notes = [...report.gesso.notes, "No file was written, so this report isn't final."];
  const path = join(dir, `${doc.id}.brand-report.json`);
  await writeFile(path, JSON.stringify(final, null, 2));
  await log(env, doc.id, { event: "export", approved: gate.approved, label: gate.label, outcome: final.outcome, format, files: hashed, document_revision: doc.revision });
  return { path, summary: { label: gate.label, outcome: final.outcome, report: basename(path), artifact_sha256: final.artifact_sha256, counts: report.gesso.counts } };
}
