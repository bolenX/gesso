import { existsSync } from "node:fs";
import type { Doc, Layer } from "@gesso/core";
import { describe, expect, it } from "vitest";
import { renderArtboard, settleDoc, textFit, writePdf, writeSvg, type TextFit } from "../src/index.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
/** Openly licensed, with every feature Gesso sets; CI installs it. */
const CARLITO = "/usr/share/fonts/truetype/crosextra/Carlito-Regular.ttf";

const board = (layers: object[], size = { w: 800, h: 600 }): Doc => ({
  id: "t",
  revision: 0,
  assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" }, ...(existsSync(CARLITO) ? { carlito: { uri: CARLITO, kind: "font", family: "Carlito" } } : {}) },
  artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, ...size }, layers: layers.map((l) => ({ name: "n", ...l })) as Layer[] }],
});
const text = (id: string, content: string, extra: object = {}, style: object = {}) => ({ id, type: "text", content, style: { font: "DejaVu Sans", size: 60, ...style }, box: { kind: "area" }, frame: { x: 50, y: 50, w: 700, h: 300 }, ...extra });
const fitOf = async (doc: Doc, id = "t"): Promise<TextFit> => (await textFit(doc, "a")).find((f) => f.layer === id)!;

/** The box around what's drawn of some layers, to a quarter of a pixel. */
async function drawnInk(doc: Doc, ids: string[]) {
  const s = 4;
  const settled = await settleDoc(doc);
  const keep = (layers: Layer[]): Layer[] => layers.flatMap((l) => (ids.includes(l.id) ? [l] : l.type === "group" ? [{ ...l, children: keep(l.children) }] : []));
  const { pixels, width, height } = await renderArtboard({ ...settled, artboards: [{ ...settled.artboards[0]!, layers: keep(settled.artboards[0]!.layers) }] }, "a", { scale: s });
  let [l, t, r, b] = [width, height, 0, 0];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (pixels[(y * width + x) * 4 + 3]! > 100) [l, t, r, b] = [Math.min(l, x), Math.min(t, y), Math.max(r, x + 1), Math.max(b, y + 1)];
  return { x: l / s, y: t / s, w: (r - l) / s, h: (b - t) / s };
}
const near = (a: object, b: object, within = 0.6) => {
  for (const [k, v] of Object.entries(b)) expect(Math.abs((a as Record<string, number>)[k]! - v), `${k}: ${JSON.stringify(a)} against ${JSON.stringify(b)}`).toBeLessThanOrEqual(within);
};

describe.skipIf(!existsSync(SANS))("letter-spacing", () => {
  const starts = async (box: object, style: object) => (await fitOf(board([text("t", "Hello\nHello", { box }, { features: { kern: false }, ...style })]))).lines!.map((l) => l.ink!.x);

  it("starts lines where Photoshop does: at the edge, with the space after each letter", async () => {
    const placed = { kind: "area", firstBaseline: "cap-height" };
    const plain = await starts(placed, {});
    for (const [i, x] of (await starts(placed, { tracking: 200 })).entries()) expect(x).toBeCloseTo(plain[i]!, 1);
  });

  it("stays put in Gesso's own layout, where saved documents have half a space first", async () => {
    const [plain, tracked] = [await starts({ kind: "area" }, {}), await starts({ kind: "area" }, { tracking: 200 })];
    expect(tracked[0]! - plain[0]!).toBeCloseTo(6, 1);
    expect(tracked[1]! - plain[1]!).toBeCloseTo(6, 1);
    // Paragraph spacing places lines one by one; it mustn't move them sideways.
    expect((await starts({ kind: "area" }, { tracking: 200, spaceAfter: 10 }))[1]).toBeCloseTo(tracked[1]!, 1);
  });

  it("centres and right-aligns the same in both", async () => {
    for (const align of ["center", "end"]) {
      const [own, placed] = [await starts({ kind: "area" }, { tracking: 200, align }), await starts({ kind: "area", firstBaseline: "cap-height" }, { tracking: 200, align })];
      expect(placed[0]).toBeCloseTo(own[0]!, 1);
    }
  });
});

