import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseBrandPackage, SUPPORTED_CHECKS, type BrandPackage } from "@gesso/core";
import { evaluate, type Artwork, type Phase } from "../src/blazon/evaluate.js";
import { loadBrandPackage } from "../src/blazon/package.js";
import { readZip, writeZip } from "../src/blazon/zip.js";

// The shared Blazon v1 conformance set, made by Blazon and copied unchanged (still zipped) into Gesso and
// Cuttlebone. Its manifest digest proves the copy is the same; then every case runs against Gesso's own reader and rule
// engine. Only what the set's README says to compare is compared.

const ZIP = fileURLToPath(new URL("./fixtures/blazon/blazon-conformance-1.0.0.zip", import.meta.url));
const MANIFEST_DIGEST = "143fa81c9f8940df0f39f507e1f0aef976563e499f32e5f8ac3ff0dcf49031c2";
const ROOT = "blazon-conformance/";

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const files = new Map(readZip(readFileSync(ZIP), { maxTotalBytes: 50 * 1024 * 1024, maxFiles: 2000, maxFileBytes: 10 * 1024 * 1024 }).entries.filter((e) => e.name.startsWith(ROOT)).map((e) => [e.name.slice(ROOT.length), e.bytes]));
const file = (path: string) => {
  const bytes = files.get(path);
  if (!bytes) throw new Error(`the conformance set has no ${path}`);
  return bytes;
};
const json = <T>(path: string): T => JSON.parse(file(path).toString("utf8")) as T;

type Expected = { rule_id: string; object_id?: string; status: string; exception_id?: string };
type EvaluateCase = { id: string; kind: "evaluate"; package: string; artwork: string; phase: Phase; assets: "verified" | "unavailable"; now: string; expect: { outcome: string; diagnostics: Expected[] } };
type ReadCase = { id: string; kind: "read"; input: string; expect: { accepted: boolean; brand_sha256?: string; assets?: "verified" | "unavailable"; unsupported?: string[]; code?: string } };
type RoundTripCase = { id: string; kind: "round_trip"; input: string; expect: { brand_sha256: string; ids: Record<string, string[]>; assets: Record<string, string> } };
type Case = EvaluateCase | ReadCase | RoundTripCase;
const { cases } = json<{ cases: Case[] }>("cases.json");

const load = (path: string) => (path.endsWith(".zip") ? loadBrandPackage({ zip: file(path) }) : loadBrandPackage({ json: file(path).toString("utf8") }));
const key = (d: Expected) => ({ rule_id: d.rule_id, object_id: d.object_id ?? null, status: d.status, exception_id: d.exception_id ?? null });

describe("Blazon conformance set 1.0.0", () => {
  it("is an unchanged copy: the manifest digest matches", () => {
    const manifest = json<{ files: Record<string, string> } | Record<string, unknown>>("manifest.json");
    const listed = [...files.keys()].filter((p) => p !== "manifest.json").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const lines = listed.map((p) => `${sha(file(p))}  ${p}\n`).join("");
    expect(sha(lines)).toBe(MANIFEST_DIGEST);
    expect(JSON.stringify(manifest)).toContain(MANIFEST_DIGEST);
  });

  it("has the 82 cases the README promises", () => {
    expect(cases).toHaveLength(82);
    expect(cases.filter((c) => c.kind === "evaluate")).toHaveLength(50);
    expect(cases.filter((c) => c.kind === "read")).toHaveLength(31);
    expect(cases.filter((c) => c.kind === "round_trip")).toHaveLength(1);
  });

  for (const c of cases.filter((x): x is EvaluateCase => x.kind === "evaluate")) {
    it(`evaluate: ${c.id}`, () => {
      const parsed = parseBrandPackage(file(c.package).toString("utf8"));
      if (!parsed.ok) throw new Error(`${c.package} didn't parse: ${JSON.stringify(parsed.errors)}`);
      const result = evaluate(parsed.package, json<Artwork>(c.artwork), { phase: c.phase, assets: c.assets, now: new Date(c.now) });
      expect({ outcome: result.outcome, diagnostics: result.diagnostics.map(key) }).toEqual({ outcome: c.expect.outcome, diagnostics: c.expect.diagnostics.map(key) });
    });
  }

  for (const c of cases.filter((x): x is ReadCase => x.kind === "read")) {
    it(`read: ${c.id}`, async () => {
      const loaded = await load(c.input);
      // Only acceptance must agree; error codes are each consumer's own.
      expect({ accepted: loaded.ok, errors: loaded.ok ? [] : loaded.errors.map((e) => e.code) }).toMatchObject({ accepted: c.expect.accepted });
      if (!loaded.ok) return;
      if (c.expect.brand_sha256) expect(loaded.brandSha256).toBe(c.expect.brand_sha256);
      if (c.expect.assets) expect(loaded.source === "zip" && loaded.assets.length === loaded.package.assets.length ? "verified" : "unavailable").toBe(c.expect.assets);
      if (c.expect.unsupported) expect(loaded.package.rules.filter((r) => !(SUPPORTED_CHECKS as readonly string[]).includes(r.check)).map((r) => r.id)).toEqual(c.expect.unsupported);
    });
  }

  for (const c of cases.filter((x): x is RoundTripCase => x.kind === "round_trip")) {
    it(`round trip: ${c.id}`, async () => {
      const first = await load(c.input);
      if (!first.ok) throw new Error(JSON.stringify(first.errors));
      const rewritten = writeZip([{ name: "brand.json", bytes: first.brandJson }, ...first.assets.map((a) => ({ name: a.path, bytes: a.bytes }))]);
      const again = await loadBrandPackage({ zip: rewritten });
      if (!again.ok) throw new Error(JSON.stringify(again.errors));
      expect(again.brandSha256).toBe(c.expect.brand_sha256);
      expect(again.brandJson.equals(first.brandJson)).toBe(true);
      const ids = (p: BrandPackage) => ({ assets: p.assets.map((a) => a.id), colors: p.colors.map((x) => x.id), fonts: p.fonts.map((x) => x.id), rules: p.rules.map((x) => x.id) });
      expect(ids(again.package)).toEqual(c.expect.ids);
      expect(Object.fromEntries(again.assets.map((a) => [a.path, a.sha256]))).toEqual(c.expect.assets);
    });
  }
});
