import { existsSync } from "node:fs";
import type { Doc } from "@gesso/core";
import { readPsd, type Layer as PsdLayer } from "ag-psd";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { importPsd, pathKnots, shapeKnots, writePsd } from "../src/index.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";

async function campaign(): Promise<{ doc: Doc; loader: (a: { uri: string }) => Promise<Uint8Array> }> {
  const photo = await sharp({ create: { width: 40, height: 50, channels: 3, background: "#c08040" } }).png().toBuffer();
  const files: Record<string, Uint8Array> = { "photo.png": photo };
  const loader = async ({ uri }: { uri: string }) => files[uri] ?? (await import("node:fs/promises")).readFile(uri);
  const doc: Doc = {
    id: "promo-01",
    revision: 3,
    assets: {
      photo: { uri: "photo.png", kind: "image" },
      ...(existsSync(FONT) ? { sans: { uri: FONT, kind: "font" as const, family: "DejaVu Sans", postscriptName: "DejaVuSans" } } : {}),
    },
    artboards: [
      {
        id: "post-4x5",
        name: "Post 4:5",
        frame: { x: 0, y: 0, w: 108, h: 135 },
        background: "#F3EDE4",
        layers: [
          { id: "card", name: "Card", type: "shape", frame: { anchor: "center", w: "80%", h: "60%" }, shape: { kind: "rect", radius: 8 }, fill: "#FFFFFF" },
          { id: "card-photo", name: "Card photo", type: "image", clip: true, blend: "multiply", asset: "photo", frame: { x: 0, y: 0, w: 108, h: 135 } },
          {
            id: "grade",
            name: "Grade",
            type: "adjustment",
            opacity: 0.5,
            frame: { x: 0, y: 0, w: 108, h: 135 },
            adjustment: { kind: "curves", points: [[0, 20], [255, 235]] },
          },
          {
            id: "lockup",
            name: "Lockup",
            type: "group",
            frame: { x: 0, y: 0, w: 108, h: 135 },
            children: [
              {
                id: "headline",
                name: "Headline",
                type: "text",
                content: "Summer Edit",
                style: { font: "DejaVu Sans", size: 14, fill: "#1D1D1F" },
                box: { kind: "area" },
                frame: { anchor: "bottom-left", margin: 8, w: 90, h: 20 },
              },
              {
                id: "dot",
                name: "Dot",
                type: "shape",
                frame: { x: 90, y: 8, w: 10, h: 10 },
                shape: { kind: "ellipse" },
                fill: "#E8572A",
                mask: { kind: "vector", shape: { kind: "rect" } },
              },
            ],
          },
        ],
      },
      { id: "story-9x16", name: "Story 9:16", frame: { x: 140, y: 0, w: 54, h: 96 }, layers: [] },
    ],
  };
  return { doc, loader };
}

const byName = (layers: PsdLayer[] | undefined, name: string) => layers?.find((l) => l.name === name);