describe.skipIf(!existsSync(SANS))("text features", () => {
  const width = async (content: string, style: object, extra: object = {}) => (await fitOf(board([text("t", content, extra, style)]))).ink!.w;

  it("switches kerning and ligatures off, for a layer or a stretch of it", async () => {
    const kerned = await width("AVAVAV", {});
    const loose = await width("AVAVAV", { features: { kern: false } });
    expect(loose).toBeGreaterThan(kerned + 5);
    expect(await width("AVAVAV", {}, { runs: [{ text: "AVAVAV", features: { kern: false } }] })).toBeCloseTo(loose, 1);
    // A stretch adds to the layer's own.
    expect(await width("AVAVAV", { features: { kern: false } }, { runs: [{ text: "AVAVAV", features: { kern: true } }] })).toBeCloseTo(kerned, 1);
    const ffi = (features: object) => renderArtboard(board([text("t", "office", {}, { features })]), "a").then((r) => Buffer.from(r.pixels).toString("base64"));
    expect(await ffi({ liga: false })).not.toBe(await ffi({}));
  });

  it("says when tracking keeps ligatures from joining", async () => {
    const { warnings } = await renderArtboard(board([text("t", "office", {}, { tracking: 40, features: { liga: true } })]), "a");
    expect(warnings).toEqual([expect.stringContaining("without their ligatures")]);
  });

  it.skipIf(!existsSync(CARLITO))("draws stylistic sets, figures and fractions the font has", async () => {
    const inkAt = (content: string, features?: object) => renderArtboard(board([text("t", content, {}, { font: "Carlito", ...(features ? { features } : {}) })]), "a").then((r) => Buffer.from(r.pixels).toString("base64"));
    expect(await inkAt("1/2 cup", { frac: true })).not.toBe(await inkAt("1/2 cup"));
    expect(await inkAt("a g y", { ss01: true, ss02: true, ss03: true, ss04: true })).not.toBe(await inkAt("a g y"));
    // Off is how these start, so it changes nothing.
    expect(await inkAt("1/2 cup", { frac: false, tnum: false })).toBe(await inkAt("1/2 cup"));
  });

  it("writes them to SVG, and draws them in a PDF", async () => {
    const doc = board([text("t", "AVAVAV fi", { runs: [{ text: "AVAVAV " }, { text: "fi", features: { liga: false } }] }, { features: { kern: false, tnum: true } })]);
    const { svg } = await writeSvg(doc, "a");
    expect(svg).toContain(`font-feature-settings:'kern' 0,'tnum' 1`);
    expect(svg).toContain(`font-feature-settings:'kern' 0,'tnum' 1,'liga' 0`);
    const plain = await writePdf(board([text("t", "AVAVAV fi")]));
    const set = await writePdf(doc);
    expect(set.warnings).toEqual([]);
    // Letters without kerning need no adjustments between them, so the two pages' text differs.
    expect(Buffer.from(set.bytes).equals(Buffer.from(plain.bytes))).toBe(false);
  });
});

describe.skipIf(!existsSync(SANS))("paragraph spacing", () => {
  const baselines = async (style: object, extra: object = {}, content = "One\nTwo\nThree and a few more words that wrap onto another line") => (await fitOf(board([text("t", content, extra, { size: 40, leading: 50, ...style })]))).lines.map((l) => l.baseline!);

  for (const [name, box] of [["Gesso's layout", { kind: "area" }], ["Photoshop's layout", { kind: "area", firstBaseline: "cap-height" }], ["point text", { kind: "point", firstBaseline: 40 }]] as const) {
    it(`adds space between paragraphs, not above, below or within them (${name})`, async () => {
      const before = await baselines({}, { box });
      const after = await baselines({ spaceBefore: 12, spaceAfter: 8 }, { box });
      const moved = after.map((y, i) => Math.round((y - before[i]!) * 100) / 100);
      expect(moved).toEqual([0, 20, 40, 40].slice(0, before.length));
    });
  }

  it("leaves a soft line break (Shift+Return) inside its paragraph", async () => {
    const plain = await baselines({}, {}, "One\u2028Two\nThree");
    const spaced = await baselines({ spaceAfter: 30 }, {}, "One\u2028Two\nThree");
    expect(spaced.map((y, i) => Math.round(y - plain[i]!))).toEqual([0, 0, 30]);
  });

  it("counts towards the text's height and draws where it's measured", async () => {
    const doc = board([text("t", "One\nTwo\nThree", { frame: { x: 50, y: 50, w: 700, h: 160 } }, { size: 40, leading: 50, spaceAfter: 30 })]);
    const fit = await fitOf(doc);
    expect(fit.overflow).toBeGreaterThan(40);
    expect((await renderArtboard(doc, "a")).warnings).toEqual(['text "t" overflows its box']);
    near(fit.ink!, await drawnInk(doc, ["t"]));
  });
});

