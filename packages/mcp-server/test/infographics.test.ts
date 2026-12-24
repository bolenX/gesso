import { existsSync } from "node:fs";
import { DocHistory, Patch, type Doc, type Layer } from "@gesso/core";
import { cropRendered, defaultAssetLoader, measure, renderArtboard } from "@gesso/render";
import { writePsd } from "@gesso/psd";
import { describe, expect, it } from "vitest";
import { buildOps } from "../src/recipes.js";
import { loadSkills } from "../src/skills.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const loader = defaultAssetLoader();
const recipes = loadSkills().find((s) => s.name === "infographics")!.recipes!.recipes;
const icon = `<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`;

const frame = { artboard: "a", x: 0, y: 0, w: 600, h: 600 };
/** What each chart needs, and every text it can take. */
const charts: Record<string, { bare: Record<string, unknown>; words: Record<string, unknown> }> = {
  ring: { bare: { percent: 67 }, words: { number: "67%", label: "One" } },
  "ring-pair": { bare: { percents: [10, 90] }, words: { numbers: ["10%", "90%"], labels: ["One", "Two"] } },
  bars: { bare: { values: [26, 13], compare: 20 }, words: { numbers: ["26%", "13%"], labels: ["One", "Two"], compareLabel: "Three" } },
  "unit-grid": { bare: { percent: 5 }, words: { number: "5", label: "One" } },
  dials: { bare: { value: 4.6 }, words: { number: "4.6", label: "One" } },
  "icon-row": { bare: { icons: [icon, icon] }, words: { labels: ["One", "Two"] } },
  "big-number": { bare: { number: "7" }, words: { above: "One", below: "Two" } },
};

async function draw(name: string, params: Record<string, unknown>): Promise<Doc> {
  const doc: Doc = { id: "d", revision: 0, assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } }, artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 600, h: 600 }, background: "#FFFFFF", layers: [] }] };
  const history = new DocHistory(doc, "t");
  history.apply(Patch.parse({ doc: "d", baseRevision: 0, ops: await buildOps(recipes[name]!, { ...frame, ...params }, doc, { loader }) }), "t");
  return history.head;
}
const flat = (layers: Layer[]): Layer[] => layers.flatMap((l) => (l.type === "group" ? [l, ...flat(l.children)] : [l]));
const layersOf = (doc: Doc) => flat(doc.artboards[0]!.layers);
const words = (doc: Doc) => layersOf(doc).flatMap((l) => (l.type === "text" ? [l.content] : [])).sort();

describe.skipIf(!existsSync(SANS))("infographics", () => {
  it("has a recipe for each chart", () => expect(Object.keys(recipes).sort()).toEqual(Object.keys(charts).sort()));

  for (const [name, { bare, words: given }] of Object.entries(charts)) {
    it(`${name} is one named group of live shapes and text, with only the words it was given`, async () => {
      const plain = await draw(name, bare);
      expect(words(plain)).toEqual(name === "big-number" ? ["7"] : []);
      const full = await draw(name, { ...bare, ...given });
      expect(words(full)).toEqual([...Object.values(given).flat(), ...(name === "big-number" ? ["7"] : [])].sort());
      expect(full.artboards[0]!.layers).toHaveLength(1);
      expect(new Set(layersOf(full).map((l) => l.type))).toEqual(new Set(name === "big-number" ? ["group", "text"] : ["group", "shape", "text"]));
      // Photoshop keeps all of it live.
      expect((await writePsd(full, { loader })).warnings).toEqual([]);
    });
  }

  it("keeps bars in proportion, whatever the values", async () => {
    const values = [26, 13, 7.5, 0.4];
    for (const extra of [{}, { compare: 40 }, { max: 100 }, { numbers: ["a", "b", "c", "d"], labels: ["a", "b", "c", "d"] }]) {
      const bars = layersOf(await draw("bars", { values, ...extra })).filter((l) => l.name.startsWith("Bar ")).map((l) => l.frame as { y: number; h: number });
      expect(bars).toHaveLength(4);
      bars.forEach(({ h }, i) => expect(Math.abs(h - (bars[0]!.h * values[i]!) / 26)).toBeLessThan(0.002));
      for (const { y, h } of bars) expect(y + h).toBeCloseTo(bars[0]!.y + bars[0]!.h, 2);
    }
  });

  it("covers exactly the percentage in a ring, round ends or flat", async () => {
    // The share of dark pixels in the ring, all of which is either band or track.
    const dark = async (params: object) => {
      const doc = await draw("ring", { color: "#000000", trackColor: "#FFFFFF", thickness: 60, ...params });
      const image = await renderArtboard(doc, "a", { loader });
      return (255 - measure(cropRendered(image, { x: 0, y: 0, w: 600, h: 600 })).luminance.mean) / 255;
    };
    const whole = await dark({ percent: 100 });
    for (const percent of [10, 50, 67]) expect((await dark({ percent, roundEnds: false })) / whole).toBeCloseTo(percent / 100, 2);
    // Tip to tip, a round-ended band spans the same angle, so it's a little less than the flat one's area.
    const round = (await dark({ percent: 50 })) / whole;
    expect(round).toBeGreaterThan(0.46);
    expect(round).toBeLessThan(0.5);
  });

  it("says what's wrong with impossible numbers", async () => {
    await expect(draw("ring", { percent: 120 })).rejects.toThrow(/"percent" should be 0 to 100, not 120/);
    await expect(draw("bars", { values: [1, -1] })).rejects.toThrow(/at least 0, not -1/);
    await expect(draw("ring-pair", { percents: [1, 2], labels: ["One"] })).rejects.toThrow(/one for each of "percents"/);
    await expect(draw("icon-row", { icons: [icon] })).rejects.toThrow(/2 to 4 items/);
  });
});
