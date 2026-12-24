// The whole job, as an agent does it: a brand's PSD becomes a template once, and a new design comes out of it as a
// layered PSD. The user's part is putting files in the workspace; everything else goes through Gesso's tools.
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Doc, Layer, TextLayer } from "@gesso/core";
import { checkStructure, writePsd } from "@gesso/psd";
import { defaultAssetLoader, textFit, type TextFit } from "@gesso/render";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index.js";

// Answers the tests take apart freely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

// Openly licensed: DejaVu Sans for the headlines and text, Carlito Italic for the "script" word.
const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const SCRIPT = "/usr/share/fonts/truetype/crosextra/Carlito-Italic.ttf";
const missing = !existsSync(SANS) || !existsSync(SCRIPT);

const [W, H] = [1080, 1350];
const NAVY = "#23344F", TEAL = "#3FA796", WHITE = "#FFFFFF";
const at = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
const text = (id: string, content: string, size: number, frame: object, style: object = {}) => ({ id, name: id, type: "text", content, style: { font: "DejaVu Sans", size, leading: Math.round(size * 1.2), fill: WHITE, ...style }, box: { kind: "area", firstBaseline: "cap-height" }, frame });
const shape = (id: string, s: object, frame: object, fill: unknown) => ({ id, name: id, type: "shape", shape: s, frame, fill });
const headline = (content: string) => text("headline", content, 76, at(90, 150, 900, 190));
const source = (content: string) => text("source", content, 24, at(90, 1270, 900, 32), { tracking: 40 });

/** The brand's design, made up for this test: five cards, one of them with a curved corner. */
const brand = (scriptAt: { x: number; y: number }): Doc =>
  ({
    id: "brand",
    revision: 0,
    assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" }, script: { uri: SCRIPT, kind: "font", family: "Carlito Italic" }, hills: { uri: "hills.jpg", kind: "image", width: 1800, height: 1500 } },
    symbols: { hills: { id: "hills", name: "hills", size: [1800, 1500], layers: [{ id: "p", name: "p", type: "image", asset: "hills", fit: "fill", frame: at(0, 0, 1800, 1500) }] } },
    artboards: [
      {
        id: "cover", name: "Cover", background: NAVY, layers: [
          { id: "photo", name: "Photo", type: "smart", symbol: "hills", frame: at(-270, 0, 1620, 1350) },
          text("headline", "Quiet places\nto spend a", 100, at(90, 150, 900, 250), { caps: "all" }),
          text("script-word", "Sunday", 110, { ...scriptAt, w: 420, h: 140 }, { font: "Carlito Italic" }),
        ],
      },
      { id: "point", name: "Point", background: TEAL, layers: [shape("curve", { kind: "rect", radius: [0, 0, 480, 0] }, at(0, 0, W, H), NAVY), headline("Start with\none thing"), text("body", "A few plain sentences about the thing, set over two or three lines so they wrap.", 38, at(90, 400, 760, 200)), source("Source: a made-up report")] },
      {
        id: "chart", name: "Chart", background: NAVY, layers: [
          shape("veil", { kind: "rect", radius: 40 }, at(90, 420, 900, 640), "#FFFFFF14"),
          headline("Most people\nsaid yes"),
          { id: "ring", name: "Ring 72%", type: "group", frame: at(290, 480, 500, 500), children: [shape("track", { kind: "arc", start: 0, sweep: 360, thickness: 70 }, at(0, 0, 500, 500), "#FFFFFF33"), shape("arc", { kind: "arc", start: 0, sweep: 259.2, thickness: 70 }, at(0, 0, 500, 500), TEAL), text("number", "72%", 110, at(100, 185, 300, 130), { align: "center" })] },
          source("Source: a made-up report"),
        ],
      },
      {
        id: "icons", name: "Icons", background: NAVY, layers: [
          headline("Three ways\nto begin"),
          ...[0, 1, 2].flatMap((i) => [shape(`icon-${i + 1}`, { kind: "ellipse" }, at(170 + i * 310, 560, 120, 120), TEAL), text(`label-${i + 1}`, ["Look", "Listen", "Ask"][i]!, 30, at(90 + i * 310, 720, 280, 50), { align: "center" })]),
          source("Source: a made-up report"),
        ],
      },
      { id: "close", name: "Close", background: TEAL, layers: [headline("Thank you\nfor reading"), text("handle", "@made.up", 30, at(90, 1200, 500, 40))] },
    ].map((a, i) => ({ ...a, frame: at(i * (W + 120), 0, W, H) })),
  }) as unknown as Doc;

