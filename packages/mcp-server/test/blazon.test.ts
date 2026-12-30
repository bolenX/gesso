import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { parseBrandPackage, type Doc, type Layer } from "@gesso/core";
import { createServer } from "../src/index.js";
import { contrastRatio, matchScope, type BrandReport } from "../src/blazon/audit.js";
import { loadBrandPackage, svgProblem } from "../src/blazon/package.js";
import { readZip, writeZip } from "../src/blazon/zip.js";

// Blazon brand governance: the shared conformance fixture, package and archive safety, the audit's diagnostics on a
// two-artboard design, fixes through ordinary edits and undo, the export gate and its report, and revision upgrades.

// Blazon's shared conformance set, kept zipped exactly as Blazon published it; the demo package is read from inside it.
const SHARED = fileURLToPath(new URL("./fixtures/blazon/blazon-conformance-1.0.0.zip", import.meta.url));
const DEMO = "blazon-conformance/archives/burgrab-demo-r1.blazon.zip";
const demoZip = readZip(readFileSync(SHARED), { maxTotalBytes: 50 * 1024 * 1024, maxFiles: 2000, maxFileBytes: 10 * 1024 * 1024 }).entries.find((e) => e.name === DEMO)!.bytes;
const demoFiles = new Map(readZip(demoZip).entries.map((e) => [e.name, e.bytes]));
const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const fonts = existsSync(SANS);

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const fixtureFile = (name: string) => demoFiles.get(name)!;
const LOGOS = ["logo-mono.svg", "logo-primary.svg", "logo-reversed.svg"];
type Brand = Record<string, unknown> & { assets: Array<Record<string, unknown>>; rules: Array<Record<string, unknown>>; fonts: Array<Record<string, unknown>>; exceptions: Array<Record<string, unknown>> };
const baseBrand = (): Brand => JSON.parse(fixtureFile("brand.json").toString("utf8"));

/** The fixture as a .blazon.zip, optionally with brand.json changed and extra entries. */
function blazonZip(change?: (b: Brand) => void, extra: Array<{ name: string; bytes: Uint8Array; mode?: number }> = []): Buffer {
  let json = fixtureFile("brand.json");
  if (change) {
    const b = baseBrand();
    change(b);
    json = Buffer.from(JSON.stringify(b, null, 2));
  }
  return writeZip([{ name: "brand.json", bytes: json }, ...LOGOS.map((n) => ({ name: `assets/${n}`, bytes: fixtureFile(`assets/${n}`) })), ...extra]);
}

async function connect() {
  const baseDir = await mkdtemp(join(tmpdir(), "gesso-blazon-"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ baseDir, author: "test" }).connect(b);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(a);
  type Result = { isError?: boolean; content: Array<{ type: string; text?: string }> };
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;
  const ok = async (name: string, args: Record<string, unknown>) => {
    const r = await call(name, args);
    if (r.isError) throw new Error(`${name}: ${r.content[0]?.text}`);
    return r;
  };
  const data = async (name: string, args: Record<string, unknown>) => JSON.parse((await ok(name, args)).content.at(-1)!.text!);
  const writePackage = async (name: string, bytes: Uint8Array) => {
    await writeFile(join(baseDir, name), bytes);
    return name;
  };
  return { baseDir, call, ok, data, writePackage };
}

const text = (id: string, content: string, frame: { x: number; y: number; w: number; h: number }, extra: Partial<Layer> = {}): Layer =>
  ({ id, name: id, type: "text", content, frame, style: { font: "DejaVu Sans", size: 40, fill: "#290C07" }, ...extra }) as Layer;

/** A two-artboard poster/social design: primary logo on light (stretched 10%), wrong primary logo on dark, a body font mismatch. */
function design(): Doc {
  return {
    id: "launch",
    revision: 0,
    assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } },
    artboards: [
      {
        id: "poster-light",
        name: "Poster on light",
        frame: { x: 0, y: 0, w: 1080, h: 1350 },
        preset: "instagram-portrait",
        background: "#FFFFFF",
        layers: [
          text("headline", "Grab it hot", { x: 80, y: 700, w: 900, h: 120 }, { meta: { semantic_role: "display" } } as Partial<Layer>),
          text("body-copy", "Fresh every day", { x: 80, y: 900, w: 900, h: 60 }, { meta: { semantic_role: "body" } } as Partial<Layer>),
        ],
      },
      {
        id: "social-dark",
        name: "Social on dark",
        frame: { x: 1180, y: 0, w: 1080, h: 1080 },
        preset: "instagram-square",
        background: "#290C07",
        layers: [],
      },
    ],
  };
}

