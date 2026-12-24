import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Doc, Layer } from "@gesso/core";
import { cellDifference, renderArtboard } from "@gesso/render";
import { readPsd, writePsdUint8Array, type Layer as PsdLayer, type Psd } from "ag-psd";
import { describe, expect, it } from "vitest";
import { checkPsd, checkStructure, importPsd, writePsd } from "../src/index.js";

const board = (layers: Layer[], id = "a", x = 0): Doc["artboards"][number] => ({ id, name: id.toUpperCase(), frame: { x, y: 0, w: 200, h: 120 }, background: "#F3EDE4", layers });
const doc = (...artboards: Doc["artboards"]): Doc => ({ id: "check", revision: 0, assets: {}, artboards });
const rect = (id: string, x: number, fill: string, more: object = {}): Layer => ({ id, name: id, type: "shape", shape: { kind: "rect" }, fill, frame: { x, y: 20, w: 60, h: 80 }, ...more }) as Layer;
const whole = { x: 0, y: 0, w: 200, h: 120 };
const leftHalf = { kind: "vector" as const, shape: { kind: "rect" as const }, frame: { x: 0, y: 0, w: 100, h: 120 } };

const reopen = async (bytes: Uint8Array) => (await importPsd(bytes, { id: "back", assetDir: await mkdtemp(join(tmpdir(), "gesso-health-")), uriBase: "back" })).doc;
const problems = async (d: Doc) => {
  const { bytes, flats, known } = await writePsd(d);
  return checkPsd(bytes, { original: { doc: d, flats, known } });
};

describe("a PSD opened again looks as it did", () => {
  it("keeps the masks of adjustment layers and groups", async () => {
    const d = doc(
      board([
        rect("red", 10, "#D04030"),
        rect("blue", 120, "#3060D0"),
        { id: "grey", name: "Grey", type: "adjustment", adjustment: { kind: "hue-saturation", hue: 0, saturation: -100, lightness: 0 }, mask: leftHalf, frame: whole } as Layer,
        { id: "g", name: "G", type: "group", mask: leftHalf, frame: whole, children: [rect("low", 80, "#20A060", { frame: { x: 80, y: 60, w: 60, h: 40 } })] } as Layer,
      ]),
    );
    const { bytes } = await writePsd(d);
    const layers = (await reopen(bytes)).artboards[0]!.layers;
    expect(layers.find((l) => l.id === "grey")?.mask?.kind).toBe("raster");
    expect(layers.find((l) => l.id === "g")?.mask?.kind).toBe("raster");
    expect((await problems(d)).problems).toEqual([]);
  });

  it("writes a filter Photoshop has on a shape as a live smart filter, and others as pixels", async () => {
    const d = doc(
      board([
        rect("grain", 10, "#808080", { filters: [{ kind: "noise", amount: 0.3, monochrome: true }] }),
        rect("soft", 100, "#3060D0", { filters: [{ kind: "motion-blur", angle: 0, distance: 12 }] }),
      ]),
    );
    const { bytes, warnings } = await writePsd(d);
    const [, grain, soft] = readPsd(bytes, { useImageData: true }).children![0]!.children as [PsdLayer, PsdLayer, PsdLayer];
    expect(grain.vectorFill, "a plain shape would lose the grain").toBeUndefined();
    expect(warnings.join()).toMatch(/shape "grain".*noise.*pixels/);
    expect(soft.placedLayer?.filter?.list.map((f) => f.type)).toEqual(["motion blur"]);
    expect((await problems(d)).problems).toEqual([]);
  });

  it("keeps text with a filter live inside a smart object, uncut", async () => {
    const font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
    if (!existsSync(font)) return;
    const text = { id: "t", name: "T", type: "text", content: "Jolly", style: { font: "DejaVu Sans Bold", size: 60, fill: "#111110" }, filters: [{ kind: "gaussian-blur", radius: 2 }], box: { kind: "area", firstBaseline: 44 }, frame: { x: 20, y: 30, w: 120, h: 50 } } as Layer;
    const d: Doc = { ...doc(board([text])), assets: { f: { uri: font, kind: "font", family: "DejaVu Sans Bold", postscriptName: "DejaVuSans-Bold" } } };
    const { bytes } = await writePsd(d);
    const psd = readPsd(bytes, { useImageData: true });
    const layer = psd.children![0]!.children!.find((l) => l.name === "T")!;
    expect(layer.placedLayer?.filter?.list.map((f) => f.type)).toEqual(["gaussian blur"]);
    const inner = readPsd(psd.linkedFiles![0]!.data!, { useImageData: true });
    expect(inner.children![0]!.text?.text).toBe("Jolly");
    expect((await problems(d)).problems).toEqual([]);
  });
});

