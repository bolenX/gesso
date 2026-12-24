import type { Doc, Layer } from "@gesso/core";
import { renderArtboard, svgShapes, writePdf, writeSvg } from "@gesso/render";
import { readPsd, writePsdUint8Array, type BezierPath, type Layer as PsdLayer } from "ag-psd";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { importPsd, writePsd } from "../src/index.js";

// Every shape has to stay a live shape in Photoshop, and look there as it does here. These draw what the PSD
// holds (its outlines, fill and stroke, not its pixels) with another renderer and compare the two.

const SIZE = 200;
const box = { x: 20, y: 30, w: 150, h: 140 };
const docOf = (layer: object): Doc => ({
  id: "s",
  revision: 0,
  assets: {},
  artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: SIZE, h: SIZE }, layers: [{ id: "s", name: "S", type: "shape", frame: box, ...layer } as Layer] }],
});

const alphaOf = async (svg: string) => (await sharp(Buffer.from(svg)).ensureAlpha().extractChannel(3).raw().toBuffer()) as Uint8Array;

/** A live shape as Photoshop reads it: outlines grouped in components (a subpath with no operation belongs to the one before it), then the stroke. */
function drawn(layer: PsdLayer): string {
  const n = (v: number) => +v.toFixed(3);
  const components: Array<{ d: string; rule: string }> = [];
  for (const path of layer.vectorMask!.paths) {
    const k = path.knots.map((knot) => knot.points.map(n));
    let d = `M${k[0]![2]} ${k[0]![3]}`;
    for (let i = 1; i < k.length; i++) d += `C${k[i - 1]!.slice(4).join(" ")} ${k[i]!.slice(0, 4).join(" ")}`;
    if (!path.open) d += `C${k.at(-1)!.slice(4).join(" ")} ${k[0]!.slice(0, 4).join(" ")}Z`;
    if (path.operation) {
      expect(path.operation).toBe("combine");
      components.push({ d, rule: path.fillRule === "non-zero" ? "nonzero" : "evenodd" });
    } else components.at(-1)!.d += d;
  }
  const s = layer.vectorStroke;
  const filled = !s || s.fillEnabled;
  const width = s?.lineWidth?.value ?? 0;
  // Photoshop stores dashes as multiples of the stroke's width.
  const dash = s?.lineDashSet?.length ? ` stroke-dasharray="${s.lineDashSet.map((v) => (expect(v.units).toBe("None"), v.value * width)).join(" ")}"` : "";
  const stroke = s?.strokeEnabled ? `<path d="${components.map((c) => c.d).join("")}" fill="none" stroke="#000" stroke-width="${width}" stroke-linecap="${s.lineCapType ?? "butt"}" stroke-linejoin="${s.lineJoinType ?? "miter"}"${dash}/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">${filled ? components.map((c) => `<path d="${c.d}" fill-rule="${c.rule}"/>`).join("") : ""}${stroke}</svg>`;
}

/** Pixels inked in `a` with no ink in `b` within a pixel of them. */
function astray(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (a[y * SIZE + x]! < 128) continue;
      let near = false;
      for (let dy = -1; dy <= 1 && !near; dy++) for (let dx = -1; dx <= 1 && !near; dx++) near = b[Math.min(SIZE - 1, Math.max(0, y + dy)) * SIZE + Math.min(SIZE - 1, Math.max(0, x + dx))]! > 127;
      if (!near) n++;
    }
  }
  return n;
}

const renderAlpha = async (doc: Doc) => {
  const { pixels } = await renderArtboard(doc, "a");
  return Uint8Array.from({ length: SIZE * SIZE }, (_, i) => pixels[i * 4 + 3]!);
};
const inkOf = (a: Uint8Array) => a.reduce((n, v) => n + v / 255, 0);