describe("writePsd", () => {
  it("writes artboards, live layers and a composite that read back", async () => {
    const { doc, loader } = await campaign();
    const { bytes } = await writePsd(doc, { loader });
    const psd = readPsd(bytes, { useImageData: true });

    expect([psd.width, psd.height]).toEqual([194, 135]);
    expect(psd.children?.map((c) => c.name)).toEqual(["Post 4:5", "Story 9:16"]);
    const post = psd.children![0]!;
    expect(post.artboard?.rect).toEqual({ top: 0, left: 0, bottom: 135, right: 108 });
    expect(post.children?.map((l) => l.name)).toEqual(["Background", "Card", "Card photo", "Grade", "Lockup"]);

    const card = byName(post.children, "Card")!;
    expect(card.vectorFill).toMatchObject({ type: "color" });
    expect(card.vectorMask?.paths[0]?.knots).toHaveLength(8);

    const photo = byName(post.children, "Card photo")!;
    expect(photo).toMatchObject({ clipping: true, blendMode: "multiply" });
    expect(photo.imageData?.width).toBe(108);

    const grade = byName(post.children, "Grade")!;
    expect(grade.adjustment).toMatchObject({ type: "curves" });
    expect(grade.opacity).toBeCloseTo(0.5, 2);

    const lockup = byName(post.children, "Lockup")!;
    expect(lockup.blendMode).toBe("pass through");
    const headline = byName(lockup.children, "Headline")!;
    expect(headline.text).toMatchObject({ text: "Summer Edit", shapeType: "box" });
    expect(headline.text?.style?.font?.name).toBe(existsSync(FONT) ? "DejaVuSans" : "DejaVuSans");
    expect(byName(lockup.children, "Dot")!.mask?.imageData).toBeDefined();

    // Composite: the second artboard's area stays transparent, the first is painted.
    const at = (x: number, y: number) => Array.from(psd.imageData!.data.slice((y * 194 + x) * 4, (y * 194 + x) * 4 + 4));
    expect(at(2, 2)[3]).toBe(255);
    expect(at(120, 50), "white between artboards").toEqual([255, 255, 255, 255]);
  });

  it("warns that opaque blocks are not written yet", async () => {
    const { doc, loader } = await campaign();
    doc.unknown = [{ key: "lnk2", data: "" }];
    expect((await writePsd(doc, { loader })).warnings).toContain("opaque PSD blocks are not written yet; they were dropped");
  });
});

it("embeds smart layers as smart objects with their corner pin", async () => {
  const doc: Doc = {
    id: "mock",
    revision: 1,
    assets: {},
    symbols: { ui: { id: "ui", name: "Screen design", size: [40, 20], background: "#2D3BF0", layers: [] } },
    artboards: [
      {
        id: "scene",
        name: "Scene",
        frame: { x: 0, y: 0, w: 100, h: 100 },
        layers: [{ id: "screen", name: "Screen", type: "smart", symbol: "ui", frame: { x: 0, y: 0, w: 100, h: 100 }, quad: [[20, 10], [90, 30], [90, 70], [20, 90]] }],
      },
    ],
  };
  const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
  const screen = psd.children![0]!.children![0]!;
  expect(screen.name).toBe("Screen");
  expect(screen.placedLayer).toMatchObject({ type: "raster", width: 40, height: 20 });
  expect(screen.placedLayer!.transform).toEqual([20, 10, 90, 30, 90, 70, 20, 90]);
  expect(psd.linkedFiles).toHaveLength(1);
  expect(psd.linkedFiles![0]).toMatchObject({ id: screen.placedLayer!.id, name: "Screen design.psd" });
  const inner = readPsd(psd.linkedFiles![0]!.data!, { useImageData: true });
  expect([inner.width, inner.height]).toEqual([40, 20]);
  expect(inner.artboards).toBeUndefined();
  expect(psd.imageResources?.xmpMetadata).toContain('xmp:CreatorTool="Gesso');
});

describe("shapeKnots", () => {
  it("builds clockwise ellipse knots with kappa handles", () => {
    const knots = shapeKnots({ kind: "ellipse" }, { x: 0, y: 0, w: 100, h: 100 })!;
    expect(knots.map((k) => k.points.slice(2, 4))).toEqual([
      [50, 0],
      [100, 50],
      [50, 100],
      [0, 50],
    ]);
    expect(knots[0]!.points[4]).toBeCloseTo(50 + 50 * 0.5523, 2);
  });

  it("leaves SVG paths to pixels", () => {
    expect(shapeKnots({ kind: "path", d: "M0 0 L10 10" }, { x: 0, y: 0, w: 10, h: 10 })).toBeUndefined();
  });
});

