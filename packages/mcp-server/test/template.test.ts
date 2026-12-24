import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Doc, Layer, TextLayer } from "@gesso/core";
import { defaultAssetLoader, textFit } from "@gesso/render";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index.js";

// Answers and designs the tests take apart freely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const OTHER = "/usr/share/fonts/truetype/crosextra/Carlito-Regular.ttf";
const missing = !existsSync(SANS) || !existsSync(OTHER);

let client: Client;
let baseDir: string;
const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (r.content as Array<{ text?: string }>)[0]?.text ?? "";
  return { failed: Boolean(r.isError), text, content: r.content, json: () => JSON.parse(text) as Loose };
};
const ok = async (name: string, args: Record<string, unknown>) => {
  const r = await call(name, args);
  expect(r.failed, r.text).toBe(false);
  return r;
};
const saved = async (id: string): Promise<Doc> => JSON.parse(await readFile(join(baseDir, ".gesso", `${id}.json`), "utf8")).snapshots.at(-1);
const flat = (layers: Layer[]): Layer[] => layers.flatMap((l) => (l.type === "group" ? [l, ...flat(l.children)] : [l]));
const layer = (d: Doc, card: string, id: string) => flat(d.artboards.find((a) => a.id === card)!.layers).find((l) => l.id === id)!;
const fits = async (d: Doc, card: string) => new Map((await textFit(d, card, { loader: defaultAssetLoader(baseDir) })).map((f) => [f.layer, f]));

const text = (id: string, content: string, x: number, y: number, w: number, h: number, size: number, extra: object = {}, style: object = {}) => ({ id, name: id, type: "text", content, style: { font: "DejaVu Sans", size, leading: size * 1.2, fill: "#FFFFFF", ...style }, box: { kind: "area", firstBaseline: "cap-height" }, frame: { x, y, w, h }, ...extra });
const rect = (id: string, x: number, y: number, w: number, h: number, fill = "#445566", extra: object = {}) => ({ id, name: id, type: "shape", shape: { kind: "rect" }, fill, frame: { x, y, w, h }, ...extra });
const icon = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>';

/** A made-up design: a photo cover with a script last word, a card with a boxed photo, and one with icons. */
const design = {
  id: "source",
  assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" }, other: { uri: OTHER, kind: "font", family: "Carlito" }, spare: { uri: "photo.jpg", kind: "image" }, cover: { uri: "photo.jpg", kind: "image", width: 900, height: 600 } },
  symbols: { placed: { id: "placed", name: "placed", size: [900, 600], layers: [{ id: "p", name: "p", type: "image", asset: "cover", frame: { x: 0, y: 0, w: 900, h: 600 } }] } },
  artboards: [
    {
      id: "a-cover", name: "Cover", frame: { x: 0, y: 0, w: 540, h: 675 }, background: "#222222",
      layers: [
        { id: "hero", name: "hero", type: "image", asset: "cover", frame: { x: 0, y: 0, w: 540, h: 675 } },
        text("headline", "BIG IDEAS\nFOR", 45, 75, 450, 130, 46),
        text("script-word", "Later", 160, 126, 300, 80, 46, { after: { layer: "headline", gap: 14 } }, { font: "Carlito" }),
      ],
    },
    {
      id: "b-story", name: "Story", frame: { x: 600, y: 0, w: 540, h: 675 }, background: "#334455",
      layers: [
        rect("panel", 0, 300, 540, 375, "#334455"),
        { id: "picture", name: "picture", type: "smart", symbol: "placed", quad: [[45, 330], [345, 330], [345, 630], [45, 630]], frame: { x: 45, y: 330, w: 300, h: 300 } },
        text("headline", "One thing", 45, 60, 450, 60, 38),
        { ...text("body", "Some words about it, in bold and plain.", 45, 130, 450, 60, 20), runs: [{ text: "Some words", weight: 700, fill: "#99AABB" }, { text: " about it, in bold and plain." }] },
        text("source", "Source: a report", 45, 645, 450, 20, 12),
        text("page", "Page", 480, 20, 50, 20, 12),
      ],
    },
    {
      id: "c-icons", name: "Icons", frame: { x: 1200, y: 0, w: 540, h: 675 }, background: "#334455",
      layers: [
        text("headline", "Three ways", 45, 60, 450, 60, 38),
        ...[0, 1, 2].flatMap((i) => [rect(`icon-${i + 1}`, 90 + i * 160, 300, 60, 60, "#99AABB"), text(`label-${i + 1}`, "Words", 50 + i * 160, 375, 140, 40, 15, {}, { align: "center" })]),
        rect("divider-1", 199, 300, 2, 100, "#FFFFFF"),
        text("source", "Source: a report", 45, 645, 450, 20, 12),
      ],
    },
  ],
};

