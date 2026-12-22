import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Doc, Layer, TextLayer } from "@gesso/core";
import { renderArtboard, writeSvg } from "@gesso/render";
import { readPsd, writePsd as writeAgPsd, type Layer as PsdLayer } from "ag-psd";
import { describe, expect, it } from "vitest";
import { importPsd, writePsd } from "../src/index.js";

// Text has to land where Photoshop puts it. In a text box the first baseline sits one letter height below
// the top of the box, whatever the leading; every next line is one leading down. Which letter depends on
// the file: a "d" in files saved by Photoshop up to 2026, a capital in those from 2027, which also gives
// that setting to text from files without one, such as Gesso's.

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const fonts: Record<string, { uri: string; family: string }> = { DejaVuSans: { uri: SANS, family: "DejaVu Sans" }, "DejaVuSans-Bold": { uri: BOLD, family: "DejaVu Sans Bold" } };
/** The height of DejaVu Sans's "d" and "H", from its outlines: 1556 and 1493 of 2048 units. */
const D = 1556 / 2048;
const CAP = 1493 / 2048;

type Text = NonNullable<PsdLayer["text"]>;
const black = { r: 0, g: 0, b: 0 };
const boxText = (text: string, style: Text["style"], box: { x: number; y: number; w: number; h: number }, extra: Partial<Text> = {}): Text => ({
  text,
  transform: [1, 0, 0, 1, box.x, box.y],
  shapeType: "box",
  boxBounds: [0, 0, box.w, box.h],
  style: { font: { name: "DejaVuSans" }, fillColor: black, ...style },
  ...extra,
});

/** The text frames Photoshop saves beside the layers, one per text layer; `alignment` 2 is the capital height. */
const frames = (texts: Text[], alignment?: number) =>
  Buffer.from(
    `/0 << /8 << /0 [ ${texts.map(() => `<< /0 << /2 << /0 1 ${alignment === undefined ? "" : `/10 << /0 ${alignment} /1 0.0 >> `}/11 << /4 -1 >> >> >> >>`).join(" ")} ] >> >>`,
  ).toString("base64");

const psdWith = (texts: Text[], size = 800, savedBy?: "photoshop-2026" | "photoshop-2027") =>
  Buffer.from(
    writeAgPsd(
      {
        width: size,
        height: size,
        children: texts.map((text, i) => ({ name: `t${i}`, left: 0, top: 0, right: 10, bottom: 10, text: { ...text, index: i } })),
        ...(savedBy ? { engineData: frames(texts, savedBy === "photoshop-2027" ? 2 : undefined) } : {}),
      },
      { generateThumbnail: false },
    ) as ArrayBuffer,
  );

async function open(bytes: Uint8Array): Promise<Doc> {
  const { doc } = await importPsd(bytes, { id: "opened", assetDir: await mkdtemp(join(tmpdir(), "gesso-text-")), uriBase: "opened", findFont: async (ps: string) => fonts[ps] });
  return doc;
}

const texts = (doc: Doc): TextLayer[] => {
  const all = (layers: Layer[]): Layer[] => layers.flatMap((l) => (l.type === "group" ? all(l.children) : [l]));
  return doc.artboards.flatMap((a) => all(a.layers)).filter((l): l is TextLayer => l.type === "text");
};

/** Each text layer's ink box when drawn on its own, at 2× for sub-pixel positions. */
async function ink(doc: Doc, id: string) {
  const board = doc.artboards.find((a) => texts({ ...doc, artboards: [a] }).some((t) => t.id === id))!;
  const only = (layers: Layer[]): Layer[] => layers.flatMap((l) => (l.type === "group" ? [{ ...l, children: only(l.children) }] : l.id === id ? [l] : []));
  const s = 2;
  const { pixels, width, height } = await renderArtboard({ ...doc, artboards: [{ ...board, background: undefined, layers: only(board.layers) }] }, board.id, { scale: s });
  let [l, t, r, b] = [width, height, -1, -1];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (pixels[(y * width + x) * 4 + 3]! > 127) [l, t, r, b] = [Math.min(l, x), Math.min(t, y), Math.max(r, x + 1), Math.max(b, y + 1)];
  return r < 0 ? undefined : { left: l / s, top: t / s, right: r / s, bottom: b / s };
}