/** Logos go in after import, since they use the verified brand assets. */
const logoOps = [
  // Fill-fitted 360×240 shows the 180×100 artwork at 324×200: 1.62 against 1.8, 10% off.
  { op: "insert", into: "#poster-light", layer: { id: "logo-main", name: "Logo", type: "image", asset: "brand-logo-primary", fit: "fill", frame: { x: 80, y: 80, w: 360, h: 240 }, meta: { role: "logo", brand_asset_id: "logo-primary" } } },
  // Correct proportions, but the primary variant on a dark background.
  { op: "insert", into: "#social-dark", layer: { id: "logo-dark", name: "Logo", type: "image", asset: "brand-logo-primary", fit: "contain", frame: { x: 360, y: 400, w: 360, h: 216 }, meta: { role: "logo", brand_asset_id: "logo-primary" } } },
];

const failing = (r: BrandReport) => r.diagnostics.filter((d) => d.status === "fail").map((d) => `${d.rule_id}@${d.object_id}`).sort();
const validate = async (data: Awaited<ReturnType<typeof connect>>["data"], doc = "launch", extra: Record<string, unknown> = {}) => (await data("brand_validate", { doc, ...extra })) as BrandReport;

describe("Blazon shared demo package", () => {
  it("uses the shared demo package unchanged", () => {
    expect(sha(fixtureFile("brand.json"))).toBe("f787d1078e00db5ad4d942678ee7e532467fae4d621c50549a68b8ba4c60f050");
    for (const asset of baseBrand().assets) expect(sha(fixtureFile(asset.path as string))).toBe(asset.sha256);
  });

  it("parses as a valid v1 package and verifies every asset, padding excluded", async () => {
    const loaded = await loadBrandPackage({ zip: blazonZip() });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.assets.map((a) => [a.id, a.trim?.w, a.trim?.h, a.trim?.width])).toEqual([
      ["logo-primary", 180, 100, 200],
      // The shared reversed and mono marks are cropped to the artwork; the primary keeps 10 px of padding.
      ["logo-reversed", 180, 100, 180],
      ["logo-mono", 180, 100, 180],
    ]);
    expect(loaded.warnings).toEqual([]);
  });
});