const picture = (sky: string, ground: string) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1500"><rect width="1800" height="1500" fill="${sky}"/><circle cx="1240" cy="640" r="170" fill="#F6E7BE"/><path d="M0 1050Q450 760 900 1000T1800 920V1500H0z" fill="${ground}"/></svg>`)).jpeg({ quality: 92 }).toBuffer();
const icon = (d: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round"><path d="${d}"/></svg>`;

const flat = (layers: Layer[]): Layer[] => layers.flatMap((l) => (l.type === "group" ? [l, ...flat(l.children)] : [l]));
const words = (d: Doc) => d.artboards.flatMap((a) => flat(a.layers).filter((l): l is TextLayer => l.type === "text").map((l) => ({ card: a.id, id: l.id, content: l.content })));

let baseDir: string;
let client: Client;
const used: string[] = [];
const tool = async (name: string, args: Record<string, unknown>) => {
  used.push(name);
  const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const answer = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
  expect(r.isError ?? false, `${name}: ${answer}`).toBe(false);
  return (answer.startsWith("{") ? JSON.parse(answer) : answer) as Loose;
};
const saved = async (id: string): Promise<Doc> => JSON.parse(await readFile(join(baseDir, ".gesso", `${id}.json`), "utf8")).snapshots.at(-1);

/** Where every text of a document really falls, artboard by artboard, in order. */
const falls = async (d: Doc, dir = baseDir) => (await Promise.all(d.artboards.map((a) => textFit(d, a.id, { loader: defaultAssetLoader(dir) })))).flat();
const furthest = (before: TextFit[], after: TextFit[]) => {
  expect(after).toHaveLength(before.length);
  return Math.max(...before.flatMap((b, i) => [Math.abs(b.ink!.x - after[i]!.ink!.x), Math.abs(b.ink!.y - after[i]!.ink!.y), Math.abs(b.lines[0]!.baseline! - after[i]!.lines[0]!.baseline!)]));
};

let original: Doc;
beforeAll(async () => {
  if (missing) return;
  baseDir = await mkdtemp(join(tmpdir(), "gesso-end-to-end-"));
  const studio = await mkdtemp(join(tmpdir(), "gesso-studio-"));
  await writeFile(join(studio, "hills.jpg"), await picture("#E8A87C", "#41665A"));
  const loader = defaultAssetLoader(studio);
  // The designer set the script word by eye: on the headline's last baseline, a little after it.
  const [head, script] = await textFit(brand({ x: 0, y: 0 }), "cover", { loader });
  const last = head!.lines.at(-1)!;
  original = brand({ x: Math.round(last.ink!.x + last.ink!.w + 26), y: Math.round(last.baseline! - script!.lines[0]!.baseline!) });

  // What the user puts in the workspace: the PSD, its fonts and a new photo.
  await mkdir(join(baseDir, "uploads"), { recursive: true });
  await writeFile(join(baseDir, "uploads/brand.psd"), (await writePsd(original, { loader })).bytes);
  await copyFile(SANS, join(baseDir, "uploads/DejaVuSans.ttf"));
  await copyFile(SCRIPT, join(baseDir, "uploads/Carlito-Italic.ttf"));
  await writeFile(join(baseDir, "uploads/morning.jpg"), await picture("#9CC3D5", "#2F4F6B"));
  original = { ...original, assets: { ...original.assets, hills: { ...original.assets.hills!, uri: join(studio, "hills.jpg") } } };

  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ baseDir }).connect(a);
  client = new Client({ name: "end-to-end", version: "0" });
  await client.connect(b);
});