it("keeps rotated text and shapes live", async () => {
  const doc: Doc = {
    id: "turn",
    revision: 1,
    assets: existsSync(FONT) ? { sans: { uri: FONT, kind: "font", family: "DejaVu Sans", postscriptName: "DejaVuSans" } } : {},
    artboards: [
      {
        id: "a",
        name: "A",
        frame: { x: 0, y: 0, w: 100, h: 100 },
        layers: [
          { id: "bar", name: "Bar", type: "shape", shape: { kind: "rect" }, fill: "#FF0000", frame: { x: 10, y: 45, w: 80, h: 10 }, rotation: 90 },
          ...(existsSync(FONT)
            ? [{ id: "t", name: "T", type: "text" as const, content: "Hi", style: { font: "DejaVu Sans", size: 20 }, frame: { x: 20, y: 40, w: 60, h: 20 }, rotation: 30 }]
            : []),
        ],
      },
    ],
  };
  const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
  const [bar, text] = psd.children![0]!.children!;
  const corners = bar!.vectorMask!.paths[0]!.knots.map((k) => k.points.slice(2, 4).map((v) => Math.round(v)));
  expect(corners).toEqual([[55, 10], [55, 90], [45, 90], [45, 10]]);
  if (text) {
    const [a, b, c, d, e, f] = text.text!.transform!;
    expect([a, b, c, d].map((v) => +v.toFixed(3))).toEqual([0.866, 0.5, -0.5, 0.866]);
    // The box's left edge, turned 30° around the box centre (50, 50): Photoshop's box starts a capital's height
    // above the first baseline, a few px below Gesso's, so the letters land in the same place.
    const down = (v: number, dx: number, dy: number) => v - (50 - 30 * dx - 10 * dy);
    const top = down(e!, Math.cos(Math.PI / 6), -0.5) / -0.5;
    expect(top).toBeCloseTo(down(f!, 0.5, Math.cos(Math.PI / 6)) / Math.cos(Math.PI / 6), 3);
    expect(top).toBeCloseTo(19 - (1493 / 2048) * 20, 1);
  }
});

it("writes paths, strokes and gradients as live shape layers", async () => {
  const doc: Doc = {
    id: "vec",
    revision: 1,
    assets: {},
    artboards: [
      {
        id: "a",
        name: "A",
        frame: { x: 0, y: 0, w: 200, h: 100 },
        layers: [
          { id: "tri", name: "Tri", type: "shape", shape: { kind: "path", d: "M 0 40 L 20 0 L 40 40 Z" }, fill: "#FF4F1A", frame: { x: 10, y: 10, w: 40, h: 40 } },
          { id: "ring", name: "Ring", type: "shape", shape: { kind: "ellipse" }, stroke: { paint: "#2440E6", width: 6 }, frame: { x: 60, y: 10, w: 40, h: 40 } },
          {
            id: "grad",
            name: "Grad",
            type: "shape",
            shape: { kind: "rect", radius: 6 },
            fill: { kind: "linear-gradient", angle: 0, stops: [{ offset: 0, color: "#FFC21A" }, { offset: 1, color: "#FF4F1A80" }] },
            frame: { x: 110, y: 10, w: 80, h: 40 },
          },
          { id: "arc", name: "Arc", type: "shape", shape: { kind: "path", d: "M 0 20 A 20 20 0 0 1 40 20" }, stroke: { paint: "#111110", width: 2 }, frame: { x: 10, y: 60, w: 40, h: 30 } },
          { id: "glass", name: "Glass", type: "shape", shape: { kind: "rect" }, fill: "#FFFFFF80", frame: { x: 60, y: 60, w: 40, h: 30 } },
        ],
      },
    ],
  };
  const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
  const [tri, ring, grad, arc, glass] = psd.children![0]!.children!;
  const anchors = (l: PsdLayer) => l.vectorMask!.paths.flatMap((p) => p.knots.map((k) => k.points.slice(2, 4).map((v) => Math.round(v))));
  expect(anchors(tri!)).toEqual([[10, 50], [30, 10], [50, 50]]);
  expect(tri!.vectorFill).toMatchObject({ type: "color", color: { r: 255, g: 79, b: 26 } });
  expect(ring!.vectorStroke).toMatchObject({ strokeEnabled: true, fillEnabled: false, lineWidth: { value: 6 } });
  expect(grad!.vectorFill).toMatchObject({ type: "solid", style: "linear" });
  expect((grad!.vectorFill as { opacityStops: Array<{ opacity: number }> }).opacityStops[1]!.opacity).toBeCloseTo(0.5, 1);
  expect(arc!.vectorMask!.paths[0]!.open).toBe(true);
  expect(anchors(arc!).at(-1)).toEqual([50, 80]);
  // A translucent flat colour stays a live shape, its transparency in the fill opacity.
  expect(glass!.vectorMask!.paths).toHaveLength(1);
  expect(glass!.fillOpacity).toBeLessThan(1);
});