describe("brand package checks", () => {
  const parse = (change: (b: Brand) => void) => {
    const b = baseBrand();
    change(b);
    return parseBrandPackage(JSON.stringify(b));
  };
  const codes = (r: ReturnType<typeof parse>) => (r.ok ? [] : r.errors.map((e) => e.code));

  it("rejects unknown versions with a migration message, never reinterpreting them", () => {
    const major = parse((b) => (b.schema_version = "2.0.0"));
    expect(codes(major)).toEqual(["unsupported_version"]);
    expect(!major.ok && major.errors[0]!.message).toMatch(/newer Gesso|export the package/);
    expect(codes(parse((b) => (b.schema_version = "1.1.0")))).toEqual(["unsupported_version"]);
    expect(codes(parse((b) => (b.schema_version = "1.0.1")))).toEqual(["unsupported_version"]);
  });

  it("rejects duplicate ids, bad dates, unsafe paths, broken references and missing approval", () => {
    expect(codes(parse((b) => b.assets.push({ ...b.assets[0]! })))).toContain("duplicate_id");
    expect(codes(parse((b) => ((b.approval as Record<string, string>).approved_at = "2026-02-31T00:00:00Z")))).toEqual(["invalid_date"]);
    expect(codes(parse((b) => (b.assets[0]!.path = "assets/../../etc/passwd")))).toEqual(["unsafe_path"]);
    expect(codes(parse((b) => (b.assets[0]!.path = "/abs/logo.svg")))).toEqual(["unsafe_path"]);
    expect(codes(parse((b) => ((b.rules[0]!.params as Record<string, unknown>).allowed_asset_ids = ["logo-gold"])))).toEqual(["invalid_reference"]);
    expect(codes(parse((b) => (b.approval = null)))).toEqual(["invalid_schema"]);
    expect(codes(parse((b) => ((b.rules[0]!.scope as Record<string, unknown>).media = [])))).toEqual(["invalid_schema"]);
    expect(codes(parse((b) => b.exceptions.push({ id: "x", rule_id: "nope", artifact_id: "a", reason: "", approved_by: "D", approved_at: "2026-12-30T00:00:00Z" })))).toEqual(["invalid_reference"]);
  });

  it("accepts a draft without approval, and an unknown check only as a warning", () => {
    expect(parse((b) => ((b.status = "draft"), (b.approval = null))).ok).toBe(true);
    const r = parse((b) => b.rules.push({ id: "logo.glow", enabled: true, severity: "error", check: "logo_glow", scope: {}, params: {}, message: "" }));
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toEqual(["unsupported_check"]);
  });

  it("refuses unsafe archives before anything is read", async () => {
    const refused = async (zip: Buffer) => {
      const r = await loadBrandPackage({ zip });
      return r.ok ? "accepted" : r.errors[0]!.code;
    };
    const tiny = Buffer.from("x");
    expect(await refused(blazonZip(undefined, [{ name: "../evil.txt", bytes: tiny }]))).toBe("unsafe_archive");
    expect(await refused(blazonZip(undefined, [{ name: "/etc/evil", bytes: tiny }]))).toBe("unsafe_archive");
    expect(await refused(blazonZip(undefined, [{ name: "assets/link.svg", bytes: Buffer.from("/etc/passwd"), mode: 0o120777 }]))).toBe("unsafe_archive");
    expect(await refused(blazonZip(undefined, [{ name: "assets/LOGO-PRIMARY.svg", bytes: tiny }, { name: "assets/logo-primary.SVG", bytes: tiny }]))).toBe("unsafe_archive");
    expect(await refused(blazonZip(undefined, [{ name: "assets/run.sh", bytes: tiny }]))).toBe("unsafe_archive");
    // Anything brand.json doesn't name is refused, system files and stray assets included.
    expect(await refused(blazonZip(undefined, [{ name: "__MACOSX/._brand.json", bytes: tiny }]))).toBe("unlisted_file");
    expect(await refused(blazonZip(undefined, [{ name: ".DS_Store", bytes: tiny }]))).toBe("unlisted_file");
    expect(await refused(blazonZip(undefined, [{ name: "assets/extra.svg", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') }]))).toBe("unlisted_file");
    expect(() => readZip(blazonZip(), { maxFiles: 2, maxFileBytes: 1e6, maxTotalBytes: 1e7 })).toThrow(/limit is 2/);
    expect(() => readZip(blazonZip(), { maxFiles: 50, maxFileBytes: 100, maxTotalBytes: 1e7 })).toThrow(/limit is 100 a file/);
    expect(await refused(Buffer.from("not a zip at all, just text"))).toBe("unsafe_archive");
  });

  it("refuses missing assets, digest mismatches, wrong types and unsafe SVG", async () => {
    const r = async (zip: Buffer) => {
      const out = await loadBrandPackage({ zip });
      return out.ok ? "accepted" : out.errors.map((e) => e.code).join(",");
    };
    const without = writeZip([{ name: "brand.json", bytes: fixtureFile("brand.json") }, { name: "assets/logo-primary.svg", bytes: fixtureFile("assets/logo-primary.svg") }]);
    expect(await r(without)).toBe("missing_asset,missing_asset");
    const tampered = writeZip([{ name: "brand.json", bytes: fixtureFile("brand.json") }, ...LOGOS.map((n) => ({ name: `assets/${n}`, bytes: Buffer.concat([fixtureFile(`assets/${n}`), n === "logo-mono.svg" ? Buffer.from(" ") : Buffer.alloc(0)]) }))]);
    expect(await r(tampered)).toBe("digest_mismatch");
    const evil = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10"/></svg>');
    const scripted = blazonZip((b) => b.assets.push({ id: "icon", kind: "icon", path: "assets/icon.svg", mime: "image/svg+xml", sha256: sha(evil) }), [{ name: "assets/icon.svg", bytes: evil }]);
    expect(await r(scripted)).toBe("unsafe_svg");
    const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: "#000" } }).png().toBuffer();
    const lying = blazonZip((b) => b.assets.push({ id: "photo", kind: "image", path: "assets/photo.jpg", mime: "image/jpeg", sha256: sha(png) }), [{ name: "assets/photo.jpg", bytes: png }]);
    expect(await r(lying)).toBe("invalid_content");
    expect(svgProblem('<svg><image href="https://example.com/x.png"/></svg>')).toMatch(/outside the file/);
    expect(svgProblem('<!DOCTYPE svg [<!ENTITY x "y">]><svg/>')).toMatch(/DOCTYPE/);
    expect(svgProblem('<svg><rect onclick="x()"/></svg>')).toMatch(/event-handler/);
  });
});

describe("rule semantics", () => {
  it("matches scope with AND across fields and OR within, and unknown input as review", () => {
    const scope = { media: ["screen" as const, "video" as const], backgrounds: ["light" as const] };
    expect(matchScope(scope, { media: "screen", background: "light", output_type: undefined }).match).toBe("yes");
    expect(matchScope(scope, { media: "print", background: "light", output_type: undefined }).match).toBe("no");
    expect(matchScope(scope, { media: "screen", background: "dark", output_type: undefined }).match).toBe("no");
    expect(matchScope(scope, { media: undefined, background: "light", output_type: undefined })).toEqual({ match: "unknown", unknown: ["media"] });
    expect(matchScope(scope, { media: "screen", background: "unknown", output_type: undefined }).match).toBe("unknown");
    expect(matchScope({}, { media: undefined, background: undefined, output_type: undefined }).match).toBe("yes");
  });

  it("computes WCAG contrast in linear light", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
  });
});

describe.skipIf(!fonts)("brand governance in the server", () => {
  async function governed(change?: (b: Brand) => void) {
    const s = await connect();
    await s.ok("canvas_create", { doc: design() });
    const path = await s.writePackage("burgrab-demo-r1.blazon.zip", blazonZip(change));
    const imported = await s.data("brand_import", { doc: "launch", path });
    await s.ok("canvas_patch", { doc: "launch", baseRevision: imported.revision, ops: logoOps });
    return s;
  }

  it("leaves documents without a package exactly as before", async () => {
    const s = await connect();
    await s.ok("canvas_create", { doc: design() });
    const report = await validate(s.data);
    expect(report.outcome).toBe("not_governed");
    expect(report.diagnostics).toEqual([]);
    const out = await s.data("canvas_export", { doc: "launch", outDir: "out", format: "png" });
    expect(out.brand).toEqual({ governed: false });
    expect(existsSync(join(s.baseDir, "out", "launch.brand-report.json"))).toBe(false);
    const refused = await s.call("canvas_export", { doc: "launch", outDir: "out2", format: "png", brand_approval: true });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/no brand package/);
  });

  it("imports a package without changing anything when it's invalid", async () => {
    const s = await connect();
    await s.ok("canvas_create", { doc: design() });
    const path = await s.writePackage("bad.blazon.zip", blazonZip(undefined, [{ name: "../escape.svg", bytes: Buffer.from("x") }]));
    const r = await s.call("brand_import", { doc: "launch", path });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/refused.*unsafe_archive/s);
    expect(r.content[0]!.text).toContain('"errors"');
    const list = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!);
    expect(list[0].revision).toBe(0);
    expect((await s.call("brand_import", { doc: "launch", path: "https://example.com/x.blazon.zip" })).content[0]!.text).toMatch(/never downloaded/);
  });

  it("gives the agent structured choices: logos by variant, tokens, rules", async () => {
    const s = await governed();
    const ctx = await s.data("brand_context", { doc: "launch" });
    expect(ctx).toMatchObject({ governed: true, brand_id: "burgrab-demo", revision: 1, status: "approved", import_status: "verified", integrity: "verified" });
    expect(ctx.brand_sha256).toBe(sha(fixtureFile("brand.json")));
    expect(ctx.logos.map((l: { id: string; variant: string; doc_asset: string }) => [l.id, l.variant, l.doc_asset])).toEqual([
      ["logo-primary", "primary", "brand-logo-primary"],
      ["logo-reversed", "reversed", "brand-logo-reversed"],
      ["logo-mono", "monochrome", "brand-logo-mono"],
    ]);
    expect(ctx.logos[0].insert).toMatchObject({ asset: "brand-logo-primary", fit: "contain", frame: { w: 200, h: 120 }, meta: { brand_asset_id: "logo-primary" } });
    expect(ctx.fonts.map((f: { id: string }) => f.id)).toEqual(["display", "body"]);
  });

  it("targets the right objects: stretched logo, wrong variant on dark, body font mismatch; same snapshot, same diagnostics", async () => {
    const s = await governed();
    const report = await validate(s.data);
    expect(report.outcome).toBe("blocked");
    expect(report.consumer).toBe("gesso");
    expect(report.brand_sha256).toBe(sha(fixtureFile("brand.json")));
    expect(failing(report)).toEqual(["font.body@body-copy", "logo.aspect@logo-main", "logo.variant.dark@logo-dark"]);
    const aspect = report.diagnostics.find((d) => d.rule_id === "logo.aspect" && d.object_id === "logo-main")!;
    expect(aspect.observed).toMatchObject({ aspect_ratio: 1.62, relative_error: 0.1 });
    expect(aspect.location).toMatchObject({ artboard_id: "poster-light" });
    const variant = report.diagnostics.find((d) => d.rule_id === "logo.variant.dark")!;
    expect(variant.observed).toMatchObject({ asset_id: "logo-primary", background: "dark" });
    expect(variant.expected).toEqual({ allowed_asset_ids: ["logo-reversed"] });
    expect(variant.suggested_fix).toMatch(/logo-reversed/);
    // The light rule doesn't apply on dark, and vice versa.
    expect(report.diagnostics.find((d) => d.rule_id === "logo.variant.light" && d.object_id === "logo-dark")).toBeUndefined();
    expect(report.diagnostics.find((d) => d.rule_id === "logo.variant.light" && d.object_id === "logo-main")!.status).toBe("pass");
    // Print-only rules are not applicable to these screen artboards.
    expect(report.diagnostics.find((d) => d.rule_id === "logo.variant.production")!.status).toBe("not_applicable");
    expect(report.diagnostics.find((d) => d.rule_id === "photo.voice")!.status).toBe("review");
    const again = await validate(s.data);
    expect(again.diagnostics).toEqual(report.diagnostics);
    expect(again.artifact_sha256).toBe(report.artifact_sha256);
    // Sorted by rule id, then object id.
    const keys = report.diagnostics.map((d) => `${d.rule_id} ${d.object_id ?? ""}`);
    expect(keys).toEqual([...keys].sort());
  });

  it("fixes through ordinary edits only when asked, and undo brings the issues back", async () => {
    const s = await governed();
    const report = await validate(s.data);
    const fixes = report.gesso.fixes.filter((f) => f.rule_id !== "font.body");
    expect(fixes.map((f) => `${f.rule_id}@${f.object_id}`)).toEqual(["logo.aspect@logo-main", "logo.variant.dark@logo-dark"]);
    const before = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!)[0].revision;
    await s.ok("canvas_patch", { doc: "launch", baseRevision: before, ops: fixes.flatMap((f) => f.ops) });
    const fixed = await validate(s.data);
    expect(failing(fixed)).toEqual(["font.body@body-copy"]);
    const [{ layer: dark }] = (await s.data("canvas_get", { doc: "launch", selectors: ["#logo-dark"] })) as Array<{ layer: Layer }>;
    expect(dark).toMatchObject({ asset: "brand-logo-reversed", frame: { x: 360, y: 400, w: 360, h: 216 }, meta: { brand_asset_id: "logo-reversed" } });
    await s.ok("canvas_history", { doc: "launch", revertTo: before });
    expect(failing(await validate(s.data))).toEqual(["font.body@body-copy", "logo.aspect@logo-main", "logo.variant.dark@logo-dark"]);
  });

  it("finds distortion from a nested group's skew, and excludes transparent padding", async () => {
    const s = await governed();
    const revision = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!)[0].revision;
    await s.ok("canvas_patch", {
      doc: "launch",
      baseRevision: revision,
      ops: [
        { op: "remove", target: "#logo-main" },
        {
          op: "insert",
          into: "#poster-light",
          layer: {
            id: "lockup",
            name: "Lockup",
            type: "group",
            frame: { x: 0, y: 0, w: 1080, h: 1350 },
            children: [{ id: "inner", name: "Inner", type: "group", skew: [12, 0], frame: { x: 80, y: 80, w: 400, h: 240 }, children: [{ id: "logo-skewed", name: "Logo", type: "image", asset: "brand-logo-primary", fit: "fill", frame: { x: 80, y: 80, w: 200, h: 120 }, meta: { brand_asset_id: "logo-primary" } }] }],
          },
        },
        // The padded primary file at its own 200×120 size: the artwork inside is exactly 1.8.
        { op: "insert", into: "#poster-light", layer: { id: "logo-padded", name: "Logo", type: "image", asset: "brand-logo-primary", fit: "fill", frame: { x: 700, y: 80, w: 200, h: 120 }, meta: { brand_asset_id: "logo-primary" } } },
      ],
    });
    const report = await validate(s.data);
    const skewed = report.diagnostics.find((d) => d.rule_id === "logo.aspect" && d.object_id === "logo-skewed")!;
    expect(skewed.status).toBe("fail");
    expect(skewed.suggested_fix).toMatch(/group "inner"/);
    expect(skewed.observed).toHaveProperty("shear");
    expect(report.diagnostics.find((d) => d.rule_id === "logo.aspect" && d.object_id === "logo-padded")).toMatchObject({ status: "pass", observed: { aspect_ratio: 1.8, relative_error: 0 } });
  });

  it("asks for review on untagged raster logos and missing fonts, never passing them", async () => {
    const s = await governed();
    const png = await sharp({ create: { width: 180, height: 100, channels: 4, background: "#CB210B" } }).png().toBuffer();
    await writeFile(join(s.baseDir, "old-logo.png"), png);
    await s.ok("asset_import", { doc: "launch", id: "old-logo", source: "old-logo.png" });
    const revision = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!)[0].revision;
    await s.ok("canvas_patch", {
      doc: "launch",
      baseRevision: revision,
      ops: [
        { op: "insert", into: "#poster-light", layer: { id: "flat-logo", name: "Imported logo", type: "image", asset: "old-logo", fit: "fill", frame: { x: 700, y: 1100, w: 180, h: 100 }, meta: { role: "logo" } } },
        { op: "insert", into: "#poster-light", layer: text("rubik-body", "Order now", { x: 80, y: 1000, w: 600, h: 60 }, { style: { font: "Rubik", size: 40, fill: "#290C07" }, meta: { semantic_role: "body" } } as Partial<Layer>) },
      ],
    });
    const report = await validate(s.data);
    const flat = report.diagnostics.filter((d) => d.object_id === "flat-logo" && d.rule_id.startsWith("logo.variant"));
    expect(flat.map((d) => [d.rule_id, d.status])).toEqual([["logo.variant.light", "review"]]);
    expect(flat[0]!.observed).toMatchObject({ asset_id: null });
    expect(report.diagnostics.find((d) => d.rule_id === "logo.aspect" && d.object_id === "flat-logo")!.status).toBe("review");
    const rubik = report.diagnostics.find((d) => d.rule_id === "font.body" && d.object_id === "rubik-body")!;
    expect(rubik.status).toBe("review");
    // A missing font draws in a substitute, which the shared evidence calls substituted.
    expect(rubik.observed).toMatchObject({ fonts: [{ family: "Rubik", substituted: true }] });
  });

  it("measures print size only when the physical size is known", async () => {
    const s = await connect();
    const doc = design();
    doc.artboards = [
      { id: "a4", name: "A4", frame: { x: 0, y: 0, w: 2480, h: 3508 }, preset: "a4", background: "#FFFFFF", layers: [] },
      { id: "flyer", name: "Flyer", frame: { x: 2600, y: 0, w: 2000, h: 3000 }, background: "#FFFFFF", brand_scope: { media: "print" }, layers: [] },
    ];
    await s.ok("canvas_create", { doc });
    // The shared demo has no print size rule, so this test adds one.
    const withPrint = blazonZip((b) => b.rules.push({ id: "logo.min.print", enabled: true, severity: "warning", check: "logo_min_size", scope: { media: ["print", "fabrication"] }, params: { min_width_mm: 25 }, message: "Keep the printed logo at least 25 mm wide." }));
    const imported = await s.data("brand_import", { doc: "launch", path: await s.writePackage("p.blazon.zip", withPrint) });
    const logo = (id: string, board: string) => ({ op: "insert", into: `#${board}`, layer: { id, name: id, type: "image", asset: "brand-logo-mono", fit: "contain", frame: { x: 200, y: 200, w: 200, h: 120 }, meta: { brand_asset_id: "logo-mono" } } });
    await s.ok("canvas_patch", { doc: "launch", baseRevision: imported.revision, ops: [logo("a4-logo", "a4"), logo("flyer-logo", "flyer")] });
    const report = await validate(s.data);
    // The unpadded mono mark fills the 200 px width: at 300 dpi that's 16.933 mm, under 25 mm.
    expect(report.diagnostics.find((d) => d.rule_id === "logo.min.print" && d.object_id === "a4-logo")).toMatchObject({ status: "fail", observed: { width_mm: 16.933 } });
    expect(report.diagnostics.find((d) => d.rule_id === "logo.min.print" && d.object_id === "flyer-logo")).toMatchObject({ status: "review", observed: { physical_size: "unknown" } });
    expect(report.diagnostics.find((d) => d.rule_id === "logo.variant.production" && d.object_id === "flyer-logo")!.status).toBe("pass");
    expect(report.gesso.notes.join(" ")).toMatch(/"a4" is treated as print/);
  });

  it("never bypasses a template lock to apply a fix", async () => {
    const s = await connect();
    const doc = design();
    doc.artboards[0]!.card = "poster";
    doc.template = { name: "launch-kit", profile: { name: "launch-kit", fonts: {}, colors: {}, cards: { poster: { artboard: "poster-light", slots: { logo: { layer: "logo-main", kind: "photo", locked: true, frame: { x: 80, y: 80, w: 360, h: 240 } } } } } } };
    await s.ok("canvas_create", { doc });
    const imported = await s.data("brand_import", { doc: "launch", path: await s.writePackage("p.blazon.zip", blazonZip()) });
    const ops = structuredClone(logoOps);
    (ops[0]!.layer.meta as Record<string, unknown>).slot = "logo";
    await s.ok("canvas_patch", { doc: "launch", baseRevision: imported.revision, ops });
    const report = await validate(s.data);
    const fix = report.gesso.fixes.find((f) => f.rule_id === "logo.aspect")!;
    const head = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!)[0].revision;
    const refused = await s.call("canvas_patch", { doc: "launch", baseRevision: head, ops: fix.ops });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/slot of the template "launch-kit", which locks it/);
    expect(failing(await validate(s.data))).toContain("logo.aspect@logo-main");
  });

  it("checks contrast on flat colours, and colour roles with ready fixes", async () => {
    // The shared demo has no colour role rule, so this test adds one.
    const s = await governed((b) => b.rules.push({ id: "color.primary", enabled: true, severity: "warning", check: "color_role", scope: {}, params: { role: "primary", allowed_color_ids: ["grab-red"] }, message: "Primary accents use Grab Red." }));
    const revision = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!)[0].revision;
    await s.ok("canvas_patch", {
      doc: "launch",
      baseRevision: revision,
      ops: [
        { op: "insert", into: "#poster-light", layer: text("grey-note", "Terms apply", { x: 80, y: 1200, w: 600, h: 60 }, { style: { font: "DejaVu Sans", size: 30, fill: "#777777" }, meta: { semantic_role: "legal" } } as Partial<Layer>) },
        { op: "insert", into: "#poster-light", layer: { id: "badge", name: "Badge", type: "shape", shape: { kind: "rect" }, fill: "#CC2200", frame: { x: 800, y: 1150, w: 200, h: 100 }, meta: { color_token_id: "grab-red" } } },
      ],
    });
    const report = await validate(s.data);
    expect(report.diagnostics.find((d) => d.rule_id === "text.contrast" && d.object_id === "grey-note")).toMatchObject({ status: "fail", observed: { foreground: "#777777", background: "#FFFFFF" } });
    expect(report.diagnostics.find((d) => d.rule_id === "text.contrast" && d.object_id === "headline")!.status).toBe("pass");
    expect(report.diagnostics.find((d) => d.rule_id === "color.primary" && d.object_id === "badge")).toMatchObject({ status: "fail", observed: { hex: "#CC2200", nearest: "grab-red" } });
    expect(report.gesso.fixes.find((f) => f.object_id === "badge")!.ops[0]).toEqual({ op: "set", target: "#badge", path: "fill", value: "#CB210B" });
  });

  it("blocks approved export on errors, keeps drafts, and binds the report to the exported bytes", async () => {
    const s = await governed();
    const blocked = await s.call("canvas_export", { doc: "launch", outDir: "approved", format: "png", brand_approval: true });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]!.text).toMatch(/Not exported as brand-approved: the brand audit is blocked/);
    expect(existsSync(join(s.baseDir, "approved"))).toBe(false);

    const draft = await s.data("canvas_export", { doc: "launch", outDir: "draft", format: "png" });
    expect(draft.brand).toMatchObject({ label: "draft: not brand-approved", outcome: "blocked", report: "launch.brand-report.json" });
    const report = JSON.parse(await readFile(join(s.baseDir, "draft", "launch.brand-report.json"), "utf8"));
    expect(report).toMatchObject({ phase: "post_export", consumer: "gesso", outcome: "blocked", gesso: { approved: false } });
    const first = await readFile(join(s.baseDir, "draft", "poster-light.png"));
    expect(report.artifact_sha256).toBe(sha(first));
    expect(report.gesso.files.map((f: { file: string }) => f.file)).toEqual(["poster-light.png", "social-dark.png"]);
    expect(report.gesso.bindings.map((b: { object_id: string }) => b.object_id)).toEqual(expect.arrayContaining(["logo-main", "logo-dark", "body-copy"]));
    expect(report.gesso.verification.join(" ")).toMatch(/external app wasn't verified/);
    // No private paths in the report.
    expect(JSON.stringify(report)).not.toContain(s.baseDir);
  });

  it("needs a named acknowledgement when the audit only needs review", async () => {
    const s = await governed();
    const report = await validate(s.data);
    const revision = JSON.parse((await s.ok("canvas_list", {})).content[0]!.text!)[0].revision;
    // Fix every error; the body font stays a warning.
    await s.ok("canvas_patch", { doc: "launch", baseRevision: revision, ops: report.gesso.fixes.filter((f) => f.rule_id.startsWith("logo")).flatMap((f) => f.ops) });
    expect((await validate(s.data)).outcome).toBe("review");
    const refused = await s.call("canvas_export", { doc: "launch", outDir: "a", format: "png", brand_approval: true });
    expect(refused.content[0]!.text).toMatch(/needs review/);
    const out = await s.data("canvas_export", { doc: "launch", outDir: "a", format: "png", brand_approval: true, brand_acknowledged_by: "Demo designer" });
    expect(out.brand.label).toBe("brand-approved with review acknowledged by Demo designer");
    const saved = JSON.parse(await readFile(join(s.baseDir, "a", "launch.brand-report.json"), "utf8"));
    expect(saved.gesso).toMatchObject({ approved: true, acknowledged_by: "Demo designer" });
  });

  it("writes a PSD that passes Gesso's reopen check, with the report beside it", async () => {
    const s = await governed();
    const out = await s.data("canvas_export", { doc: "launch", outDir: "psd", format: "psd", images: false });
    const report = JSON.parse(await readFile(join(s.baseDir, "psd", "launch.brand-report.json"), "utf8"));
    expect(out.files[0].health).toBeDefined();
    expect(report.artifact_sha256).toBe(sha(await readFile(join(s.baseDir, "psd", "launch.psd"))));
    expect(report.gesso.verification[0]).toMatch(/reopened by Gesso's health check/);
  }, 60_000);

  it("records scoped exceptions without erasing the diagnostic, and ignores expired ones", async () => {
    const s = await connect();
    await s.ok("canvas_create", { doc: design() });
    const exception = (expires: string) => (b: Brand) => b.exceptions.push({ id: "wide-logo", rule_id: "logo.aspect", artifact_id: "launch", object_id: "logo-main", reason: "Approved wide lockup for this launch", approved_by: "Demo designer", approved_at: "2026-12-30T00:00:00Z", expires_at: expires });
    const imported = await s.data("brand_import", { doc: "launch", path: await s.writePackage("x.blazon.zip", blazonZip(exception("2099-01-01T00:00:00Z"))) });
    await s.ok("canvas_patch", { doc: "launch", baseRevision: imported.revision, ops: logoOps });
    const report = await validate(s.data);
    expect(report.diagnostics.find((d) => d.rule_id === "logo.aspect" && d.object_id === "logo-main")).toMatchObject({ status: "exception", exception_id: "wide-logo", severity: "error" });
    await s.ok("brand_import", { doc: "launch", path: await s.writePackage("y.blazon.zip", blazonZip(exception("2020-01-01T00:00:00Z"))), adopt: true });
    const expired = await validate(s.data);
    expect(expired.diagnostics.find((d) => d.rule_id === "logo.aspect" && d.object_id === "logo-main")!.status).toBe("fail");
    expect(expired.gesso.notes.join(" ")).toMatch(/"wide-logo".*expired/);
  });

  it("blocks approval for draft, retired, JSON-only and unsupported-check packages", async () => {
    const blockersFor = async (change: (b: Brand) => void, json = false) => {
      const s = await connect();
      await s.ok("canvas_create", { doc: design() });
      const zip = blazonZip(change);
      const args = json ? { json: readZip(zip).entries.find((e) => e.name === "brand.json")!.bytes.toString("utf8") } : { path: await s.writePackage("b.blazon.zip", zip) };
      await s.ok("brand_import", { doc: "launch", ...args });
      const r = await validate(s.data);
      return [r.outcome, r.gesso.blockers.join(" "), r.gesso.notes.join(" ")];
    };
    // In preview these give review at best, saying approved export will be blocked (the export gate blocks them).
    expect(await blockersFor((b) => ((b.status = "draft"), (b.approval = null)))).toEqual(["review", "", expect.stringMatching(/draft, not approved\. Approved export will be blocked/)]);
    expect(await blockersFor((b) => (b.status = "retired"))).toEqual(["review", "", expect.stringMatching(/retired/)]);
    expect(await blockersFor(() => {}, true)).toEqual(["review", "", expect.stringMatching(/plain brand\.json/)]);
    expect(await blockersFor((b) => b.rules.push({ id: "logo.glow", enabled: true, severity: "warning", check: "logo_glow", scope: {}, params: {}, message: "Glow." }))).toEqual(["blocked", expect.stringMatching(/logo\.glow/), expect.any(String)]);
  });

  it("previews a revision upgrade and adopts it only when asked; clearing keeps the audit trail", async () => {
    const s = await governed();
    const r2 = blazonZip((b) => {
      b.revision = 2;
      b.fonts[1] = { id: "body", family: "DejaVu Sans", style: "Book", role: "body", fallbacks: [] };
      (b.rules.find((r) => r.id === "logo.min")!.params as Record<string, unknown>).min_width_px = 400;
    });
    const path = await s.writePackage("burgrab-demo-r2.blazon.zip", r2);
    const diff = await s.data("brand_migration", { doc: "launch", path });
    expect(diff).toMatchObject({ from: { revision: 1 }, to: { revision: 2 }, direction: "upgrade", fonts: { changed: [{ id: "body" }] }, rules: { changed: [{ id: "logo.min" }] } });
    expect(diff.diagnostics.newly_failing_or_review.map((d: { rule_id: string; object_id: string }) => `${d.rule_id}@${d.object_id}`)).toEqual(expect.arrayContaining(["logo.min@logo-dark", "logo.min@logo-main"]));
    expect(diff.diagnostics.resolved.map((d: { rule_id: string; object_id: string }) => `${d.rule_id}@${d.object_id}`)).toContain("font.body@body-copy");
    expect((await s.data("brand_context", { doc: "launch" })).revision).toBe(1);
    const refused = await s.call("brand_import", { doc: "launch", path });
    expect(refused.content[0]!.text).toMatch(/revision 1 → 2.*adopt: true/s);
    await s.ok("brand_import", { doc: "launch", path, adopt: true });
    expect((await s.data("brand_context", { doc: "launch" })).revision).toBe(2);

    await s.ok("brand_clear", { doc: "launch" });
    expect((await validate(s.data)).outcome).toBe("not_governed");
    const trail = (await readFile(join(s.baseDir, ".gesso", "brand-audit", "launch.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l).event);
    expect(trail).toEqual(expect.arrayContaining(["import", "adopt", "clear"]));
    expect(trail.indexOf("clear")).toBe(trail.length - 1);
  });
});
