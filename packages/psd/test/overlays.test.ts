import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { Doc, Layer } from "@gesso/core";
import { renderArtboard, writeSvg } from "@gesso/render";
import { readPsd, type Layer as PsdLayer } from "ag-psd";
import { describe, expect, it } from "vitest";
import { importPsd, writePsd } from "../src/index.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const W = 120;
const docWith = (...layers: unknown[]): Doc => ({
  id: "overlays",
  revision: 0,
  assets: existsSync(SANS) ? { sans: { uri: SANS, kind: "font", family: "DejaVu Sans", postscriptName: "DejaVuSans" } } : {},
  artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: W, h: W }, background: "#2D9C6A", layers: layers as Layer[] }],
});
const shape = (id: string, extra: object) => ({ id, name: id, type: "shape", shape: { kind: "rect" }, frame: { x: 20, y: 20, w: 80, h: 60 }, ...extra });

const psdOf = async (doc: Doc) => {
  const { bytes, warnings } = await writePsd(doc);
  return { bytes, warnings, layers: readPsd(bytes, { useImageData: true }).children![0]!.children! };
};
const find = (layers: PsdLayer[], name: string) => layers.find((l) => l.name === name)!;

/**
 * How the document compares with its PSD opened again: the largest difference, and the share of values
 * more than 3 apart. A turned or rounded edge is smoothed slightly differently once it's a path, opaque or not.
 */
async function drift(doc: Doc): Promise<{ most: number; share: number }> {
  const { bytes } = await writePsd(doc);
  const { doc: back } = await importPsd(bytes, { id: "back", assetDir: await mkdtemp(join(tmpdir(), "gesso-overlay-")), uriBase: "back", findFont: async (ps) => (ps === "DejaVuSans" ? { uri: SANS, family: "DejaVu Sans" } : undefined) });
  const [a, b] = [await renderArtboard(doc, "a"), await renderArtboard(back, back.artboards[0]!.id)];
  const apart = Array.from(a.pixels, (v, i) => Math.abs(v - b.pixels[i]!));
  return { most: Math.max(...apart), share: apart.filter((d) => d > 3).length / apart.length };
}

describe("semi-transparent colours in a PSD", () => {
  it("keeps a flat overlay as a live shape, its transparency in the fill opacity", async () => {
    const doc = docWith(shape("shade", { fill: "#11111080" }), shape("half", { fill: "#FF4F1A80", fillOpacity: 0.5, frame: { x: 60, y: 60, w: 40, h: 40 } }), shape("line", { shape: { kind: "path", d: "M 0 0 L 60 0" }, stroke: { paint: "#FFFFFF40", width: 6 }, frame: { x: 30, y: 100, w: 60, h: 1 } }));
    const { layers, warnings } = await psdOf(doc);
    expect(warnings).toEqual([]);
    const shade = find(layers, "shade");
    expect(shade.vectorFill).toMatchObject({ type: "color", color: { r: 17, g: 17, b: 16 } });
    expect(shade.vectorMask!.paths).toHaveLength(1);
    expect(shade.fillOpacity).toBeCloseTo(128 / 255, 2);
    expect(shade.opacity).toBe(1);
    expect(find(layers, "half").fillOpacity).toBeCloseTo((128 / 255) * 0.5, 2);
    expect(find(layers, "line").vectorStroke?.content).toMatchObject({ type: "color", color: { r: 255, g: 255, b: 255 } });
    expect(find(layers, "line").fillOpacity).toBeCloseTo(64 / 255, 2);
    expect((await drift(doc)).most).toBeLessThanOrEqual(2);
  });

  it("splits a shape whose fill and stroke have their own transparency into two live shapes in a group", async () => {
    for (const [fill, stroke] of [["#11111080", "#FFFFFFCC"], ["#11111080", "#FFFFFF"], ["#111110", "#FFFFFF80"], ["#11111080", "#FFFFFF80"]] as const) {
      const doc = docWith(shape("card", { fill, stroke: { paint: stroke, width: 10 }, opacity: 0.8, blend: "multiply", rotation: 20, shape: { kind: "rect", radius: 12 } }));
      const { layers, warnings } = await psdOf(doc);
      expect(warnings).toEqual([]);
      const card = find(layers, "card");
      expect(card.children!.map((l) => l.name)).toEqual(["card fill", "card stroke"]);
      expect([card.opacity, card.blendMode]).toEqual([expect.closeTo(0.8, 2), "multiply"]);
      for (const l of card.children!) expect(l.vectorMask?.paths, l.name).toHaveLength(1);
      expect(card.children![0]!.vectorStroke).toBeUndefined();
      expect(card.children![1]!.vectorStroke).toMatchObject({ strokeEnabled: true, fillEnabled: false });
      const { most, share } = await drift(doc);
      expect(most, `${fill} ${stroke}`).toBeLessThanOrEqual(20);
      expect(share, `${fill} ${stroke}`).toBeLessThan(0.01);
      // Unturned and square, where edges fall on whole pixels, it's the same picture.
      const flat = docWith(shape("card", { fill, stroke: { paint: stroke, width: 10 }, opacity: 0.8, blend: "multiply" }));
      expect((await drift(flat)).most, `${fill} ${stroke} flat`).toBeLessThanOrEqual(2);
    }
  });

  it("leaves opaque and gradient shapes as they were", async () => {
    const doc = docWith(shape("solid", { fill: "#111110", stroke: { paint: "#FFFFFF", width: 4 } }), shape("fade", { fill: { kind: "linear-gradient", angle: 90, stops: [{ offset: 0, color: "#000000" }, { offset: 1, color: "#00000000" }] } }));
    const { layers } = await psdOf(doc);
    expect(find(layers, "solid").children).toBeUndefined();
    expect(find(layers, "solid").fillOpacity ?? 1).toBe(1);
    expect(find(layers, "fade").vectorFill).toMatchObject({ type: "solid", angle: 90 });
    expect(find(layers, "fade").fillOpacity ?? 1).toBe(1);
  });

  it.skipIf(!existsSync(SANS))("keeps translucent text live the same way", async () => {
    const doc = docWith({ id: "t", name: "t", type: "text", content: "Hi", style: { font: "DejaVu Sans", size: 50, fill: "#FFFFFF80" }, frame: { x: 10, y: 10, w: 100, h: 70 } });
    const t = find((await psdOf(doc)).layers, "t");
    expect(t.fillOpacity).toBeCloseTo(128 / 255, 2);
    expect(t.text!.style!.fillColor).toMatchObject({ r: 255, g: 255, b: 255 });
  });
});