it("turns path cubics into Photoshop knots", () => {
  // A closed triangle whose last segment returns to the start: the duplicate end anchor folds into the first.
  const knots = pathKnots([0, 0, 0, 0, 10, 0, 10, 0, 10, 0, 10, 10, 10, 10, 8, 8, 2, 2, 0, 0], true);
  expect(knots.map((k) => k.points.slice(2, 4))).toEqual([[0, 0], [10, 0], [10, 10]]);
  expect(knots[0]!.points.slice(0, 2)).toEqual([2, 2]);
});

it("exports effects as live layer styles", async () => {
  const doc: Doc = {
    id: "fx",
    revision: 1,
    assets: {},
    artboards: [
      {
        id: "a",
        name: "A",
        frame: { x: 0, y: 0, w: 100, h: 100 },
        layers: [
          {
            id: "card", name: "Card", type: "shape", shape: { kind: "rect" }, fill: "#FFFFFF", frame: { x: 20, y: 20, w: 60, h: 60 },
            effects: [{ kind: "drop-shadow", distance: 12, size: 20, spread: 0.1 }, { kind: "stroke", color: "#FF4F1A", width: 3, position: "inside" }, { kind: "outer-glow" }, { kind: "color-overlay", color: "#2440E6", opacity: 0.5 }],
          },
        ],
      },
    ],
  };
  const card = readPsd((await writePsd(doc)).bytes, { useImageData: true }).children![0]!.children![0]!;
  expect(card.effects?.dropShadow?.[0]).toMatchObject({ enabled: true, angle: 120, distance: { value: 12 }, size: { value: 20 }, opacity: 0.35 });
  expect(card.effects?.stroke?.[0]).toMatchObject({ position: "inside", size: { value: 3 }, color: { r: 255, g: 79, b: 26 } });
  expect(card.effects?.outerGlow).toMatchObject({ enabled: true, size: { value: 20 } });
  expect(card.effects?.solidFill?.[0]).toMatchObject({ opacity: 0.5 });
  // Pixels hold the content only; Photoshop draws the effects itself.
  expect([card.left, card.top, card.right, card.bottom]).toEqual([20, 20, 80, 80]);
});

it.skipIf(!existsSync(FONT))("writes mixed text styling as style runs", async () => {
  const doc: Doc = {
    id: "runs",
    revision: 1,
    assets: { sans: { uri: FONT, kind: "font", family: "DejaVu Sans", postscriptName: "DejaVuSans" } },
    artboards: [
      {
        id: "a",
        name: "A",
        frame: { x: 0, y: 0, w: 300, h: 100 },
        layers: [
          {
            id: "t", name: "T", type: "text", content: "Big sale today", style: { font: "DejaVu Sans", size: 20, fill: "#111110" },
            runs: [{ text: "Big " }, { text: "sale", size: 30, fill: "#FF4F1A" }, { text: " today" }],
            frame: { x: 10, y: 10, w: 280, h: 60 },
          },
        ],
      },
    ],
  };
  const text = readPsd((await writePsd(doc)).bytes, { useImageData: true }).children![0]!.children![0]!.text!;
  expect(text.styleRuns?.map((r) => r.length)).toEqual([4, 4, 6]);
  const style = text.styleRuns![1]!.style;
  expect(style.fontSize).toBe(30);
  expect(Object.values(style.fillColor!).map(Math.round)).toEqual([255, 79, 26]);
});

