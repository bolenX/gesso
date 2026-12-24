import type { Doc, Layer } from "@gesso/core";
import { readPsd, type LinkedFile } from "ag-psd";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { checkPsd, writePsd } from "../src/index.js";

const noise = Uint8Array.from({ length: 60 * 40 * 3 }, (_, i) => (i * 37 + ((i * i) % 91)) % 256);
const photo = () => sharp(Buffer.from(noise), { raw: { width: 60, height: 40, channels: 3 } });
const image = { id: "image", name: "Image", type: "image", asset: "photo", fit: "fill", frame: { x: 0, y: 0, w: 60, h: 40 } };

/** The embedded file of a smart object that holds `layers`, with `bytes` as its photo. */
async function embedded(bytes: Buffer, layers: object[] = [image], more: object = {}, placed: object = {}) {
  const doc: Doc = {
    id: "d",
    revision: 0,
    assets: { photo: { uri: "photo", kind: "image" } },
    symbols: { shot: { id: "shot", name: "Shot", size: [60, 40], layers: layers as Layer[], ...more } },
    artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 100, h: 60 }, background: "#FFFFFF", layers: [{ id: "s", name: "S", type: "smart", symbol: "shot", frame: { x: 10, y: 10, w: 30, h: 20 }, ...placed } as Layer] }],
  };
  const loader = async () => new Uint8Array(bytes);
  const { bytes: out, flats, known, warnings } = await writePsd(doc, { loader });
  expect((await checkPsd(out, { loader, original: { doc, flats, known } })).problems).toEqual([]);
  const psd = readPsd(out, { useImageData: true });
  return { file: psd.linkedFiles?.[0] as LinkedFile, layer: psd.children![0]!.children!.find((l) => l.name === "S")!.placedLayer!, warnings };
}

describe("a smart object that holds one photo", () => {
  it("carries the photo's own file, as Photoshop does", async () => {
    const jpeg = await photo().jpeg().withMetadata({ density: 300 }).toBuffer();
    const { file, layer } = await embedded(jpeg);
    expect(file).toMatchObject({ name: "Shot.jpg", type: "JPEG" });
    expect(Buffer.from(file.data!).equals(jpeg)).toBe(true);
    expect(layer).toMatchObject({ width: 60, height: 40, resolution: { value: 300, units: "Density" } });
    const png = await photo().png().toBuffer();
    expect((await embedded(png)).file).toMatchObject({ name: "Shot.png", type: expect.stringMatching(/^png ?$/) });
  });

  it("is written as layers when the file alone wouldn't look the same", async () => {
    const jpeg = await photo().jpeg().toBuffer();
    const layered = async (...args: Parameters<typeof embedded>) => expect((await embedded(...args)).file.type).toBe("8BPS");
    await layered(jpeg, [{ ...image, opacity: 0.5 }]);
    await layered(jpeg, [{ ...image, frame: { x: 0, y: 0, w: 30, h: 40 } }]);
    await layered(jpeg, [{ ...image, rotation: 180 }]);
    await layered(jpeg, [image, { id: "dot", name: "Dot", type: "shape", shape: { kind: "ellipse" }, fill: "#FF0000", frame: { x: 5, y: 5, w: 10, h: 10 } }]);
    await layered(await photo().jpeg().withMetadata({ orientation: 3 }).toBuffer());
    await layered(await photo().jpeg().withIccProfile("p3").toBuffer());
    await layered(await photo().webp().toBuffer());
    await layered(await photo().ensureAlpha(0.5).png().toBuffer(), [image], { background: "#0000FF" });
  });
});

describe("a smart object with filters or a bend", () => {
  const look = async (placed: object) => embedded(await photo().jpeg().toBuffer(), [image], {}, placed);

  it("keeps filters Photoshop has as live smart filters", async () => {
    const { layer, warnings } = await look({ filters: [{ kind: "gaussian-blur", radius: 3 }] });
    expect(layer.filter?.list).toMatchObject([{ type: "gaussian blur", filter: { radius: { value: 3 } } }]);
    expect(layer.width).toBe(60);
    expect(warnings).toEqual([]);
  });

  it("keeps the look, as pixels, when Photoshop couldn't redo it, and says so", async () => {
    for (const placed of [{ filters: [{ kind: "glass", size: 6, amount: 4 }] }, { rotation: 20, filters: [{ kind: "motion-blur", angle: 0, distance: 8 }] }]) {
      const { layer, warnings } = await look(placed);
      expect(layer).toBeUndefined();
      expect(warnings.join()).toMatch(/"s".*pixels/);
    }
  });

  it("keeps a warp", async () => {
    const warp = [[[0, 0], [0.5, 0.2], [1, 0]], [[0, 0.5], [0.5, 0.6], [1, 0.5]], [[0, 1], [0.5, 1], [1, 1]]];
    const { layer } = await look({ warp });
    expect(layer?.warp?.style).toBe("custom");
  });
});

it("leaves out files no smart object in the file uses", async () => {
  // The dot is only placed inside the card, so it belongs in the card's file.
  const doc: Doc = {
    id: "d",
    revision: 0,
    assets: {},
    symbols: {
      dot: { id: "dot", name: "Dot", size: [20, 20], layers: [{ id: "c", name: "C", type: "shape", shape: { kind: "ellipse" }, fill: "#CC3300", frame: { x: 0, y: 0, w: 20, h: 20 } }] },
      card: { id: "card", name: "Card", size: [60, 40], layers: [{ id: "in", name: "In", type: "smart", symbol: "dot", frame: { x: 10, y: 10, w: 20, h: 20 } }] },
    },
    artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 100, h: 60 }, background: "#FFFFFF", layers: [{ id: "s", name: "S", type: "smart", symbol: "card", frame: { x: 10, y: 10, w: 60, h: 40 } }] }],
  };
  const { bytes, flats, known } = await writePsd(doc);
  expect((await checkPsd(bytes, { original: { doc, flats, known } })).problems).toEqual([]);
  const files = (data: Uint8Array) => readPsd(data, { useImageData: true }).linkedFiles?.map((f) => f.name);
  expect(files(bytes)).toEqual(["Card.psd"]);
  expect(files(readPsd(bytes, { useImageData: true }).linkedFiles![0]!.data!)).toEqual(["Dot.psd"]);
});