/** Writes the layer, checks it is live and matches the render, and returns it as Photoshop would read it. */
async function live(layer: object) {
  const doc = docOf(layer);
  const { bytes, warnings } = await writePsd(doc);
  expect(warnings).toEqual([]);
  const psd = readPsd(bytes, { useImageData: true });
  const written = psd.children![0]!.children!.find((l) => l.name === "S")!;
  expect(written.vectorMask, "a live shape").toBeDefined();
  expect(written.vectorMask!.paths[0]!.operation).toBe("combine");
  const here = await renderAlpha(doc);
  expect(inkOf(here)).toBeGreaterThan(100);
  const there = await alphaOf(drawn(written));
  expect([astray(here, there), astray(there, here)]).toEqual([0, 0]);
  // SVG draws it the same too, as vectors.
  const { svg } = await writeSvg(doc, "a");
  expect(svg).not.toContain("<image");
  const vector = await alphaOf(svg);
  expect([astray(here, vector), astray(vector, here)]).toEqual([0, 0]);
  return { written, here, bytes };
}

const FILL = { fill: "#000000" };
const line = (extra: object = {}) => ({ stroke: { paint: "#000000", width: 8, ...extra } });

describe("shapes stay live in the PSD and match the render", () => {
  it("keeps the hole in a shape with another cut out of it", async () => {
    const parts = [{ shape: { kind: "ellipse" } }, { shape: { kind: "ellipse" }, frame: { x: 40, y: 40, w: 60, h: 60 }, op: "subtract" }];
    const { written, here } = await live({ shape: { kind: "compound", parts }, ...FILL });
    expect(here[(30 + 70) * SIZE + 20 + 70]).toBe(0);
    // Two ellipses of four points each, not dozens of points along the curves.
    expect(written.vectorMask!.paths.map((p) => p.knots.length)).toEqual([4, 4]);
  });

  it("brings SVG icons in live: lines with their stroke, and fills with their holes", async () => {
    const icon = async (body: string, attrs = "") => {
      const { layer } = await svgShapes(`<svg viewBox="0 0 24 24" ${attrs}>${body}</svg>`, { id: "s", name: "S", frame: box });
      return live(layer);
    };
    const { written } = await icon('<path d="M3 11l9-8 9 8"/><path d="M5 10v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V10"/><circle cx="12" cy="14" r="3"/>', 'fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"');
    expect(written.vectorStroke).toMatchObject({ strokeEnabled: true, fillEnabled: false, lineCapType: "round" });
    expect(written.vectorMask!.paths.map((p) => p.open)).toEqual([true, true, false]);
    const { here } = await icon('<path fill-rule="evenodd" d="M2 2h20v20H2zM7 7h10v10H7z"/><circle cx="12" cy="12" r="3"/>');
    const at = (x: number, y: number) => here[Math.round(30 + y * (140 / 24)) * SIZE + Math.round(25 + x * (140 / 24))];
    expect([at(4, 4), at(8, 8), at(12, 12)]).toEqual([255, 0, 255]);
  });

  it("keeps the hole in a PDF as well", async () => {
    const parts = [{ shape: { kind: "rect" } }, { shape: { kind: "rect" }, frame: { x: 40, y: 40, w: 60, h: 60 }, op: "subtract" }];
    const { bytes } = await writePdf(docOf({ shape: { kind: "compound", parts }, ...FILL }));
    expect(bytes.length).toBeGreaterThan(500);
    const { svg } = await writeSvg(docOf({ shape: { kind: "compound", parts }, ...FILL }), "a", { target: "pdf" });
    expect((await alphaOf(svg))[(30 + 70) * SIZE + 20 + 70]).toBe(0);
  });

  it("rounds each corner of a rectangle by its own radius", async () => {
    const { written, here } = await live({ shape: { kind: "rect", radius: [60, 0, 20, 0] }, ...FILL });
    expect(written.vectorMask!.paths).toHaveLength(1);
    const at = (x: number, y: number) => here[(30 + y) * SIZE + 20 + x]!;
    expect([at(2, 2), at(147, 2), at(147, 137), at(2, 137)]).toEqual([0, 255, 0, 255]);
    expect([at(19, 19), at(7, 133)]).toEqual([255, 255]);
  });

  it("takes a radius as large as the box, for a big quarter circle", async () => {
    const { here } = await live({ shape: { kind: "rect", radius: [0, 140, 0, 0] }, frame: { ...box, w: 140 }, ...FILL });
    // A quarter circle of radius 140 centred on the bottom left corner.
    const at = (deg: number, r: number) => here[Math.round(170 - r * Math.sin((deg * Math.PI) / 180) - 0.5) * SIZE + Math.round(20 + r * Math.cos((deg * Math.PI) / 180) - 0.5)]!;
    for (const deg of [10, 30, 45, 60, 80]) expect([at(deg, 137), at(deg, 143)]).toEqual([255, 0]);
  });

  it("draws an arc as a band of a given thickness, with flat or round ends", async () => {
    const flat = await live({ shape: { kind: "arc", start: 0, sweep: 90, thickness: 20 }, frame: { ...box, w: 140 }, ...FILL });
    const at = (alpha: Uint8Array, deg: number, r: number) => alpha[Math.round(100 - r * Math.cos((deg * Math.PI) / 180) - 0.5) * SIZE + Math.round(90 + r * Math.sin((deg * Math.PI) / 180) - 0.5)]!;
    // From the top, clockwise: the outer edge touches the box.
    expect([45, 5, 85].map((d) => at(flat.here, d, 60))).toEqual([255, 255, 255]);
    expect([-5, 95, 180, 270].map((d) => at(flat.here, d, 60))).toEqual([0, 0, 0, 0]);
    expect([at(flat.here, 45, 47), at(flat.here, 45, 73)]).toEqual([0, 0]);
    const round = await live({ shape: { kind: "arc", start: 0, sweep: 90, thickness: 20, cap: "round" }, frame: { ...box, w: 140 }, ...FILL });
    expect([-5, 95].map((d) => at(round.here, d, 60))).toEqual([255, 255]);
    expect(inkOf(round.here) - inkOf(flat.here)).toBeCloseTo(Math.PI * 100, -1);
  });

  it("closes an arc of 360° into a ring, and runs anticlockwise for a negative sweep", async () => {
    const ring = await live({ shape: { kind: "arc", start: 30, sweep: 360, thickness: 24 }, frame: { ...box, w: 140 }, ...FILL });
    expect(ring.here[100 * SIZE + 90]).toBe(0);
    expect(inkOf(ring.here)).toBeCloseTo(Math.PI * (70 ** 2 - 46 ** 2), -2);
    expect(ring.written.vectorMask!.paths).toHaveLength(2);
    const back = await live({ shape: { kind: "arc", start: 0, sweep: -90, thickness: 24 }, ...FILL });
    expect(back.here[60 * SIZE + 160]).toBe(0);
    expect(back.here[55 * SIZE + 45]! + back.here[60 * SIZE + 40]!).toBeGreaterThan(0);
  });

  it("draws an arc without a thickness as an open line, stroked", async () => {
    const { written } = await live({ shape: { kind: "arc", start: 225, sweep: 270, cap: "round" }, ...line() });
    expect(written.vectorMask!.paths[0]!.open).toBe(true);
    expect(written.vectorStroke).toMatchObject({ lineCapType: "round", fillEnabled: false });
  });

  it("draws a pie slice from the centre", async () => {
    const { here } = await live({ shape: { kind: "pie", start: 90, sweep: 120 }, frame: { ...box, w: 140 }, ...FILL });
    expect(inkOf(here)).toBeCloseTo((Math.PI * 70 ** 2) / 3, -2);
    expect([here[110 * SIZE + 110], here[90 * SIZE + 110], here[100 * SIZE + 70]]).toEqual([255, 0, 0]);
    const whole = await live({ shape: { kind: "pie", start: 0, sweep: 360 }, ...FILL });
    expect(whole.written.vectorMask!.paths[0]!.knots).toHaveLength(4);
  });

  it("draws a stretch of a grid's cells as one shape", async () => {
    const grid = { kind: "grid", columns: 5, rows: 4, gap: 5 };
    const { written, here } = await live({ shape: { ...grid, from: 3, count: 9 }, ...FILL });
    // 26 × 31.25 px cells, numbered from 0 along the rows.
    expect(written.vectorMask!.paths).toHaveLength(9);
    expect(written.vectorMask!.paths.every((p) => p.operation === "combine")).toBe(true);
    const cells = Array.from({ length: 20 }, (_, i) => here[Math.floor(30 + Math.floor(i / 5) * 36.25 + 15) * SIZE + Math.floor(20 + (i % 5) * 31 + 13)]! > 127);
    expect(cells.flatMap((on, i) => (on ? [i] : []))).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const all = await live({ shape: { ...grid, radius: 99 }, ...FILL });
    expect(all.written.vectorMask!.paths).toHaveLength(20);
  });

  it("writes a dashed stroke, on every shape", async () => {
    for (const shape of [{ kind: "path", d: "M 5 70 L 145 70" }, { kind: "rect" }, { kind: "rect", radius: 20 }, { kind: "ellipse" }, { kind: "arc", start: 0, sweep: 200 }]) {
      const { written } = await live({ shape, ...line({ width: 4, dash: [12, 6] }) });
      expect(written.vectorStroke!.lineDashSet).toEqual([{ units: "None", value: 3 }, { units: "None", value: 1.5 }]);
    }
    // No length and round ends: dots.
    await live({ shape: { kind: "path", d: "M 5 70 L 141 70" }, ...line({ dash: [0, 20], cap: "round" }) });
  });

  it("opens shapes with parts cut out of them as Photoshop draws them", async () => {
    const square = (inset: number, extra: Partial<BezierPath> = {}): BezierPath => {
      const [a, b] = [20 + inset, 180 - inset];
      return { open: false, fillRule: "even-odd", knots: [[a, a], [b, a], [b, b], [a, b]].map(([x, y]) => ({ linked: false, points: [x!, y!, x!, y!, x!, y!] })), ...extra };
    };
    const shapes: Record<string, BezierPath[]> = {
      // Both squares run clockwise: only the operation, or the even-odd rule, says there's a hole.
      subtract: [square(0, { operation: "combine" }), square(40, { operation: "subtract" })],
      evenodd: [square(0, { operation: "combine" }), square(40)],
      dot: [square(0, { operation: "combine" }), square(40, { operation: "subtract" }), square(60, { operation: "combine" })],
      cutFromAll: [square(40, { operation: "subtract" })],
    };
    const bytes = writePsdUint8Array({
      width: SIZE,
      height: SIZE,
      children: Object.entries(shapes).map(([name, paths]) => ({ name, vectorFill: { type: "color" as const, color: { r: 0, g: 0, b: 0 } }, vectorMask: { paths } })),
    });
    const { doc } = await importPsd(bytes, { id: "o", assetDir: await mkdtemp(join(tmpdir(), "gesso-shapes-")), uriBase: "o" });
    const board = doc.artboards[0]!;
    const seen: Record<string, boolean[]> = {};
    for (const layer of board.layers) {
      const alpha = await renderAlpha({ ...doc, artboards: [{ ...board, id: "a", background: undefined, layers: [layer] }] });
      // On the outer square, in the hole, at the centre and outside.
      seen[layer.name] = [30, 70, 100, 10].map((at) => alpha[at * SIZE + at]! > 127);
    }
    expect(seen).toEqual({
      subtract: [true, false, false, false],
      evenodd: [true, false, false, false],
      dot: [true, false, true, false],
      cutFromAll: [true, false, false, true],
    });
  });

  it("reads dashes back from a PSD", async () => {
    const { bytes, here } = await live({ shape: { kind: "ellipse" }, ...line({ width: 4, dash: [12, 6] }) });
    const opened = await importPsd(bytes, { id: "o", assetDir: await mkdtemp(join(tmpdir(), "gesso-shapes-")), uriBase: "o" });
    const layer = opened.doc.artboards[0]!.layers.find((l) => l.name === "S")!;
    expect(layer).toMatchObject({ type: "shape", stroke: { width: 4, dash: [12, 6] } });
    const again = await renderAlpha({ ...opened.doc, artboards: [{ ...opened.doc.artboards[0]!, id: "a" }] });
    expect([astray(here, again), astray(again, here)]).toEqual([0, 0]);
  });
});
