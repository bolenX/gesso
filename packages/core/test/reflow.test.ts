import { describe, expect, it } from "vitest";
import { applyOps, reflowArtboard, type Artboard, type Layer } from "../src/index.js";
import { promo } from "./fixtures.js";

const rect = (id: string, frame: Layer["frame"]): Layer => ({ id, name: id, type: "shape", shape: { kind: "rect", radius: 10 }, fill: "#000000", frame }) as Layer;
const board = (layers: Layer[]): Artboard => ({ id: "post", name: "Post", frame: { x: 0, y: 0, w: 1000, h: 1000 }, layers });

describe("reflowArtboard", () => {
  it("keeps layers to their edge, centres the rest and stretches full-bleed layers", () => {
    const { layers, scale } = reflowArtboard(
      board([
        rect("bg", { x: 0, y: 0, w: 1000, h: 1000 }),
        rect("logo", { x: 900, y: 20, w: 80, h: 80 }),
        rect("title", { x: 300, y: 450, w: 400, h: 100 }),
        rect("band", { x: 0, y: 850, w: 1000, h: 150 }),
      ]),
      { w: 1000, h: 2000 },
    );
    expect(scale).toBe(1);
    const frame = (id: string) => layers.find((l) => l.id === id)!.frame;
    expect(frame("bg")).toEqual({ x: 0, y: 0, w: 1000, h: 2000 });
    expect(frame("logo")).toEqual({ x: 900, y: 20, w: 80, h: 80 });
    expect(frame("title")).toEqual({ x: 300, y: 950, w: 400, h: 100 });
    expect(frame("band")).toEqual({ x: 0, y: 1850, w: 1000, h: 150 });
  });

  it("scales sizes, type and radii evenly when the artboard shrinks", () => {
    const text = { id: "t", name: "t", type: "text", content: "Hi", style: { font: "A", size: 100 }, frame: { anchor: "top", margin: 40, w: "80%", h: 120 } } as Layer;
    const { layers } = reflowArtboard(board([rect("card", { x: 100, y: 100, w: 200, h: 200 }), text]), { w: 500, h: 800 });
    expect(layers[0]).toMatchObject({ frame: { x: 50, y: 50, w: 100, h: 100 }, shape: { radius: 5 } });
    expect(layers[1]).toMatchObject({ frame: { anchor: "top", margin: 20, w: "80%", h: 60 }, style: { size: 50 } });
  });

  it("scales what shapes are drawn with: paths, corner radii, bands, grids, dashes and combined parts", () => {
    const shape = (id: string, shape: object, extra: object = {}) => ({ ...rect(id, { x: 100, y: 100, w: 200, h: 200 }), shape, ...extra }) as Layer;
    const { layers } = reflowArtboard(
      board([
        shape("path", { kind: "path", d: "M0 0h200v200c-10 -20 -30-40-50 1e1A20 40 30 0110 20a20 20 0 1 0 5 5Z" }),
        shape("corners", { kind: "rect", radius: [10, 20, 30, 0] }, { stroke: { paint: "#000000", width: 4, dash: [12, 6] } }),
        shape("arc", { kind: "arc", start: 0, sweep: 90, thickness: 20 }),
        shape("grid", { kind: "grid", columns: 4, rows: 2, gap: 8, radius: 4 }),
        shape("ring", { kind: "compound", parts: [{ shape: { kind: "ellipse" } }, { shape: { kind: "rect", radius: 8 }, frame: { x: 50, y: 50, w: 100, h: 100 }, op: "subtract" }] }),
        // Spans the width, so it stretches: the path follows its box.
        { ...shape("wave", { kind: "path", d: "M0 0L1000 100V200H0Z" }), frame: { x: 0, y: 800, w: 1000, h: 200 } } as Layer,
      ]),
      { w: 1000, h: 500 },
    );
    const [path, corners, arc, grid, ring, wave] = layers.map((l) => (l as Extract<Layer, { type: "shape" }>).shape);
    expect(path).toEqual({ kind: "path", d: "M0 0h100v100c-5 -10 -15 -20 -25 5A10 20 30 0 1 5 10a10 10 0 1 0 2.5 2.5Z" });
    expect(corners).toEqual({ kind: "rect", radius: [5, 10, 15, 0] });
    expect(layers[1]).toMatchObject({ stroke: { width: 2, dash: [6, 3] } });
    expect(arc).toMatchObject({ thickness: 10, sweep: 90 });
    expect(grid).toMatchObject({ gap: 4, radius: 2, columns: 4 });
    expect(ring).toEqual({ kind: "compound", parts: [{ shape: { kind: "ellipse" } }, { shape: { kind: "rect", radius: 4 }, frame: { x: 25, y: 25, w: 50, h: 50 }, op: "subtract" }] });
    expect(wave).toEqual({ kind: "path", d: "M0 0L1000 50V100H0Z" });
  });

  it("scales a text layer's line spacing, first baseline and path", () => {
    const text = {
      id: "t",
      name: "t",
      type: "text",
      content: "Hi all",
      style: { font: "A", size: 100, leading: 120, spaceBefore: 10, spaceAfter: 30 },
      runs: [{ text: "Hi " }, { text: "all", size: 50, leading: 60 }],
      box: { kind: "point", firstBaseline: 80 },
      path: { d: "M0 50Q100 0 200 50", offset: 20 },
      frame: { x: 100, y: 100, w: 200, h: 200 },
    } as unknown as Layer;
    const { layers } = reflowArtboard(board([text]), { w: 500, h: 500 });
    expect(layers[0]).toMatchObject({
      style: { size: 50, leading: 60, spaceBefore: 5, spaceAfter: 15 },
      runs: [{ text: "Hi " }, { size: 25, leading: 30 }],
      box: { firstBaseline: 40 },
      path: { d: "M0 25Q50 0 100 25", offset: 10 },
    });
  });

  it("scales filter sizes with the layout, within each parameter's range", () => {
    const card = { ...rect("card", { x: 100, y: 100, w: 200, h: 200 }), filters: [{ kind: "box-blur", radius: 8 }, { kind: "crystallize", size: 4 }, { kind: "displace", map: "m", scale: [20, 10] }, { kind: "pinch", amount: 50 }] } as Layer;
    const { layers } = reflowArtboard(board([card]), { w: 500, h: 500 });
    expect(layers[0]!.filters).toEqual([{ kind: "box-blur", radius: 4 }, { kind: "crystallize", size: 3 }, { kind: "displace", map: "m", scale: [10, 5] }, { kind: "pinch", amount: 50 }]);
  });

  it("scales Filter Gallery sizes as whole numbers, and frames and flames freely", () => {
    const card = {
      ...rect("card", { x: 100, y: 100, w: 200, h: 200 }),
      filters: [{ kind: "stained-glass", size: 9, border: 3 }, { kind: "angled-strokes", length: 4 }, { kind: "picture-frame", width: 15 }, { kind: "flame", path: [[0.5, 1]], length: 50 }, { kind: "texturizer", relief: 10 }],
    } as Layer;
    const { layers } = reflowArtboard(board([card]), { w: 500, h: 500 });
    expect(layers[0]!.filters).toEqual([
      { kind: "stained-glass", size: 5, border: 2 },
      // Photoshop's smallest stroke length is 3.
      { kind: "angled-strokes", length: 3 },
      { kind: "picture-frame", width: 7.5 },
      { kind: "flame", path: [[0.5, 1]], length: 25 },
      { kind: "texturizer", relief: 10 },
    ]);
  });

  it("scales layer style sizes with the layout", () => {
    const card = { ...rect("card", { x: 100, y: 100, w: 200, h: 200 }), effects: [{ kind: "drop-shadow", distance: 10, size: 20, angle: 90 }, { kind: "bevel", size: 8, soften: 2, depth: 150 }, { kind: "stroke", color: "#000000", width: 4 }] } as Layer;
    const { layers } = reflowArtboard(board([card]), { w: 500, h: 500 });
    expect(layers[0]!.effects).toEqual([{ kind: "drop-shadow", distance: 5, size: 10, angle: 90 }, { kind: "bevel", size: 4, soften: 1, depth: 150 }, { kind: "stroke", color: "#000000", width: 2 }]);
  });

  it("adds and removes artboards through the artboard op", () => {
    const extra = { id: "story", name: "Story", frame: { x: 2000, y: 0, w: 1080, h: 1920 }, layers: [] };
    const added = applyOps(promo, [{ op: "artboard", id: "story", artboard: extra }]).doc;
    expect(added.artboards.map((a) => a.id)).toContain("story");
    expect(applyOps(added, [{ op: "artboard", id: "story", artboard: null }]).doc.artboards).toHaveLength(promo.artboards.length);
    expect(() => applyOps(promo, [{ op: "artboard", id: promo.artboards[0]!.id, artboard: null }])).toThrow(/at least one/);
  });
});