describe("gradient direction", () => {
  const at = async (fill: object, x: number, y: number) => {
    const { pixels } = await renderArtboard({ ...docWith(shape("g", { fill, frame: { x: 0, y: 0, w: W, h: W } })) }, "a");
    return pixels[(y * W + x) * 4]!;
  };
  const stops = [{ offset: 0, color: "#000000" }, { offset: 1, color: "#FFFFFF" }];

  it("starts the first stop on the side named by from", async () => {
    const ends = { top: [60, 2], bottom: [60, 117], left: [2, 60], right: [117, 60] } as const;
    const other = { top: "bottom", bottom: "top", left: "right", right: "left" } as const;
    for (const side of ["top", "bottom", "left", "right"] as const) {
      const fill = { kind: "linear-gradient", from: side, stops };
      expect(await at(fill, ...ends[side]), side).toBeLessThan(12);
      expect(await at(fill, ...ends[other[side]]), side).toBeGreaterThan(243);
    }
    // The documented meaning of angle: 0 runs left to right, 90 bottom to top.
    expect(await at({ kind: "linear-gradient", angle: 0, stops }, 2, 60)).toBeLessThan(12);
    expect(await at({ kind: "linear-gradient", angle: 90, stops }, 60, 117)).toBeLessThan(12);
  });

  it("writes from as the angle Photoshop and SVG use, on fills and overlays", async () => {
    const doc = docWith(
      shape("g", { fill: { kind: "linear-gradient", from: "top", stops } }),
      shape("o", { fill: "#111110", effects: [{ kind: "gradient-overlay", from: "right", stops }] }),
    );
    const { layers } = await psdOf(doc);
    expect(find(layers, "g").vectorFill).toMatchObject({ angle: -90 });
    expect(find(layers, "o").effects!.gradientOverlay![0]).toMatchObject({ angle: 180 });
    const plain = docWith(shape("g", { fill: { kind: "linear-gradient", angle: -90, stops } }));
    const named = docWith(shape("g", { fill: { kind: "linear-gradient", from: "top", stops } }));
    expect((await writeSvg(named, "a")).svg).toBe((await writeSvg(plain, "a")).svg);
  });
});

it("fills the gaps between artboards with white in the flattened preview, and leaves artboards alone", async () => {
  const doc = docWith();
  doc.artboards.push({ id: "b", name: "B", frame: { x: W + 40, y: 0, w: W, h: W - 20 }, layers: [] });
  const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
  const { data, width } = psd.imageData!;
  const pixel = (x: number, y: number) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
  expect(pixel(W + 20, 50), "gap").toEqual([255, 255, 255, 255]);
  expect(pixel(W + 60, W - 5), "below the shorter artboard").toEqual([255, 255, 255, 255]);
  expect(pixel(10, 10), "first artboard").toEqual([45, 156, 106, 255]);
  // Only the preview: no layer was added for it.
  expect(psd.children!.map((l) => l.name)).toEqual(["A", "B"]);
});
