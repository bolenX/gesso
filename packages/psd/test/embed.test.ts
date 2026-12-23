import type { Doc, Layer } from "@gesso/core";
import { readPsd } from "ag-psd";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { checkPsd, writePsd } from "../src/index.js";

const noise = Uint8Array.from({ length: 60 * 40 * 3 }, (_, i) => (i * 37 + ((i * i) % 91)) % 256);
const photo = () => sharp(Buffer.from(noise), { raw: { width: 60, height: 40, channels: 3 } });
const image = { id: "image", name: "Image", type: "image", asset: "photo", fit: "fill", frame: { x: 0, y: 0, w: 60, h: 40 } };

/** The embedded file of a smart object that holds `layers`, with `bytes` as its photo. */
async function embedded(bytes: Buffer, layers: object[] = [image], more: object = {}) {
  const doc: Doc = {
    id: "d",
    revision: 0,
    assets: { photo: { uri: "photo", kind: "image" } },
    symbols: { shot: { id: "shot", name: "Shot", size: [60, 40], layers: layers as Layer[], ...more } },
    artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 100, h: 60 }, background: "#FFFFFF", layers: [{ id: "s", name: "S", type: "smart", symbol: "shot", frame: { x: 10, y: 10, w: 30, h: 20 } }] }],
  };
  const loader = async () => new Uint8Array(bytes);
  const { bytes: out, flats, known } = await writePsd(doc, { loader });
  expect((await checkPsd(out, { loader, original: { doc, flats, known } })).problems).toEqual([]);
  const psd = readPsd(out, { useImageData: true });
  return { file: psd.linkedFiles![0]!, layer: psd.children![0]!.children!.find((l) => l.name === "S")!.placedLayer! };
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