describe.skipIf(!existsSync(SANS) || !existsSync(BOLD))("text lands where Photoshop puts it", () => {
  it("sets the first baseline by the letter height the file asks for, whatever the leading", async () => {
    for (const [savedBy, first] of [["photoshop-2026", D], ["photoshop-2027", CAP], [undefined, CAP]] as const) {
      for (const [size, leading] of [[30, 35], [40, 45], [40, 62], [76, 86], [92, 104], [150, 132], [300, 300]] as const) {
        const doc = await open(psdWith([boxText("HH", { fontSize: size, leading, autoLeading: false }, { x: 50, y: 100, w: 700, h: 500 })], 800, savedBy));
        const box = (await ink(doc, texts(doc)[0]!.id))!;
        expect(Math.abs(box.bottom - (100 + first * size)), `${savedBy} ${size}/${leading} baseline`).toBeLessThan(0.6);
        expect(Math.abs(box.top - (100 + (first - CAP) * size)), `${savedBy} ${size}/${leading} capitals`).toBeLessThan(0.6);
      }
    }
  });

  it("writes text boxes so a capital's height below the top is where Gesso drew the first baseline", async () => {
    // Whichever way the text was placed in Gesso, new Photoshop measures an exported box by its capitals.
    for (const savedBy of ["photoshop-2026", "photoshop-2027"] as const) {
      const doc = await open(psdWith([boxText("HH", { fontSize: 200, leading: 220, autoLeading: false }, { x: 50, y: 100, w: 700, h: 500 })], 800, savedBy));
      const drawn = (await ink(doc, texts(doc)[0]!.id))!;
      const out = readPsd((await writePsd(doc)).bytes, { useImageData: true, skipCompositeImageData: true, skipThumbnail: true });
      const find = (layers: PsdLayer[]): PsdLayer | undefined => layers.map((l) => (l.text ? l : find(l.children ?? []))).find(Boolean);
      expect(Math.abs(find(out.children!)!.text!.transform![5]! + CAP * 200 - drawn.bottom), savedBy).toBeLessThan(0.6);
    }
  });

  it("breaks the line at Photoshop's soft return", async () => {
    const mixed = boxText("Hx \u0003HxH", { fontSize: 40, leading: 60, autoLeading: false }, { x: 50, y: 100, w: 700, h: 300 }, { styleRuns: [{ length: 6, style: { fontSize: 40 } }, { length: 1, style: { fontSize: 40, fillColor: { r: 255, g: 0, b: 0 } } }] });
    const doc = await open(psdWith([boxText("Hx \u0003HxH", { fontSize: 40, leading: 60, autoLeading: false }, { x: 50, y: 100, w: 700, h: 300 }), mixed]));
    for (const t of texts(doc)) {
      expect(t.content).toBe("Hx \nHxH");
      if (t.runs) expect(t.runs.map((r) => r.text).join("")).toBe(t.content);
      expect(Math.abs((await ink(doc, t.id))!.bottom - (100 + CAP * 40 + 60))).toBeLessThan(0.6);
    }
    expect(texts(doc)[1]!.runs).toHaveLength(2);
  });

  it("spaces lines by exactly the leading, also when a line mixes sizes or has its own leading", async () => {
    const lines = async (text: Text) => {
      const doc = await open(psdWith([text]));
      const t = texts(doc)[0]!;
      const s = 2;
      const { pixels, width, height } = await renderArtboard({ ...doc, artboards: [{ ...doc.artboards[0]!, background: undefined }] }, doc.artboards[0]!.id, { scale: s });
      const rows = Array.from({ length: height }, (_, y) => pixels.subarray(y * width * 4, (y + 1) * width * 4).some((v, i) => i % 4 === 3 && v > 127));
      return { t, bottoms: rows.flatMap((on, y) => (on && !rows[y + 1] ? [(y + 1) / s] : [])) };
    };
    const even = await lines(boxText("HH\rHH\rHH", { fontSize: 40, leading: 62, autoLeading: false }, { x: 50, y: 100, w: 700, h: 500 }));
    const mixed = await lines(
      boxText("HH\rHH\rHH", { leading: 62, autoLeading: false }, { x: 50, y: 100, w: 700, h: 500 }, { styleRuns: [{ length: 3, style: { fontSize: 40 } }, { length: 3, style: { fontSize: 52 } }, { length: 3, style: { fontSize: 40 } }] }),
    );
    for (const { bottoms } of [even, mixed]) [0, 62, 124].forEach((dy, i) => expect(Math.abs(bottoms[i]! - (100 + CAP * 40 + dy))).toBeLessThan(0.6));
    // A big number over a small caption in one text layer, each with its own leading.
    const stat = await lines(
      boxText("H7\rHH\rHH", {}, { x: 50, y: 100, w: 700, h: 500 }, { styleRuns: [{ length: 3, style: { fontSize: 150, leading: 150, autoLeading: false } }, { length: 6, style: { fontSize: 30, leading: 36, autoLeading: false } }] }),
    );
    expect(stat.t.style.size).toBe(150);
    [0, 36, 72].forEach((dy, i) => expect(Math.abs(stat.bottoms[i]! - (100 + CAP * 150 + dy))).toBeLessThan(0.6));
    // Without a set leading, Photoshop uses 120% of the size.
    const auto = await lines(boxText("HH\rHH", { fontSize: 50, autoLeading: true }, { x: 50, y: 100, w: 700, h: 500 }));
    expect(auto.t.style.leading).toBeUndefined();
    expect(Math.abs(auto.bottoms[1]! - auto.bottoms[0]! - 60)).toBeLessThan(0.6);
  });

  it("keeps every text layer within 1 px through import and export", async () => {
    const box = { x: 50, y: 100, w: 400, h: 300 };
    const sources: Text[] = [
      boxText("Good food\rmakes good company here", { fontSize: 40, leading: 45, autoLeading: false }, box),
      boxText("Centred words that wrap", { fontSize: 76, leading: 86, autoLeading: false }, box, { paragraphStyle: { justification: "center" } }),
      boxText("Right side", { fontSize: 150, leading: 132, autoLeading: false }, { ...box, w: 700 }, { paragraphStyle: { justification: "right" } }),
      boxText("Automatic\rspacing", { fontSize: 50, autoLeading: true }, box),
      boxText("Justified text has to fill its measure on all but the last line", { fontSize: 40, leading: 50, autoLeading: false }, box, { paragraphStyle: { justification: "justify-left" } }),
      { ...boxText("Turned", { fontSize: 60, leading: 70, autoLeading: false }, box), transform: [Math.cos(0.3), Math.sin(0.3), -Math.sin(0.3), Math.cos(0.3), 300, 200] },
      boxText("67%\rof people", {}, box, { styleRuns: [{ length: 4, style: { fontSize: 150, leading: 150, autoLeading: false, font: { name: "DejaVuSans-Bold" } } }, { length: 9, style: { fontSize: 30, leading: 36, autoLeading: false } }] }),
      { ...boxText("Point", { fontSize: 48 }, box), shapeType: "point", transform: [1, 0, 0, 1, 200, 300] },
      { ...boxText("Tilted", { fontSize: 48 }, box), shapeType: "point", transform: [Math.cos(0.4), Math.sin(0.4), -Math.sin(0.4), Math.cos(0.4), 200, 300], paragraphStyle: { justification: "center" } },
      boxText("Case kept, straße", { fontSize: 40, leading: 45, autoLeading: false, fontCaps: 2 }, box),
    ];
    const first = await open(psdWith(sources));
    const bytes = (await writePsd(first)).bytes;
    const again = await open(bytes);
    const [before, after] = [texts(first), texts(again)];
    expect(after).toHaveLength(sources.length);
    for (const [i, t] of before.entries()) {
      const [a, b] = [(await ink(first, t.id))!, (await ink(again, after[i]!.id))!];
      for (const side of ["left", "top", "right", "bottom"] as const) expect(Math.abs(a[side] - b[side]), `"${t.content}" ${side}`).toBeLessThan(1);
    }
    // The text box Photoshop reads is the one it had.
    const written = readPsd(bytes, { useImageData: true });
    const flat = (layers: PsdLayer[]): PsdLayer[] => layers.flatMap((l) => (l.children ? flat(l.children) : [l]));
    const out = flat(written.children!).filter((l) => l.text);
    out.forEach((l, i) => l.text!.transform!.forEach((v, k) => expect(Math.abs(v - sources[i]!.transform![k]!), `${l.name} transform ${k}`).toBeLessThan(0.02)));
  });

  it("writes text laid out the usual Gesso way so Photoshop shows it at the same height", async () => {
    const doc: Doc = {
      id: "own",
      revision: 0,
      assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } },
      artboards: [
        {
          id: "a",
          name: "A",
          frame: { x: 0, y: 0, w: 800, h: 800 },
          layers: [
            { id: "loose", name: "loose", type: "text", content: "HH\nHH", style: { font: "DejaVu Sans", size: 40, leading: 90 }, frame: { x: 50, y: 60, w: 400, h: 180 } },
            { id: "plain", name: "plain", type: "text", content: "HH\nHH", style: { font: "DejaVu Sans", size: 60 }, frame: { x: 50, y: 400, w: 400, h: 160 } },
          ],
        },
      ],
    };
    const again = await open((await writePsd(doc)).bytes);
    for (const id of ["loose", "plain"]) {
      const [a, b] = [(await ink(doc, id))!, (await ink(again, texts(again).find((t) => t.name === id)!.id))!];
      for (const side of ["left", "top", "right", "bottom"] as const) expect(Math.abs(a[side] - b[side]), `${id} ${side}`).toBeLessThan(1);
    }
  });

  it("draws centred and right-aligned point text around its anchor", async () => {
    const at = async (justification: "left" | "center" | "right") => {
      const doc = await open(psdWith([{ ...boxText("HHHH\rHH", { fontSize: 40, leading: 50, autoLeading: false }, { x: 0, y: 0, w: 1, h: 1 }), shapeType: "point", boxBounds: undefined, transform: [1, 0, 0, 1, 400, 300], paragraphStyle: { justification } } as Text]));
      return { doc, box: await ink(doc, texts(doc)[0]!.id) };
    };
    const [left, center, right] = [await at("left"), await at("center"), await at("right")];
    expect(left.box).toBeDefined();
    expect(center.box, "centred text is visible").toBeDefined();
    expect(right.box, "right-aligned text is visible").toBeDefined();
    const w = left.box!.right - left.box!.left;
    expect(Math.abs((center.box!.left + center.box!.right) / 2 - 400)).toBeLessThan(1);
    expect(Math.abs(right.box!.right - 400)).toBeLessThan(0.15 * 40);
    expect(Math.abs(right.box!.right - right.box!.left - w)).toBeLessThan(0.6);
    for (const { doc, box } of [center, right]) {
      expect(Math.abs(box!.bottom - 350)).toBeLessThan(0.6);
      const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
      const t = (psd.children![0]!.children ?? psd.children!).find((l) => l.text)!.text!;
      expect(t.transform![4]).toBeCloseTo(400, 1);
      expect(t.transform![5]).toBeCloseTo(300, 1);
    }
  });

  it("keeps All Caps and Small Caps as styles, with the letters as typed", async () => {
    const box = { x: 50, y: 100, w: 700, h: 300 };
    const doc = await open(
      psdWith([
        boxText("Hello", { fontSize: 40, fontCaps: 2 }, box),
        boxText("HELLO", { fontSize: 40 }, box),
        boxText("Hello", { fontSize: 40, fontCaps: 1 }, box),
        boxText("Hello you", {}, box, { styleRuns: [{ length: 6, style: { fontSize: 40, fontCaps: 2 } }, { length: 3, style: { fontSize: 40, fontCaps: 0 } }] }),
        boxText("HELLO you", { fontSize: 40 }, box),
      ]),
    );
    const [all, typed, small, mixed, plain] = texts(doc) as [TextLayer, TextLayer, TextLayer, TextLayer, TextLayer];
    expect([all.content, all.style.caps, small.style.caps, mixed.content]).toEqual(["Hello", "all", "small", "Hello you"]);
    expect(mixed.runs).toEqual([{ text: "Hello " }, { text: "you", caps: "none" }]);
    // Drawn as capitals: the same picture as the word typed in capitals.
    expect(await ink(doc, all.id)).toEqual(await ink(doc, typed.id));
    expect(await ink(doc, mixed.id)).toEqual(await ink(doc, plain.id));
    // Small capitals sit on the same baseline, no taller than the capital, and narrower than full capitals.
    const [s, a] = [(await ink(doc, small.id))!, (await ink(doc, all.id))!];
    expect(s.left).toBe(a.left);
    expect(Math.abs(s.top - a.top)).toBeLessThan(1.1); // the full-size O rises a little above the H
    expect(s.right).toBeLessThan(a.right - 10);
    // And back out as Photoshop's own setting.
    const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
    const out = psd.children!.flatMap((l) => l.children ?? [l]).filter((l) => l.text).map((l) => l.text!);
    expect(out.map((t) => t.text)).toEqual(["Hello", "HELLO", "Hello", "Hello you", "HELLO you"]);
    expect([out[0]!.style!.fontCaps, out[2]!.style!.fontCaps]).toEqual([2, 1]);
    expect(out[3]!.styleRuns!.map((r) => r.style.fontCaps)).toEqual([2, 0]);
    // Real text in SVG shows the capitals too.
    const { svg } = await writeSvg({ ...doc, artboards: [{ ...doc.artboards[0]!, layers: [all] }] }, doc.artboards[0]!.id);
    expect(svg).toContain(">HELLO<");
  });
});