it("bakes background blurs under a live glass layer", async () => {
  const doc: Doc = {
    id: "glass",
    revision: 1,
    assets: {},
    artboards: [
      {
        id: "a",
        name: "A",
        frame: { x: 0, y: 0, w: 100, h: 100 },
        background: "#FFFFFF",
        layers: [
          { id: "art", name: "Art", type: "shape", shape: { kind: "rect" }, fill: "#FF4F1A", frame: { x: 0, y: 0, w: 100, h: 50 } },
          {
            id: "strip", name: "Strip", type: "shape", shape: { kind: "rect" }, frame: { x: 40, y: 10, w: 20, h: 80 }, blend: "overlay", fillOpacity: 0.2,
            fill: { kind: "linear-gradient", angle: 0, stops: [{ offset: 0, color: "#FFFFFF0D" }, { offset: 0.76, color: "#040404" }, { offset: 1, color: "#FFFFFF0D" }] },
            effects: [{ kind: "background-blur", radius: 20 }],
          },
        ],
      },
    ],
  };
  const result = await writePsd(doc);
  expect(result.warnings.join(" ")).toContain("background blur");
  const names = readPsd(result.bytes, { useImageData: true }).children![0]!.children!.map((l) => l.name);
  expect(names).toEqual(["Background", "Art", "Strip · background blur", "Strip"]);
  const strip = readPsd(result.bytes, { useImageData: true }).children![0]!.children![3]!;
  expect(strip.fillOpacity).toBeCloseTo(0.2, 2);
  expect(strip.blendMode).toBe("overlay");
  expect(strip.vectorFill).toMatchObject({ type: "solid" });
});

it("writes gradient maps as live adjustments and mesh fills as pixels", async () => {
  const doc: Doc = {
    id: "grad",
    revision: 1,
    assets: {},
    artboards: [
      {
        id: "a",
        name: "A",
        frame: { x: 0, y: 0, w: 100, h: 100 },
        layers: [
          { id: "mesh", name: "Mesh", type: "shape", shape: { kind: "rect" }, fill: { kind: "mesh-gradient", colors: [["#FF0000", "#00FF00"], ["#0000FF", "#FFFFFF"]] }, frame: { x: 0, y: 0, w: 100, h: 100 } },
          { id: "map", name: "Map", type: "adjustment", blend: "soft-light", adjustment: { kind: "gradient-map", stops: [{ offset: 0, color: "#2A0B6E" }, { offset: 1, color: "#39D8FF" }] }, frame: { x: 0, y: 0, w: 100, h: 100 } },
        ],
      },
    ],
  };
  const bytes = (await writePsd(doc)).bytes;
  const [mesh, map] = readPsd(bytes, { useImageData: true }).children![0]!.children!;
  expect(mesh!.vectorMask).toBeUndefined();
  expect(mesh!.imageData?.width).toBe(100);
  expect(map!.adjustment).toMatchObject({ type: "gradient map", gradientType: "solid" });
  expect(map!.blendMode).toBe("soft light");
  const back = await importPsd(bytes, { id: "grad", assetDir: await mkdtemp(join(tmpdir(), "gesso-grad-")), uriBase: "imported" });
  expect(back.doc.artboards[0]!.layers[1]).toMatchObject({ type: "adjustment", blend: "soft-light", adjustment: { kind: "gradient-map", stops: [{ offset: 0, color: "#2A0B6E" }, { offset: 1, color: "#39D8FF" }] } });
});