describe("checkPsd", () => {
  const two = doc(board([rect("one", 10, "#D04030")]), board([rect("two", 10, "#3060D0")], "b", 320));

  it("passes a good file and says what it looked at", async () => {
    const report = await problems(two);
    expect(report).toMatchObject({ ok: true, problems: [] });
    expect(report.passed.join("\n")).toMatch(/2 artboards.*\n.*layers.*\n.*\n.*looks the same/);
  });

  it("refuses a file that lost a layer", async () => {
    const { flats } = await writePsd(two);
    const less = doc(two.artboards[0]!, board([], "b", 320));
    const report = await checkPsd((await writePsd(less)).bytes, { original: { doc: two, flats, known: {} } });
    expect(report.ok).toBe(false);
    expect(report.problems.join()).toMatch(/artboard "b" looks different.*x 0–\d+/);
  });

  it("says so, without refusing, when a difference was expected", async () => {
    const { flats } = await writePsd(two);
    const less = doc(two.artboards[0]!, board([], "b", 320));
    const report = await checkPsd((await writePsd(less)).bytes, { original: { doc: two, flats, known: { b: ['group "x" is warped'] } } });
    expect(report.ok).toBe(true);
    expect(report.notes.join()).toMatch(/artboard "b" looks different.*group "x" is warped/);
  });

  // Files as a hand-made edit could leave them.
  const image = { width: 4, height: 4, data: new Uint8Array(64).fill(255) };
  const pixel = (name: string, more: object = {}): PsdLayer => ({ name, left: 0, top: 0, right: 4, bottom: 4, imageData: image, ...more });
  const place = (id: string, placed: string) => ({ id, placed, type: "raster" as const, transform: [0, 0, 4, 0, 4, 4, 0, 4], width: 4, height: 4 });
  const [A, B, C] = ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "33333333-3333-3333-3333-333333333333"];
  const linked = (id: string, name: string) => ({ id, name, type: "png ", data: new Uint8Array([1, 2, 3, 4]) });
  const psd = (more: Partial<Psd>) => checkStructure(writePsdUint8Array({ width: 40, height: 20, imageData: { width: 40, height: 20, data: new Uint8Array(3200).fill(255) }, ...more } as Psd, { noBackground: true })).problems;
  const area = (left: number, right: number, name = `Board ${left}`): PsdLayer => ({ name, artboard: { rect: { top: 0, left, bottom: 20, right } }, children: [pixel("p")] });

  it("counts the artboards in the header", () => {
    expect(psd({ artboards: { count: 2 }, children: [area(0, 20), area(20, 40)] })).toEqual([]);
    expect(psd({ artboards: { count: 6 }, children: [area(0, 20), area(20, 40)] })).toEqual(["its header counts 6 artboards, but it has 2"]);
    expect(psd({ children: [area(0, 20)] })).toEqual(["its header counts no artboards, but it has 1"]);
  });

  it("wants artboards with an area, on the canvas", () => {
    expect(psd({ artboards: { count: 1 }, children: [area(20, 20, "Flat")] }).join()).toMatch(/"Flat" has no area/);
    expect(psd({ artboards: { count: 1 }, children: [area(20, 60, "Wide")] }).join()).toMatch(/"Wide" reaches outside the 40×20 canvas/);
  });

  it("finds smart objects without a file, and files and filters without a smart object", () => {
    const smart = pixel("Photo", { placedLayer: place(A!, B!) });
    expect(psd({ children: [smart], linkedFiles: [linked(A!, "photo.png")] })).toEqual([]);
    expect(psd({ children: [smart] })).toEqual(['smart object "Photo" has no embedded file']);
    expect(psd({ children: [smart], linkedFiles: [linked(A!, "photo.png"), linked(C!, "old.png")] })).toEqual(['it still carries "old.png", which no smart object uses']);
    expect(psd({ children: [smart], linkedFiles: [{ ...linked(A!, "photo.png"), data: new Uint8Array() }] })).toEqual(['smart object "Photo" has an empty embedded file, "photo.png"']);
    const mask = { id: C!, top: 0, left: 0, bottom: 4, right: 4, depth: 8, channels: [] };
    expect(psd({ children: [smart], linkedFiles: [linked(A!, "photo.png")], filterEffectsMasks: [mask] } as never).join()).toMatch(/smart-filter data \(33333333-.*isn't there/);
  });

  it("wants an id per layer", () => {
    // ag-psd gives a second layer with the same id a new one, so the ids are made equal in the bytes.
    const bytes = writePsdUint8Array({ width: 40, height: 20, children: [pixel("One", { id: 7 }), pixel("Two", { id: 8 })] }, { noBackground: true });
    const at = Buffer.from(bytes).indexOf(Buffer.from("8BIMlyid\0\0\0\x04\0\0\0\x08", "latin1"));
    expect(at).toBeGreaterThan(0);
    bytes[at + 15] = 7;
    expect(checkStructure(bytes).problems).toEqual(['layers "One" and "Two" share the id 7']);
  });

  it("looks inside embedded files too", () => {
    const inner = writePsdUint8Array({ width: 40, height: 20, artboards: { count: 3 }, children: [area(0, 20)] }, { noBackground: true });
    expect(psd({ children: [pixel("Photo", { placedLayer: place(A!, B!) })], linkedFiles: [{ ...linked(A!, "card.psd"), type: "8BPS", data: inner }] })).toEqual(['in embedded "card.psd": its header counts 3 artboards, but it has 1']);
  });

  it("refuses a file that's cut short or isn't a PSD", async () => {
    const { bytes } = await writePsd(two);
    for (const cut of [10, 60, Math.round(bytes.length / 2)]) expect(checkStructure(bytes.slice(0, cut)).problems.join(), `cut at ${cut}`).toMatch(/can't be read/);
    expect(checkStructure(new Uint8Array(200)).problems.join()).toMatch(/isn't a Photoshop file/);
  });
});

it("cellDifference ignores a half-pixel shift and sees a missing shape", async () => {
  const at = (x: number) => renderArtboard(doc(board([rect("r", x, "#D04030")])), "a");
  const [a, shifted, gone] = [await at(20), await at(20.5), await renderArtboard(doc(board([])), "a")];
  expect(cellDifference(a, shifted)).toMatchObject({ share: 0 });
  expect(cellDifference(a, gone).share).toBeGreaterThan(0.15);
});
