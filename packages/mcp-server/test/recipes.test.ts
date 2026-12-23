import { existsSync } from "node:fs";
import type { Doc } from "@gesso/core";
import { defaultAssetLoader } from "@gesso/render";
import { describe, expect, it } from "vitest";
import { buildOps, type Recipe } from "../src/recipes.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const doc: Doc = { id: "d", revision: 0, assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } }, artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 400, h: 300 }, layers: [] }] };
const run = async (recipe: Partial<Recipe>, params: Record<string, unknown> = {}) =>
  (await buildOps({ description: "", params: {}, ops: [], ...recipe }, params, doc, { loader: defaultAssetLoader(), svg: async (source) => (source.startsWith("<") ? source : `<svg viewBox="0 0 10 10"><path d="M0 0h10v10z"/></svg>`) })) as unknown as Array<Record<string, unknown>>;

describe("the recipe language", () => {
  it("repeats an op over a list, with each item and its number", async () => {
    const ops = await run({ params: { values: { type: "numbers", description: "" }, labels: { type: "strings", description: "" } }, ops: [{ forEach: "{{values}}", v: "{{each}}", i: "{{i}}", label: "{{labels[i]}}", h: "{{= each / max(values) * 100}}" }] }, { values: [13, 26], labels: ["A", "B"] });
    expect(ops).toEqual([{ v: 13, i: 0, label: "A", h: 50 }, { v: 26, i: 1, label: "B", h: 100 }]);
  });

  it("counts a text's characters", async () => {
    expect(await run({ params: { t: { type: "string", description: "" } }, ops: [{ n: "{{= count(t) * 2}}" }] }, { t: "67%" })).toEqual([{ n: 6 }]);
  });

  it("compares numbers as 1 or 0", async () => {
    expect(await run({ params: { n: { type: "number", description: "" } }, ops: [{ if: "{{= n > 3}}", a: "{{= 10 * (n <= 5) + (n < 4) + (n >= 9)}}" }] }, { n: 5 })).toEqual([{ a: 10 }]);
    expect(await run({ params: {}, ops: [{ if: "{{= 2 > 3}}", a: 1 }] })).toEqual([]);
  });

  it("doesn't change a list by reading it", async () => {
    expect(await run({ params: { v: { type: "numbers", description: "" } }, ops: [{ a: "{{= max(v, 50)}}" }, { v: "{{v}}" }] }, { v: [1, 2] })).toEqual([{ a: 50 }, { v: [1, 2] }]);
  });

  it("does sums over lists, and says when a list is too short", async () => {
    const recipe = { params: { v: { type: "numbers" as const, description: "" }, labels: { type: "strings" as const, description: "" } }, ops: [{ a: "{{= sum(v) + count(v) * 10 - min(v, 2)}}", b: "{{= v[1] - v[0]}}", c: "{{labels[2]}}" }] };
    expect(await run({ ...recipe, ops: [{ a: recipe.ops[0]!.a, b: recipe.ops[0]!.b }] }, { v: [3, 4], labels: [] })).toEqual([{ a: 25, b: 1 }]);
    await expect(run(recipe, { v: [1, 2], labels: ["one", "two"] })).rejects.toThrow(/"labels" has 2 items, so there's no number 3/);
  });

  it("leaves out what's optional, with if and unless", async () => {
    const recipe = { params: { label: { default: null, description: "" } }, ops: [{ if: "{{label}}", text: "{{label}}" }, { unless: "{{label}}", bare: true }] };
    expect(await run(recipe)).toEqual([{ bare: true }]);
    expect(await run(recipe, { label: "Hi" })).toEqual([{ text: "Hi" }]);
    // A number that's nothing: dividers go before every item but the first.
    expect(await run({ params: {}, ops: [{ repeat: 3, if: "{{= i}}", n: "{{i}}" }] })).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("works out defaults and named values from the parameters before them", async () => {
    const recipe = { params: { w: { type: "number" as const, description: "" }, size: { type: "number" as const, default: "{{= w * 0.1}}", description: "" } }, let: { half: "{{= w / 2}}", quarter: "{{= half / 2}}" }, ops: [{ size: "{{size}}", q: "{{quarter}}" }] };
    expect(await run(recipe, { w: 200 })).toEqual([{ size: 20, q: 50 }]);
    expect(await run(recipe, { w: 200, size: 7 })).toEqual([{ size: 7, q: 50 }]);
  });

  it("counts what's left out as nothing, and falls back", async () => {
    const recipe = { params: { label: { type: "string" as const, default: null, description: "" }, on: { type: "boolean" as const, default: true, description: "" }, colors: { type: "colors" as const, default: null, description: "" }, color: { type: "color" as const, default: "#111111", description: "" }, extra: { type: "number" as const, default: null, description: "" } }, ops: [{ h: "{{= 100 - has(label) * 40 + on * 5 + max(2, extra)}}", fill: "{{colors[0] | color}}" }] };
    expect(await run(recipe)).toEqual([{ h: 107, fill: "#111111" }]);
    expect(await run(recipe, { label: "Hi", on: false, colors: ["#222222"], extra: 9 })).toEqual([{ h: 69, fill: "#222222" }]);
    await expect(run({ params: { on: { type: "boolean", description: "" } }, ops: [{ a: 1 }] }, { on: "yes" })).rejects.toThrow(/"on" should be true or false, not "yes"/);
  });

  it("checks numbers, choices and lists against their limits", async () => {
    const ops = [{ x: 1 }];
    const of = (param: object, value: unknown) => run({ params: { p: { description: "", ...param } }, ops }, { p: value });
    await expect(of({ type: "number", min: 0, max: 100 }, 101)).rejects.toThrow(/"p" should be 0 to 100, not 101/);
    await expect(of({ type: "number", min: 1 }, 0)).rejects.toThrow(/"p" should be at least 1, not 0/);
    await expect(of({ type: "number", integer: true }, 2.5)).rejects.toThrow(/"p" should be a whole number, not 2.5/);
    await expect(of({ options: ["round", "butt"] }, "square")).rejects.toThrow(/"p" should be "round" or "butt", not "square"/);
    await expect(of({ type: "numbers", min: 0 }, [1, -2])).rejects.toThrow(/"p\[1\]" should be at least 0, not -2/);
    await expect(of({ type: "numbers" }, ["67%"])).rejects.toThrow(/"p\[0\]" should be a number, not "67%"/);
    await expect(of({ type: "strings", minItems: 2, maxItems: 4 }, ["a"])).rejects.toThrow(/"p" needs 2 to 4 items, not 1/);
    await expect(of({ type: "strings", items: "values" }, ["a"])).rejects.toThrow(/no parameter "values"/);
  });

  it("wants lists that go together to be as long", async () => {
    const recipe = { params: { values: { type: "numbers" as const, description: "" }, labels: { type: "strings" as const, items: "values", default: null, description: "" } }, ops: [{ x: 1 }] };
    await expect(run(recipe, { values: [1, 2], labels: ["one"] })).rejects.toThrow(/"labels" needs one for each of "values": 2, not 1/);
    expect(await run(recipe, { values: [1, 2] })).toEqual([{ x: 1 }]);
  });

  it.skipIf(!existsSync(SANS))("knows a font's capital height, and takes the document's first font", async () => {
    const recipe = { params: { font: { type: "font" as const, default: null, description: "" } }, ops: [{ font: "{{font}}", cap: "{{= font.cap * 100}}" }] };
    for (const given of [{}, { font: "DejaVu Sans" }]) {
      const [op] = await run(recipe, given);
      expect(op!.font).toBe("DejaVu Sans");
      expect(op!.cap as number).toBeGreaterThan(70);
      expect(op!.cap as number).toBeLessThan(76);
    }
    await expect(run(recipe, { font: "Nowhere" })).rejects.toThrow(/font "Nowhere".*isn't in the document.*font_list/);
  });

  it("draws an icon as live shapes", async () => {
    const [op] = await run({ params: { icon: { description: "" } }, ops: [{ op: "svg", into: "#a", svg: "{{icon}}", layer: { id: "icon", name: "Icon", meta: { tags: ["icon"] }, frame: { x: 10, y: 20, w: 40, h: 40 } }, color: "#FF0000" }] }, { icon: `<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>` });
    expect(op).toMatchObject({ op: "insert", into: "#a", layer: { id: "icon", name: "Icon", type: "shape", fill: "#FF0000", meta: { tags: ["icon"] } } });
  });
});