// Checking an export opens it again and draws every card, which takes a few seconds on a busy machine.
describe.skipIf(missing)("a new design from a brand's PSD, with Gesso's tools alone", { timeout: 60_000 }, () => {
  let template: Loose;
  let made: Doc;
  let exported: Loose;

  // The copy the client approved, card by card.
  const copy = {
    "card-1": ["Slow mornings\nfor a good", "week"],
    "card-2": ["Then and\nnow", "Slept well", "Slept badly", "67%", "23%", "Source: a made-up survey"],
    "card-3": ["Twice\nas many", "26%", "13%", "This year", "Last year", "Source: a made-up survey"],
    "card-4": ["Three small\nchanges", "Wake\nearlier", "Walk\nfirst", "Phone\naway", "Source: a made-up survey"],
  };

  it("1. opens the PSD with its fonts and its text in place", async () => {
    const opened = await tool("psd_import", { path: "uploads/brand.psd", id: "brand" });
    expect(opened).not.toMatch(/Not kept exactly/);
    const doc = await saved("brand");
    expect(doc.artboards.map((a) => a.name)).toEqual(["Cover", "Point", "Chart", "Icons", "Close"]);
    const names = [...new Set(doc.artboards.flatMap((a) => flat(a.layers)).flatMap((l) => (l.type === "text" ? [l.style.font] : [])))];
    const fonts = await tool("font_list", { names });
    expect(fonts.missing ?? []).toEqual([]);
    expect(names).toHaveLength(2);
    expect(furthest(await falls(original), await falls(doc))).toBeLessThan(1);
  });

  it("2. saves it as a template, once its slots are confirmed", async () => {
    const { profile, saved: already } = await tool("template_save", { doc: "brand", name: "brand" });
    expect(already).toBe(false);
    expect(Object.keys(profile.cards)).toEqual(["cover", "point", "chart", "icons", "close"]);
    expect(profile.cards.cover.slots).toMatchObject({ headline: { x: 90, locked: true }, script: { after: "headline", locked: true }, photo: { kind: "photo", keepClear: ["headline", "script"] } });
    for (const card of ["chart", "icons"]) expect(Object.keys(profile.cards[card].slots).sort(), card).toEqual(["chart", "headline", "source"]);
    // Nothing needs changing, so the user says yes and it's saved as suggested.
    template = (await tool("template_save", { doc: "brand", profile })).profile;
    expect((await tool("template_list", {})).templates).toMatchObject([{ name: "brand" }]);
  });

  it("3. makes four cards out of three of its five", async () => {
    const chart = (card: string, recipe: string, params: object, [head, credit]: [string, string]) => ({ card, slots: { headline: head, source: credit, chart: { recipe, params } } });
    const r = await tool("template_use", {
      template: "brand",
      doc: "mornings",
      cards: [
        { card: "cover", slots: { headline: copy["card-1"][0], script: copy["card-1"][1], photo: { source: "uploads/morning.jpg", focus: [0.7, 0.5], gradient: true, subjects: [{ name: "sun", x: 0.594, y: 0.313, w: 0.189, h: 0.227 }] } } },
        chart("chart", "ring-pair", { percents: [67, 23], numbers: ["67%", "23%"], labels: ["Slept well", "Slept badly"] }, ["Then and\nnow", "Source: a made-up survey"]),
        chart("chart", "bars", { values: [26, 13], numbers: ["26%", "13%"], labels: ["This year", "Last year"] }, ["Twice\nas many", "Source: a made-up survey"]),
        chart("icons", "icon-row", { icons: [icon("M4 12l5 5L20 6"), icon("M3 12h18M13 5l7 7-7 7"), icon("M5 5l14 14M19 5L5 19")], labels: ["Wake\nearlier", "Walk\nfirst", "Phone\naway"] }, ["Three small\nchanges", "Source: a made-up survey"]),
      ],
    });
    expect(r.warnings ?? []).toEqual([]);
    expect(r.missingFonts ?? []).toEqual([]);
    expect(r.fixedText).toBeUndefined();
    made = await saved("mornings");
    expect(made.artboards).toHaveLength(4);
  });

  it("4. passes the copy check and the layout checks", async () => {
    expect(await tool("copy_check", { doc: "mornings", copy })).toMatchObject({ ok: true });
    for (const { id } of made.artboards) expect((await tool("canvas_inspect", { doc: "mornings", artboard: id, preflight: true })).preflight, id).toBe("no problems found");
  });

  it("5. exports a PSD that passes its health check", async () => {
    exported = await tool("canvas_export", { doc: "mornings", format: "psd", outDir: "out", copy });
    const [file] = exported.files;
    expect(file.warnings ?? []).toEqual([]);
    expect(file.health.passed.join()).toMatch(/4 artboards.*looks the same/);
    expect(file.health.notes).toBeUndefined();
  });

  it("used Gesso's tools only", () => {
    expect([...new Set(used)]).toEqual(["psd_import", "font_list", "template_save", "template_list", "template_use", "copy_check", "canvas_inspect", "canvas_export"]);
  });

  it("the locked text is where the brand's is, within a pixel", async () => {
    const fits = await falls(made);
    const of = (card: string, id: string) => fits[words(made).findIndex((w) => w.card === card && w.id === id)]!;
    for (const artboard of made.artboards) {
      for (const slot of Object.values(template.cards[artboard.card!].slots) as Loose[]) {
        if (!slot.locked || slot.capTop === undefined) continue;
        const fit = of(artboard.id, slot.layer);
        expect(Math.abs(fit.capTop! - slot.capTop), `${artboard.id} ${slot.layer} top`).toBeLessThan(1);
        expect(Math.abs(fit.box!.x - slot.x), `${artboard.id} ${slot.layer} left`).toBeLessThan(1);
        expect(fit.size).toBeCloseTo(slot.size, 1);
      }
    }
    const [head, script] = [of("card-1", "headline"), of("card-1", "script-word")];
    expect(script.lines[0]!.baseline! - head.lines.at(-1)!.baseline!).toBeCloseTo(0, 0);
  });

  it("the PSD holds live text, live shapes and smart objects, in the brand's fonts, with the approved words", async () => {
    const bytes = await readFile(exported.files[0].path);
    expect(checkStructure(bytes).problems).toEqual([]);
    // Opened again in Gesso: nothing in it is a picture of a layer. (Whether Photoshop opens it is checked by hand.)
    const again = await tool("psd_import", { path: exported.files[0].path, id: "again" });
    expect(again).not.toMatch(/Not kept exactly/);
    const doc = await saved("again");
    const layers = doc.artboards.map((a) => flat(a.layers));
    expect(layers.flat().filter((l) => l.type === "image")).toEqual([]);
    expect(layers[0]!.filter((l) => l.type === "smart")).toHaveLength(1);
    expect(layers[0]!.filter((l) => l.type === "shape" && typeof l.fill === "object" && l.fill.kind === "linear-gradient")).toHaveLength(1);
    for (const i of [1, 2]) expect(layers[i]!.find((l) => l.name === "veil"), "the brand's see-through panel").toMatchObject({ type: "shape" });
    for (const [i, name] of [[1, "Rings 67% and 23%"], [2, "Bars"], [3, "Icon row"]] as const) {
      const chart = doc.artboards[i]!.layers.find((l) => l.type === "group" && l.name === name) as Extract<Layer, { type: "group" }>;
      expect(chart, name).toBeDefined();
      expect(flat(chart.children).filter((l) => l.type === "shape").length, name).toBeGreaterThan(1);
    }
    const bars = flat(doc.artboards[2]!.layers).filter((l) => l.type === "shape" && /^Bar /.test(l.name)).map((l) => (l.frame as { h: number }).h);
    expect(bars[0]! / bars[1]!).toBeCloseTo(2, 1);

    expect([...new Set(layers.flat().flatMap((l) => (l.type === "text" ? [l.style.font] : [])))].sort()).toEqual([...new Set((await saved("brand")).artboards.flatMap((a) => flat(a.layers)).flatMap((l) => (l.type === "text" ? [l.style.font] : [])))].sort());
    expect(words(doc).map((w) => w.content).sort()).toEqual(Object.values(copy).flat().sort());
    expect(furthest(await falls(made), await falls(doc))).toBeLessThan(1);
  });
});