describe.skipIf(!existsSync(SANS))("textFit", () => {
  it("reports each line's words, ink and baseline as they are drawn", async () => {
    for (const box of [{ kind: "area" }, { kind: "area", firstBaseline: "cap-height" }]) {
      for (const align of ["start", "center", "end"]) {
        const doc = board([text("t", "Jumping foxes play\nagain", { box, frame: { x: 50, y: 50, w: 420, h: 300 } }, { align })]);
        const fit = await fitOf(doc);
        expect(fit.lines.map((l) => [l.text, l.ended])).toEqual([["Jumping", false], ["foxes play", true], ["again", true]].slice(0, 3));
        near(fit.ink!, await drawnInk(doc, ["t"]));
        expect(fit.overflow).toBeUndefined();
      }
    }
  });

  it("gives the drawn size once text has shrunk to fit", async () => {
    const fit = await fitOf(board([text("t", "Quite a lot of words to fit", { box: { kind: "area", shrinkToFit: true }, frame: { x: 0, y: 0, w: 300, h: 80 } })]));
    expect(fit.size).toBeLessThan(60);
    expect(fit.overflow).toBeUndefined();
  });

  it("follows groups and rotation", async () => {
    const doc = board([{ id: "g", type: "group", frame: { x: 100, y: 80, w: 500, h: 400 }, rotation: 10, children: [{ name: "t", ...text("t", "Turned", { rotation: 30, frame: { x: 20, y: 60, w: 400, h: 100 } }) }] }]);
    const fit = await fitOf(doc);
    // The box around a turned box is a little larger than the letters' own.
    const ink = await drawnInk(doc, ["t"]);
    expect(fit.ink!.x).toBeLessThanOrEqual(ink.x + 0.5);
    expect(fit.ink!.x + fit.ink!.w).toBeGreaterThanOrEqual(ink.x + ink.w - 0.5);
    near(fit.ink!, ink, 16);
  });
});