beforeAll(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "gesso-template-"));
  await writeFile(join(baseDir, "photo.jpg"), await sharp({ create: { width: 900, height: 600, channels: 3, background: "#808080" } }).jpeg().toBuffer());
  await writeFile(join(baseDir, "wide.jpg"), await sharp({ create: { width: 1600, height: 800, channels: 3, background: "#606060" } }).jpeg().toBuffer());
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ baseDir }).connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  if (missing) return;
  await ok("canvas_create", { doc: design });
});

describe.skipIf(missing)("templates", () => {
  let profile: Loose;

  it("suggests the slots, and saves nothing yet", async () => {
    const r = (await ok("template_save", { doc: "source", name: "deck" })).json();
    profile = r.profile;
    expect(r.saved).toBe(false);
    expect(r.next).toMatch(/Tell the user.*call template_save again/s);
    expect((await ok("template_list", {})).json()).toMatchObject({ templates: [], next: expect.stringMatching(/psd_import.*template_save/) });
    expect(Object.keys(profile.cards)).toEqual(["cover", "story", "icons"]);
    expect(profile.cards.cover.slots).toMatchObject({
      headline: { layer: "headline", kind: "text", role: "headline", x: 45, capTop: 75, size: 46, locked: true },
      photo: { layer: "hero", frame: { x: 0, y: 0, w: 540, h: 675 }, keepClear: ["headline", "script"] },
    });
    // Source text sits in the same place on two cards.
    expect(profile.cards.story.slots).toMatchObject({ body: { role: "body", size: 20 }, source: { capTop: 645, locked: true }, photo: { layer: "picture", frame: { x: 45, y: 330, w: 300, h: 300 } } });
    expect(profile.cards.icons.slots.chart.layer).toEqual(["icon-1", "icon-2", "icon-3", "divider-1", "label-1", "label-2", "label-3"]);
    expect(profile).toMatchObject({ fonts: { display: "DejaVu Sans", script: "Carlito" }, colors: { primary: "#334455", accent: "#99AABB", text: "#FFFFFF" }, rules: { bodyMax: 20, iconLabel: 15, artboardGap: 60 } });
  });

  it("sees that a script word follows the headline", async () => {
    // As a PSD brings it in: placed by its frame, on the headline's last baseline.
    const plain = structuredClone(design) as Loose;
    const settled = await fits((await saved("source")) as Doc, "a-cover");
    const word = plain.artboards[0].layers[2];
    word.frame = { ...word.frame, x: settled.get("script-word")!.box!.x, y: settled.get("script-word")!.box!.y };
    delete word.after;
    await ok("canvas_create", { doc: { ...plain, id: "placed" } });
    const { script } = (await ok("template_save", { doc: "placed" })).json().profile.cards.cover.slots;
    expect(script).toMatchObject({ after: "headline", locked: true, size: 46 });
    expect(script.gap).toBeCloseTo(14, 0);
  });

  it("checks the profile against the design", async () => {
    const wrong = { fonts: { display: "Nowhere" }, colors: {}, cards: { cover: { artboard: "a-cover", slots: { headline: { captop: 3 } } } } };
    expect((await call("template_save", { doc: "source", name: "deck", profile: wrong })).text).toMatch(/cards\.cover\.slots\.headline: Unrecognized key.*captop.*Next/s);
    const bad = { ...wrong, cards: { cover: { artboard: "a-cover", slots: { headline: {}, title: {}, script: { layer: "script-word", after: "nobody" } } }, x: { artboard: "none", slots: {} } } };
    const r = await call("template_save", { doc: "source", name: "deck", profile: bad });
    expect(r.failed).toBe(true);
    expect(r.text).toMatch(/fonts\.display: "Nowhere" isn't in the document/);
    expect(r.text).toMatch(/title: there's no layer "title" on "a-cover".*Its layers: hero, headline, script-word/);
    expect(r.text).toMatch(/"nobody" isn't another slot/);
    expect(r.text).toMatch(/no artboard "none"/);
    expect((await ok("template_list", {})).json().templates).toEqual([]);
  });

  it("saves the design with copies of its fonts and images, and measures what's left out", async () => {
    // The script word is placed after the headline in this design, which the profile says itself.
    profile.cards.cover.slots.script = { layer: "script-word", after: "headline", gap: 14, locked: true };
    delete profile.cards.story.slots.body.capTop;
    // The user says the page number isn't something to fill in.
    delete profile.cards.story.slots["body-2"];
    const r = (await ok("template_save", { doc: "source", name: "deck", profile })).json();
    expect(r).toMatchObject({ saved: true, template: "deck", cards: ["cover", "story", "icons"] });
    expect(r.profile.cards.story.slots.body.capTop).toBe(130);
    expect(await readdir(join(baseDir, "templates/deck/fonts"))).toHaveLength(2);
    expect(await readdir(join(baseDir, "templates/deck/assets"))).toHaveLength(1); // not the image nothing uses
    expect((await call("template_save", { doc: "source", name: "deck", profile })).text).toMatch(/already a template "deck".*replace: true/);
    const got = (await ok("template_get", { name: "deck", preview: true }));
    expect(got.json().content.cards[0]).toEqual({ card: "cover", slots: { headline: "BIG IDEAS\nFOR", script: "Later", photo: { source: "path or URL" } } });
    expect((got.content as Array<{ type: string }>).filter((c) => c.type === "image")).toHaveLength(3);
    expect((await call("template_get", { name: "nope" })).text).toMatch(/No template "nope". Templates: deck.*psd_import/s);
  });

  const cover = (over: object = {}) => ({ card: "cover", slots: { headline: "NEW\nWORDS FOR", script: "Now", photo: { source: "wide.jpg", focus: [0.9, 0.5], gradient: true, subjects: [{ name: "face", x: 0.85, y: 0.8, w: 0.1, h: 0.1 }] }, ...over } });
  const story = (over: object = {}) => ({ card: "story", slots: { headline: "Next", body: "Plain words now.", source: "Source: another", photo: "wide.jpg", ...over } });
  const icons = (over: object = {}) => ({ card: "icons", slots: { headline: "Two ways", source: null, chart: { recipe: "icon-row", params: { icons: [icon, icon], labels: ["One", "Two"] } }, ...over } });

  it("makes a new design from any of the cards, in any order and number", async () => {
    const r = (await ok("template_use", { template: "deck", doc: "new", cards: [cover(), icons(), story(), icons({ chart: { recipe: "ring", params: { percent: 67, number: "67%" } } })] })).json();
    expect(r.preflight, JSON.stringify(r.preflight)).toBe("no problems found");
    expect(r.warnings).toBeUndefined();
    expect(r.fixedText.texts).toEqual([{ card: "card-3", layer: "page", text: "Page" }]);
    expect(r.next).toMatch(/canvas_render.*copy_check.*canvas_export/s);
    const d = await saved("new");
    expect(d.artboards.map((a) => [a.id, a.card, a.frame.x])).toEqual([["card-1", "cover", 0], ["card-2", "icons", 600], ["card-3", "story", 1200], ["card-4", "icons", 1800]]);
    // Only what's used comes along.
    expect(Object.values(d.assets).filter((a) => a.kind === "image")).toHaveLength(2);
    expect(Object.values(d.assets).every((a) => !a.uri.startsWith("/") || a.kind === "image")).toBe(true);
  });

  it("puts text where the template has it, by the top of its capitals", async () => {
    const d = await saved("new");
    const one = await fits(d, "card-1");
    expect(one.get("headline")!.box!.x).toBeCloseTo(45, 0);
    expect(one.get("headline")!.capTop!).toBeCloseTo(75, 0);
    // The script word follows the new last line.
    const last = one.get("headline")!.lines.at(-1)!;
    expect(one.get("script-word")!.lines[0]!.baseline).toBeCloseTo(last.baseline!, 0);
    expect(one.get("script-word")!.box!.x).toBeGreaterThan(last.ink!.x + last.ink!.w);
    // Replaced words take the look the old ones start with.
    const body = layer(d, "card-3", "body") as TextLayer;
    expect(body).toMatchObject({ content: "Plain words now.", style: { weight: 700, fill: "#99AABB" }, meta: { slot: "body", role: "body" } });
    expect(body.runs).toBeUndefined();
  });

  it("puts photos in as smart objects, cropped to their frame, with a live gradient", async () => {
    const d = await saved("new");
    const hero = layer(d, "card-1", "hero") as Extract<Layer, { type: "smart" }>;
    expect(hero.type).toBe("smart");
    expect(d.symbols![hero.symbol]!.size).toEqual([1600, 800]);
    // 1600×800 covers 540×675 at 1350×675; the focus at 90% puts the crop at the right edge.
    expect(hero.frame).toEqual({ x: -810, y: 0, w: 1350, h: 675 });
    expect(layer(d, "card-1", "photo-gradient")).toMatchObject({ type: "shape", fill: { kind: "linear-gradient", from: "top" } });
    // A photo in a box is clipped to a live frame.
    const list = d.artboards[2]!.layers.map((l) => l.id);
    expect(list.slice(list.indexOf("photo-frame"), list.indexOf("photo-frame") + 2)).toEqual(["photo-frame", "picture"]);
    expect(layer(d, "card-3", "photo-frame").frame).toEqual({ x: 45, y: 330, w: 300, h: 300 });
    expect(layer(d, "card-3", "picture")).toMatchObject({ clip: true, frame: { x: -105, y: 330, w: 600, h: 300 } });
  });

  it("draws charts in the template's place, colours and fonts", async () => {
    const d = await saved("new");
    const row = layer(d, "card-2", "chart");
    expect(row).toMatchObject({ type: "group", name: "Icon row", meta: { slot: "chart" }, frame: profile.cards.icons.slots.chart.frame });
    expect(d.artboards[1]!.layers.some((l) => l.id.startsWith("icon-") || l.id.startsWith("label-"))).toBe(false);
    expect((layer(d, "card-2", "chart-label-1") as TextLayer).style).toMatchObject({ size: 15, fill: "#FFFFFF" });
    expect(layer(d, "card-4", "chart").name).toBe("Ring 67%");
  });

  it("picks chart colours that show on the card, and a quiet track", async () => {
    // The third card's background is its accent colour, so its charts can't use that.
    const own = structuredClone(design) as Loose;
    own.id = "clash-source";
    own.artboards = [own.artboards[2]];
    own.artboards[0].background = "#99AABB";
    await ok("canvas_create", { doc: own });
    const { profile: p } = (await ok("template_save", { doc: "clash-source" })).json();
    await ok("template_save", { doc: "clash-source", profile: { ...p, colors: { accent: "#99AABB", primary: "#334455", text: "#FFFFFF" } } });
    await ok("template_use", { template: "clash-source", doc: "shows", cards: [icons({ chart: { recipe: "ring", params: { percent: 50 } } })] });
    const d = await saved("shows");
    expect(layer(d, "card-1", "chart-arc")).toMatchObject({ fill: "#334455" });
    expect(layer(d, "card-1", "chart-track")).toMatchObject({ fill: "#FFFFFF40" });
    // On the other cards the accent shows, so it's used.
    expect(layer(await saved("new"), "card-4", "chart-arc")).toMatchObject({ fill: profile.colors.accent });
  });

  it("won't move a locked slot, in the content or afterwards", async () => {
    const r = await call("template_use", { template: "deck", doc: "moved", cards: [cover({ headline: { text: "HI", x: 10 } })] });
    expect(r.failed).toBe(true);
    expect(r.text).toMatch(/"headline" is locked in the template "deck" at x 45 and capTop 75.*leave out x.*template_save/s);
    const patch = await call("canvas_patch", { doc: "new", baseRevision: 0, ops: [{ op: "set", target: "card-1 #headline", path: "frame.y", value: 0 }] });
    expect(patch.failed).toBe(true);
    expect(patch.text).toMatch(/locks it at x 45/);
    // One that isn't locked goes where it's told.
    await ok("template_use", { template: "deck", doc: "moved", cards: [story({ body: { text: "Lower", x: 60, capTop: 200 } })] });
    const body = (await fits(await saved("moved"), "card-1")).get("body")!;
    expect([body.box!.x, body.capTop]).toEqual([60, expect.closeTo(200, 0)]);
  });

  it("says everything that's wrong with the content at once, and makes nothing", async () => {
    const r = await call("template_use", { template: "deck", doc: "none", cards: [{ card: "cover", slots: { headline: null, script: "x", foto: "wide.jpg" } }, { card: "outro", slots: {} }, icons({ chart: "67%" })] });
    expect(r.failed).toBe(true);
    for (const part of [/no slot "foto"\. Its slots: headline, script, photo/, /nothing given for "photo"/, /script follows "headline", which is left out/, /no card "outro"\. Its cards: cover, story, icons/, /chart is a chart slot.*skill_read "infographics"/, /Next: .*template_get/]) expect(r.text).toMatch(part);
    expect((await call("canvas_outline", { doc: "none" })).failed).toBe(true);
    expect((await call("template_use", { template: "deck", doc: "none", cards: [icons({ chart: { recipe: "ring", params: { percent: 200 } } })] })).text).toMatch(/"percent" should be 0 to 100.*Next/s);
    expect((await call("template_use", { template: "deck", doc: "new", cards: [icons()] })).text).toMatch(/"new" already exists.*replace: true/s);
  });

  it("finds text over a photo's subject, moved slots and wrong sizes", async () => {
    // The face is where the headline goes.
    const r = (await ok("template_use", { template: "deck", doc: "clash", cards: [cover({ photo: { source: "wide.jpg", subjects: [{ name: "face", x: 0.4, y: 0.1, w: 0.2, h: 0.3 }] } })] })).json();
    expect(r.preflight["card-1"][0]).toMatchObject({ layer: "headline", severity: "error", issue: expect.stringMatching(/runs over the face.*template keeps clear/) });
    // Without subjects it asks for them; canvas_inspect takes them.
    await ok("template_use", { template: "deck", doc: "ask", cards: [cover({ photo: "wide.jpg" })] });
    const inspect = async (args: object) => JSON.parse((await ok("canvas_inspect", { doc: "ask", preflight: true, ...args })).text).preflight;
    expect(await inspect({})).toEqual([{ layer: "hero", severity: "info", issue: expect.stringMatching(/none are marked.*subjects/) }]);
    expect(await inspect({ subjects: [{ x: 40, y: 60, w: 100, h: 100, name: "face" }] })).toEqual([expect.objectContaining({ layer: "headline", severity: "error" })]);
    expect(await inspect({ subjects: [{ x: 400, y: 400, w: 100, h: 100 }] })).toBe("no problems found");
    // A size changed afterwards, and a slot let go and moved.
    await ok("canvas_patch", { doc: "ask", baseRevision: 0, ops: [{ op: "set", target: "#headline", path: "style.size", value: 40 }] });
    expect(await inspect({ subjects: [{ x: 400, y: 400, w: 100, h: 100 }] })).toEqual([{ layer: "headline", severity: "warning", issue: expect.stringMatching(/40 px, and the template's "headline" is 46 px/) }]);
    await ok("canvas_patch", { doc: "ask", baseRevision: 1, ops: [{ op: "set", target: "#headline", path: "meta.slot", value: null }] });
    expect(JSON.stringify(await inspect({}))).toMatch(/isn't tied to the template's \\"headline\\" slot/);
  });

  it("finds a locked slot that's off its place", async () => {
    const d = await saved("new");
    const moved = structuredClone(d) as Loose;
    moved.id = "off";
    layer(moved, "card-3", "headline").frame = { x: 49, y: 62, w: 450, h: 60 };
    (layer(moved, "card-1", "script-word") as TextLayer).after!.gap = 30;
    await ok("canvas_create", { doc: moved });
    const issues = async (artboard: string) => JSON.parse((await ok("canvas_inspect", { doc: "off", artboard, preflight: true })).text).preflight;
    expect(await issues("card-3")).toEqual([{ layer: "headline", severity: "error", issue: expect.stringMatching(/x 49 and capTop 62.*locks "headline" at x 45 and capTop 60/) }]);
    expect((await issues("card-1"))[0]).toMatchObject({ layer: "script-word", issue: expect.stringMatching(/30 px after "headline"/) });
  });

  it("keeps the names of fonts it was saved without, and says they're missing", async () => {
    const bare = structuredClone(design) as Loose;
    bare.id = "bare";
    for (const a of bare.artboards) for (const l of a.layers) if (l.style?.font === "DejaVu Sans") l.style.font = "Private Sans";
    await ok("canvas_create", { doc: bare });
    const { profile: own, missingFonts } = (await ok("template_save", { doc: "bare" })).json();
    expect(missingFonts.join()).toMatch(/Private Sans/);
    expect((await call("template_save", { doc: "bare", profile: own })).text).toMatch(/Not saved: the design is missing fonts.*font_list.*allowMissingFonts/s);
    await ok("template_save", { doc: "bare", profile: own, allowMissingFonts: true });
    const r = (await ok("template_use", { template: "bare", doc: "bare-new", cards: [icons()] })).json();
    expect(r.missingFonts.join()).toMatch(/Private Sans/);
    expect((layer(await saved("bare-new"), "card-1", "chart-label-1") as TextLayer).style.font).toBe("Private Sans");
  });

  it("keeps what it's told to, reuses a card, and gives a masked photo its mask", async () => {
    const own = structuredClone(design) as Loose;
    own.id = "masked";
    const picture = own.artboards[1].layers[1];
    own.artboards[1].layers[1] = { ...picture, type: "image", asset: "cover", quad: undefined, symbol: undefined, mask: { kind: "raster", asset: "spare" } };
    await ok("canvas_create", { doc: own });
    const { profile: p } = (await ok("template_save", { doc: "masked" })).json();
    delete p.cards.story.slots["body-2"];
    await ok("template_save", { doc: "masked", profile: p });
    await ok("template_use", { template: "masked", doc: "kept", cards: [story({ body: { keep: true } }), { ...story({ photo: { keep: true } }), name: "Again" }] });
    const d = await saved("kept");
    expect(layer(d, "card-1", "body")).toMatchObject({ content: "Some words about it, in bold and plain.", runs: [{ text: "Some words" }, {}], meta: { slot: "body" } });
    const group = layer(d, "card-1", "photo-masked") as Extract<Layer, { type: "group" }>;
    expect(group).toMatchObject({ type: "group", mask: { kind: "raster", asset: "spare" }, frame: { x: 45, y: 330, w: 300, h: 300 } });
    expect(group.children.map((l) => [l.id, l.type])).toEqual([["photo-frame", "shape"], ["picture", "smart"]]);
    expect(layer(d, "card-2", "picture")).toMatchObject({ type: "image", asset: "cover" });
    // The approved copy may go by the card's name or the artboard's.
    const words = ["Next", "Plain words now.", "Source: another", "Page"];
    expect((await ok("copy_check", { doc: "kept", copy: { story: ["Next", "Some words about it, in bold and plain.", "Source: another", "Page"], Again: words } })).json().ok).toBe(true);
  });

  it("takes a layer named chart as the chart, on its own too, but not an arrow", async () => {
    const own = structuredClone(design) as Loose;
    own.id = "one-chart";
    const dot = (id: string, x: number) => ({ id, name: id, type: "shape", shape: { kind: "ellipse" }, fill: "#FFFFFF", frame: { x, y: 200, w: 120, h: 120 } });
    own.artboards = [{ ...own.artboards[0], id: "x", name: "X one", layers: [dot("chart", 45)] }, { ...own.artboards[0], id: "y", name: "Y two", frame: { ...own.artboards[0].frame, x: 900 }, layers: [dot("arrow", 45)] }];
    await ok("canvas_create", { doc: own });
    const { profile: p } = (await ok("template_save", { doc: "one-chart" })).json();
    const [first, second] = Object.values(p.cards) as Array<{ slots: Record<string, unknown> }>;
    expect(first!.slots).toEqual({ chart: { layer: "chart", kind: "chart", frame: { x: 45, y: 200, w: 120, h: 120 } } });
    expect(second!.slots).toEqual({});
  });

  it("measures a chart group by what's in it when its frame is the whole card, as in a PSD", async () => {
    const own = structuredClone(design) as Loose;
    own.id = "grouped";
    const group = { id: "ring", name: "Ring 72%", type: "group", frame: { x: 0, y: 0, w: 540, h: 675 }, children: [{ id: "arc", name: "arc", type: "shape", shape: { kind: "arc", start: 0, sweep: 260, thickness: 30 }, fill: "#99AABB", frame: { x: 150, y: 220, w: 240, h: 240 } }] };
    own.artboards = [{ ...own.artboards[2], layers: [own.artboards[2].layers[0], group] }];
    await ok("canvas_create", { doc: own });
    const frame = { x: 150, y: 220, w: 240, h: 240 };
    const { profile: p } = (await ok("template_save", { doc: "grouped" })).json();
    expect(p.cards.icons.slots.chart).toMatchObject({ layer: "ring", frame });
    // The user leaves the place out, and locks it.
    p.cards.icons.slots.chart = { layer: "ring", locked: true };
    expect((await ok("template_save", { doc: "grouped", profile: p })).json().profile.cards.icons.slots.chart).toMatchObject({ frame });
    const r = (await ok("template_use", { template: "grouped", doc: "grouped-new", cards: [{ card: "icons", slots: { headline: "Kept", chart: { keep: true } } }, { card: "icons", slots: { headline: "Drawn", chart: { recipe: "bars", params: { values: [2, 1], labels: ["A", "B"] } } } }] })).json();
    expect(r.preflight, JSON.stringify(r.preflight)).toBe("no problems found");
    expect(layer(await saved("grouped-new"), "card-2", "chart").frame).toEqual(frame);
  });

  it("says when a photo gets a second shade", async () => {
    const own = structuredClone(design) as Loose;
    own.id = "shaded";
    own.artboards = [own.artboards[0]];
    own.artboards[0].layers.splice(1, 0, rect("shade", 0, 0, 540, 400, undefined, { fill: { kind: "linear-gradient", from: "top", stops: [{ offset: 0, color: "#000000B3" }, { offset: 1, color: "#00000000" }] } }));
    await ok("canvas_create", { doc: own });
    const { profile: p } = (await ok("template_save", { doc: "shaded" })).json();
    await ok("template_save", { doc: "shaded", profile: p });
    const use = async (gradient: boolean) => (await ok("template_use", { template: "shaded", doc: `shaded-${gradient}`, cards: [cover({ photo: { source: "wide.jpg", focus: [0.9, 0.5], gradient } })] })).json().warnings;
    expect(await use(false)).toBeUndefined();
    expect((await use(true)).join()).toMatch(/card-1: .*"shade".*already.*gradient/);
  });

  it("judges text by its letters, not by the room in its box", async () => {
    const wide = (id: string, content: string) => ({ id, artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 400, h: 300 }, layers: [text("t", content, 200, 20, 600, 80, 40, {}, { fill: "#000000" })] }], assets: design.assets });
    await ok("canvas_create", { doc: wide("roomy", "Fits") });
    await ok("canvas_create", { doc: wide("cut", "Doesn't fit") });
    const issues = async (doc: string) => JSON.parse((await ok("canvas_inspect", { doc, preflight: true })).text).preflight;
    expect(await issues("roomy")).toBe("no problems found");
    expect(await issues("cut")).toEqual([expect.objectContaining({ layer: "t", severity: "error", issue: expect.stringMatching(/extends past the artboard/) })]);
  });

  it("still makes and opens documents after the template changes", async () => {
    await ok("template_save", { doc: "source", name: "deck", replace: true, profile: { ...profile, cards: { story: profile.cards.story } } });
    expect((await ok("template_list", {})).json().templates).toContainEqual(expect.objectContaining({ name: "deck", cards: ["story"] }));
    expect((await ok("canvas_render", { doc: "new", scale: 0.2 })).failed).toBe(false);
  });

  it("exports the new design as a healthy PSD, its photos and charts live", async () => {
    const copy = { "card-1": ["NEW WORDS FOR", "Now"], "card-2": ["Two ways", "One", "Two"], "card-3": ["Next", "Plain words now.", "Source: another", "Page"], "card-4": ["Two ways", "67%"] };
    const r = await ok("canvas_export", { doc: "new", outDir: "out", format: "psd", copy });
    expect(r.text).not.toMatch(/flattened|as pixels|rasteri/i);
  });
});

describe("photos on import", () => {
  it("are turned the way the camera held them", async () => {
    // 40×20 as stored, tagged to be shown turned: red at the top.
    const red = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#f00" } }).png().toBuffer();
    await writeFile(join(baseDir, "phone.jpg"), await sharp({ create: { width: 40, height: 20, channels: 3, background: "#00f" } }).composite([{ input: red, left: 0, top: 0 }]).withMetadata({ orientation: 6 }).jpeg({ quality: 100 }).toBuffer());
    await ok("canvas_create", { doc: { id: "phone", artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 20, h: 40 }, layers: [] }] } });
    await ok("asset_import", { doc: "phone", id: "shot", source: "phone.jpg" });
    expect((await saved("phone")).assets.shot).toMatchObject({ width: 20, height: 40 });
    await ok("canvas_patch", { doc: "phone", baseRevision: 1, ops: [{ op: "insert", into: "#a", layer: { id: "shot", name: "shot", type: "image", asset: "shot", fit: "fill", frame: { x: 0, y: 0, w: 20, h: 40 } } }] });
    const { samples } = JSON.parse((await ok("canvas_inspect", { doc: "phone", samples: [[10, 5], [10, 35]], sampleSize: 3 })).text);
    expect(samples.map((s: { rgb: number[] }) => s.rgb.map((v) => Math.round(v / 255)))).toEqual([[1, 0, 0], [0, 0, 1]]);
  });
});
