import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePsd as writeAgPsd, type BlendMode, type LayerEffectsInfo } from "ag-psd";
import { afterEach, describe, expect, it } from "vitest";
import { importPsd } from "../src/index.js";

// Photoshop 2027 saves the blend modes of layer effects by their long names ("multiply"), where older ones
// saved a four-letter code ("Mltp"). Both have to be read: an effect that isn't is lost without a word.

const { BlnM } = createRequire(import.meta.url)("ag-psd/dist/descriptor.js") as { BlnM: { encode: (mode?: string) => string } };
const encode = BlnM.encode;
afterEach(() => void (BlnM.encode = encode));

const LONG: Partial<Record<BlendMode, string>> = {
  normal: "normal", dissolve: "dissolve", darken: "darken", multiply: "multiply", "color burn": "colorBurn", lighten: "lighten", screen: "screen", "color dodge": "colorDodge",
  overlay: "overlay", "soft light": "softLight", "hard light": "hardLight", difference: "difference", exclusion: "exclusion", hue: "hue", saturation: "saturation", color: "color", luminosity: "luminosity",
};

const effectsOf = async (effects: LayerEffectsInfo) => {
  const layer = { name: "Arrow", left: 0, top: 0, right: 4, bottom: 4, imageData: { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(200) }, effects };
  const bytes = Buffer.from(writeAgPsd({ width: 8, height: 8, children: [layer] }, { generateThumbnail: false }) as ArrayBuffer);
  const { doc } = await importPsd(bytes, { id: "fx", assetDir: await mkdtemp(join(tmpdir(), "gesso-fx-")), uriBase: "fx" });
  return doc.artboards[0]!.layers[0]!.effects;
};

describe("layer effects saved by Photoshop 2027", () => {
  it("reads every blend mode by its long name as by its code", async () => {
    for (const [mode, long] of Object.entries(LONG) as Array<[BlendMode, string]>) {
      const effects: LayerEffectsInfo = {
        solidFill: [{ enabled: true, present: true, blendMode: mode, color: { r: 54, g: 103, b: 92 }, opacity: 1 }],
        dropShadow: [{ enabled: true, present: true, blendMode: "multiply", color: { r: 0, g: 0, b: 0 }, opacity: 0.5, angle: 90, distance: { units: "Pixels", value: 3 }, size: { units: "Pixels", value: 5 } }],
      };
      BlnM.encode = encode;
      const before = await effectsOf(effects);
      BlnM.encode = (m) => `BlnM.${LONG[(m ?? "normal") as BlendMode] ?? encode(m).split(".")[1]}`;
      expect(before?.map((e) => e.kind).sort(), mode).toEqual(["color-overlay", "drop-shadow"]);
      expect(await effectsOf(effects), long).toEqual(before);
    }
  });
});