describe.skipIf(!existsSync(SANS))("placing a layer after a text's last word", () => {
  const word = (extra: object = {}, style: object = {}) => ({ ...text("word", "care", { frame: { x: 0, y: 0, w: 300, h: 100 }, after: { layer: "t", gap: 22 }, ...extra }, { size: 90, ...style }) });
  const end = (f: TextFit) => f.lines.at(-1)!.ink!.x + f.lines.at(-1)!.ink!.w;

  it("starts its ink a gap past the last line's, on the same baseline", async () => {
    for (const box of [{ kind: "area" }, { kind: "area", firstBaseline: "cap-height" }, { kind: "point" }]) {
      for (const align of ["start", "center"]) {
        const doc = board([text("t", "The new economy\nof", { box: { kind: "area" } }), word({ box }, { align })]);
        const [t, w] = [await fitOf(doc), await fitOf(doc, "word")];
        expect(w.ink!.x - end(t)).toBeCloseTo(22, 1);
        expect(w.lines[0]!.baseline).toBeCloseTo(t.lines.at(-1)!.baseline!, 1);
        // And it's drawn there.
        const [a, b] = [await drawnInk(doc, ["t"]), await drawnInk(doc, ["word"])];
        near(w.ink!, b);
        expect(b.y + b.h).toBeGreaterThan(a.y + a.h - 15);
      }
    }
  });

  it("moves when the text changes, wraps or is moved", async () => {
    const at = async (content: string, extra: object = {}) => {
      const doc = board([word(), text("t", content, extra)]);
      const [t, w] = [await fitOf(doc), await fitOf(doc, "word")];
      expect(w.ink!.x - end(t)).toBeCloseTo(22, 1);
      return w.ink!;
    };
    const short = await at("Hi");
    expect((await at("Hello")).x).toBeGreaterThan(short.x + 50);
    expect((await at("Hello", { frame: { x: 90, y: 150, w: 700, h: 300 } })).y - short.y).toBeCloseTo(100, 1);
    // Wrapped onto a second line, it follows that one.
    expect((await at("Hello to all", { frame: { x: 50, y: 50, w: 300, h: 300 } })).y).toBeGreaterThan(short.y + 50);
  });

  it("works across groups, in a chain, and for layers that aren't text", async () => {
    const doc = board([
      { id: "g", type: "group", frame: { x: 30, y: 40, w: 700, h: 300 }, children: [{ name: "t", ...text("t", "Big") }] },
      word(),
      { id: "dot", type: "shape", shape: { kind: "ellipse" }, fill: "#000000", frame: { x: 0, y: 0, w: 20, h: 20 }, after: { layer: "word", gap: 10 } },
      { id: "h", type: "group", frame: { x: 200, y: 200, w: 100, h: 100 }, children: [{ id: "bar", name: "bar", type: "shape", shape: { kind: "rect" }, fill: "#000000", frame: { x: 5, y: 5, w: 4, h: 60 }, after: { layer: "t", gap: 5 } }] },
    ]);
    const [t, w] = [await fitOf(doc), await fitOf(doc, "word")];
    expect(t.ink!.x).toBeGreaterThan(80);
    expect(w.ink!.x - end(t)).toBeCloseTo(22, 1);
    near(await drawnInk(doc, ["dot"]), { x: end(w) + 10, y: w.lines[0]!.baseline! - 20, w: 20, h: 20 }, 0.3);
    near(await drawnInk(doc, ["bar"]), { x: end(t) + 5, y: t.lines[0]!.baseline! - 60, w: 4, h: 60 }, 0.3);
  });

  it("goes to the left of right-to-left text", async () => {
    const doc = board([text("t", "سلام", { direction: "rtl" }), word()]);
    const [t, w] = [await fitOf(doc), await fitOf(doc, "word")];
    expect(t.ink!.x - (w.ink!.x + w.ink!.w)).toBeCloseTo(22, 1);
  });

  it("is in the same place in SVG", async () => {
    const doc = board([text("t", "The new"), word()]);
    const { svg } = await writeSvg(doc, "a");
    const xs = [...svg.matchAll(/<tspan x="([\d.]+)" y="([\d.]+)"/g)].map((m) => m.slice(1).map(Number));
    const w = await fitOf(doc, "word");
    expect(xs[1]![1]).toBeCloseTo(xs[0]![1]!, 1);
    expect(Math.abs(xs[1]![0]! - w.ink!.x)).toBeLessThan(10);
  });
});

describe.skipIf(!existsSync(SANS))("capTop", () => {
  it("is the top of a capital, whatever the letters, the layout and the leading", async () => {
    const top = async (content: string, box: object, style: object) => (await fitOf(board([text("t", content, { box }, style)]))).capTop!;
    // A capital H's own ink starts there.
    const h = await fitOf(board([text("t", "H", {}, { leading: 90 })]));
    expect(h.capTop).toBeCloseTo(h.ink!.y, 0);
    expect(await top("oxo", { kind: "area" }, { leading: 90 })).toBeCloseTo(h.capTop!, 1);
    // Photoshop's layout puts it at the top of the box.
    expect(await top("Åp", { kind: "area", firstBaseline: "cap-height" }, {})).toBeCloseTo(50, 1);
    const turned = await fitOf(board([text("t", "H", { rotation: 20 })]));
    expect(turned.capTop).toBeUndefined();
  });
});
