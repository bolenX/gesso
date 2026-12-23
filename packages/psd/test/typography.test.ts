import { existsSync } from "node:fs";
import type { Doc, Layer, TextLayer } from "@gesso/core";
import { renderArtboard, textFit } from "@gesso/render";
import { readPsd } from "ag-psd";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importPsd, writePsd } from "../src/index.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";

const text = (id: string, content: string, extra: object = {}, style: object = {}) => ({ id, name: id, type: "text", content, style: { font: "DejaVu Sans", size: 40, ...style }, box: { kind: "area", firstBaseline: "cap-height" }, frame: { x: 50, y: 50, w: 600, h: 400 }, ...extra });
const board = (...layers: object[]): Doc => ({
  id: "t",
  revision: 0,
  assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } },
  artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 800, h: 600 }, layers: layers as Layer[] }],
});
async function psd(doc: Doc) {
  const { bytes, warnings } = await writePsd(doc);
  const layers = readPsd(bytes, { useImageData: true }).children![0]!.children!;
  return { bytes, warnings, text: (id: string) => layers.find((l) => l.name === id)!.text!, layers };
}
const back = async (bytes: Uint8Array, id: string) => (await importPsd(bytes, { id: "b", assetDir: await mkdtemp(join(tmpdir(), "gesso-type-")), uriBase: "b" })).doc.artboards[0]!.layers.find((l) => l.name === id) as TextLayer;

describe.skipIf(!existsSync(SANS))("typography in a PSD", () => {
  it("writes kerning and ligatures, for a layer or part of it", async () => {
    const { warnings, text: at } = await psd(board(text("off", "AVA office", {}, { features: { kern: false, liga: false } }), text("part", "AVA office", { runs: [{ text: "AVA " }, { text: "office", features: { liga: false } }] })));
    expect(at("off").style).toMatchObject({ autoKerning: false, kerning: 0, ligatures: false });
    const runs = at("part").styleRuns!;
    const own = (i: number) => ({ ...at("part").style, ...runs[i]!.style });
    expect([own(0).ligatures ?? true, own(1).ligatures]).toEqual([true, false]);
    expect(warnings).toEqual([]);
  });

  it("names the features Photoshop has to be given by hand", async () => {
    const { warnings } = await psd(board(text("t", "1/2 cup", { runs: [{ text: "1/2", features: { frac: true } }, { text: " cup" }] }, { features: { ss02: true, tnum: true, liga: true, ss05: false } })));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/"t".*Stylistic Set 2.*Tabular.*Fractions/);
    expect(warnings[0]).not.toMatch(/Set 5|igature/);
  });

  it("writes paragraph spacing between paragraphs only, and leaves the leading alone", async () => {
    for (const box of [{ kind: "area", firstBaseline: "cap-height" }, { kind: "area" }]) {
      const layer = text("t", "One\nTwo\nThree", { box }, { leading: 50, spaceBefore: 12, spaceAfter: 8 });
      const { text: at } = await psd(board(layer));
      const t = at("t");
      const paragraphs = (t.paragraphStyleRuns ?? []).map((r) => ({ length: r.length, ...t.paragraphStyle, ...r.style }));
      expect(paragraphs.map((p) => [p.length, p.spaceBefore ?? 0, p.spaceAfter ?? 0])).toEqual([[4, 0, 8], [4, 12, 8], [5, 12, 0]]);
      expect(t.style!.leading).toBeCloseTo(50, 1);
    }
  });

  it("keeps a line break inside a paragraph as one", async () => {
    const { text: at, bytes } = await psd(board(text("t", "One\u2028Two\nThree", {}, { spaceAfter: 20 })));
    expect(at("t").text).toBe("One\u0003Two\nThree");
    expect((await back(bytes, "t")).content).toBe("One\u2028Two\nThree");
  });

  it("puts letter-spaced text where Gesso draws it", async () => {
    for (const box of [{ kind: "area", firstBaseline: "cap-height" }, { kind: "area" }, { kind: "point" }]) {
      const doc = board(text("t", "Hello", { box }, { tracking: 200 }));
      const t = await back((await psd(doc)).bytes, "t");
      const [was, is] = [await textFit(doc, "a"), await textFit(board({ ...t, id: "t", style: { ...t.style, font: "DejaVu Sans" } }), "a")];
      expect(is[0]!.ink!.x, JSON.stringify(box)).toBeCloseTo(was[0]!.ink!.x, 1);
    }
  });

  it("reads spacing and ligatures back, drawn as they were", async () => {
    const doc = board(text("t", "One office\nTwo\nThree", {}, { leading: 50, spaceBefore: 12, spaceAfter: 8, features: { liga: false } }), text("plain", "One\nTwo"));
    const { bytes } = await psd(doc);
    const t = await back(bytes, "t");
    expect(t.style).toMatchObject({ spaceBefore: 12, spaceAfter: 8, features: { liga: false } });
    const plain = await back(bytes, "plain");
    expect(plain.style).not.toHaveProperty("spaceAfter");
    expect(plain.style).not.toHaveProperty("features");
    const [was, is] = [await textFit(doc, "a"), await textFit(board({ ...t, id: "t", style: { ...t.style, font: "DejaVu Sans" } }), "a")];
    is[0]!.lines.forEach((l, i) => expect(l.baseline).toBeCloseTo(was[0]!.lines[i]!.baseline!, 0));
  });

  it("puts a layer placed after a text where Gesso draws it", async () => {
    const doc = board(text("t", "The new"), text("word", "care", { frame: { x: 0, y: 0, w: 300, h: 100 }, after: { layer: "t", gap: 22 } }, { size: 70 }), {
      id: "dot", name: "dot", type: "shape", shape: { kind: "ellipse" }, fill: "#000000", frame: { x: 0, y: 0, w: 20, h: 20 }, after: { layer: "word", gap: 10 },
    });
    const { layers, warnings } = await psd(doc);
    expect(warnings).toEqual([]);
    const fits = await textFit(doc, "a");
    const word = fits.find((f) => f.layer === "word")!;
    const at = layers.find((l) => l.name === "word")!;
    expect(Math.abs(at.left! - word.ink!.x)).toBeLessThanOrEqual(1);
    const knots = layers.find((l) => l.name === "dot")!.vectorMask!.paths[0]!.knots;
    expect(Math.min(...knots.map((k) => k.points[2]!))).toBeCloseTo(word.ink!.x + word.ink!.w + 10, 0);
    expect((await renderArtboard(doc, "a")).warnings).toEqual([]);
  });
});
