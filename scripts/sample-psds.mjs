#!/usr/bin/env node
// Makes the sample PSDs to open in Photoshop before a release (docs/release-check.md), with Gesso's own tools and
// this computer's fonts. Run pnpm build first, then: node scripts/sample-psds.mjs [folder]   (default: out/release-check)
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const server = join(dirname(fileURLToPath(import.meta.url)), "../packages/mcp-server");
const require = createRequire(join(server, "package.json"));
const load = (name) => import(pathToFileURL(require.resolve(name)));
const { Client } = await load("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await load("@modelcontextprotocol/sdk/inMemory.js");
const { default: sharp } = await load("sharp");
const { createServer } = await import(pathToFileURL(join(server, "dist/index.js")));

const out = resolve(process.argv[2] ?? "out/release-check");
const work = join(out, "work");
await rm(join(work, "templates"), { recursive: true, force: true });
await mkdir(work, { recursive: true });
const [a, b] = InMemoryTransport.createLinkedPair();
await createServer({ baseDir: work, exportWaitMs: 120_000 }).connect(b);
const client = new Client({ name: "sample-psds", version: "0" });
await client.connect(a);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  return r.content[0].text;
};

const pick = (paths) => paths.find((p) => existsSync(p));
const sans = pick(["/System/Library/Fonts/Supplemental/Arial.ttf", "C:\\Windows\\Fonts\\arial.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]);
const serif = pick(["/System/Library/Fonts/Supplemental/Georgia Italic.ttf", "C:\\Windows\\Fonts\\georgiai.ttf", "/usr/share/fonts/truetype/crosextra/Carlito-Regular.ttf"]);
if (!sans || !serif) throw new Error("No sample fonts here. On Debian or Ubuntu: apt-get install fonts-dejavu-core fonts-crosextra-carlito");
await client.callTool({ name: "canvas_create", arguments: { replace: true, doc: { id: "fonts", artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 10, h: 10 }, layers: [] }] } } });
await call("asset_import", { doc: "fonts", id: "sans", source: sans });
await call("asset_import", { doc: "fonts", id: "serif", source: serif });
const { assets } = JSON.parse(await readFile(join(work, ".gesso/fonts.json"), "utf8")).snapshots.at(-1);
const [SANS, SERIF] = [assets.sans.family, assets.serif.family];

// A made-up photo: a sky, a sun and hills.
await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="#F2B08A"/><stop offset="1" stop-color="#7FA6C9"/></linearGradient></defs><rect width="1800" height="1200" fill="url(#s)"/><circle cx="1250" cy="430" r="150" fill="#FFF1C9"/><path d="M0 820Q450 560 900 800T1800 720V1200H0z" fill="#3E6B5C"/><path d="M0 980Q500 780 1000 960T1800 900V1200H0z" fill="#28483E"/></svg>')).jpeg({ quality: 92 }).toFile(join(work, "photo.jpg"));

const INK = "#16302B", GREEN = "#2D9C6A", PALE = "#CFE6DA", SUN = "#FFB81A", PAPER = "#F6F1E7", WHITE = "#FFFFFF";
const at = (x, y, w, h) => ({ x, y, w, h });
const text = (id, content, size, frame, style = {}, extra = {}) => ({ id, name: id, type: "text", content, style: { font: SANS, size, leading: Math.round(size * 1.25), fill: INK, ...style }, box: { kind: "area", firstBaseline: "cap-height" }, frame, ...extra });
const shape = (id, s, frame, fill, extra = {}) => ({ id, name: id, type: "shape", shape: s, frame, ...(fill ? { fill } : {}), ...extra });
const board = (id, layers, background = PAPER, i = 0) => ({ id, name: id, frame: at(i * 1200, 0, 1080, 1080), background, layers });
const photo = { uri: "photo.jpg", kind: "image", width: 1800, height: 1200 };
const symbol = (id) => ({ [id]: { id, name: id, size: [1800, 1200], layers: [{ id: "p", name: "Photo", type: "image", asset: "photo", fit: "fill", frame: at(0, 0, 1800, 1200) }] } });

const make = async (id, doc) => {
  await call("canvas_create", { replace: true, doc: { id, assets: { ...assets, ...(doc.symbols || JSON.stringify(doc).includes('"photo"') ? { photo } : {}) }, ...doc } });
  return id;
};
const send = async (id, file) => {
  const report = JSON.parse(await call("canvas_export", { doc: id, format: "psd", outDir: "out" }));
  const [psd] = report.files;
  await copyFile(resolve(work, psd.path), join(out, `${file}.psd`));
  await call("canvas_export", { doc: id, format: "png", outDir: `previews/${file}`, scale: 0.5 });
  await cp(join(work, "previews", file), join(out, "previews", file), { recursive: true });
  console.log(`${file}.psd${psd.warnings?.length ? `\n  ${psd.warnings.join("\n  ")}` : ""}`);
};

await make("text", {
  artboards: [
    board("type", [
      text("headline", "Good food\nmade with", 104, at(80, 80, 920, 260)),
      text("script-word", "care", 104, at(0, 0, 500, 200), { font: SERIF, fill: GREEN }, { after: { layer: "headline", gap: 22 } }),
      text("body", "This paragraph and the next are 28 px apart.\nChange the size in Photoshop and the space stays.", 36, at(80, 400, 860, 240), { spaceAfter: 28 }),
      { ...text("mixed", "One colour, another, and larger", 44, at(80, 640, 900, 80)), runs: [{ text: "One colour, " }, { text: "another", fill: GREEN }, { text: ", and larger", size: 60 }] },
      text("spaced", "Wide capitals", 40, at(80, 780, 900, 60), { caps: "all", tracking: 120 }),
      text("centred", "Centred between the lines", 40, at(80, 880, 920, 60), { align: "center" }),
      shape("rule-left", { kind: "rect" }, at(80, 860, 2, 90), INK),
      shape("rule-right", { kind: "rect" }, at(998, 860, 2, 90), INK),
    ]),
  ],
});
await send("text", "1-text");

const charts = [
  ["ring", { percent: 67, number: "67%", label: "of people agree" }],
  ["ring-pair", { percents: [67, 23], numbers: ["67%", "23%"], labels: ["Now", "Then"] }],
  ["bars", { values: [26, 13, 19], numbers: ["26%", "13%", "19%"], labels: ["One", "Two", "Three"], compare: 16, compareLabel: "Average" }],
  ["unit-grid", { percent: 37, number: "37", label: "of every 100" }],
  ["dials", { value: 4.6, total: 5, number: "4.6", label: "out of 5" }],
  ["icon-row", { icons: ["M4 12l5 5L20 6", "M12 3v18M3 12h18", "M3 12h18M13 5l7 7-7 7"].map((d) => `<svg viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2"><path d="${d}"/></svg>`), labels: ["Check", "Add", "Go on"] }],
  ["big-number", { number: "2.4m", above: "More than", below: "people took part" }],
];
const TRACKED = ["ring", "ring-pair", "unit-grid", "dials"];
await make("charts", { artboards: charts.map(([name], i) => board(name, [], PAPER, i)) });
for (const [name, params] of charts) await call("skill_apply", { doc: "charts", skill: "infographics", recipe: name, params: { artboard: name, x: 90, y: 90, w: 900, h: 900, color: GREEN, textColor: INK, ...(TRACKED.includes(name) ? { trackColor: PALE } : {}), ...params } });
await send("charts", "2-charts");

await make("photos", {
  symbols: symbol("hills"),
  artboards: [
    board("cover", [
      { id: "photo-full", name: "Photo", type: "smart", symbol: "hills", frame: at(-270, 0, 1620, 1080) },
      shape("shade", { kind: "rect" }, at(0, 0, 1080, 1080), { kind: "linear-gradient", from: "bottom", stops: [{ offset: 0, color: "#000000B3" }, { offset: 0.6, color: "#00000000" }] }),
      text("words", "Text over a live gradient", 72, at(80, 860, 920, 100), { fill: WHITE }),
    ]),
    board("framed", [
      shape("frame", { kind: "rect", radius: [0, 0, 240, 0] }, at(90, 90, 900, 560), PALE),
      { id: "photo-framed", name: "Photo, clipped", type: "smart", symbol: "hills", clip: true, frame: at(90, 70, 900, 600) },
      { id: "photo-soft", name: "Photo, blurred", type: "smart", symbol: "hills", frame: at(90, 700, 435, 290), filters: [{ kind: "gaussian-blur", radius: 8 }] },
      { id: "photo-masked", name: "Photo, masked", type: "smart", symbol: "hills", frame: at(555, 700, 435, 290), mask: { kind: "vector", shape: { kind: "ellipse" } } },
    ], PAPER, 1),
  ],
});
await send("photos", "3-photos");

await make("looks", {
  artboards: [
    board("looks", [
      { id: "picture", name: "Picture", type: "image", asset: "photo", frame: at(0, 0, 1080, 1080) },
      { id: "curves", name: "Curves", type: "adjustment", adjustment: { kind: "levels", inputBlack: 10, inputWhite: 245, gamma: 1.1 }, frame: at(0, 0, 1080, 1080) },
      shape("card", { kind: "rect", radius: 40 }, at(120, 120, 840, 380), "#FFFFFFD9", { effects: [{ kind: "drop-shadow", color: "#00000080", offset: [0, 16], blur: 40 }] }),
      text("card-text", "A see-through card with a shadow", 64, at(180, 180, 720, 260)),
      shape("tint", { kind: "ellipse" }, at(560, 560, 400, 400), SUN, { blend: "multiply", opacity: 0.7 }),
      shape("outline", { kind: "rect", radius: 24 }, at(120, 600, 360, 320), undefined, { stroke: { paint: WHITE, width: 8, dash: [28, 16] } }),
      { id: "group", name: "Group", type: "group", opacity: 0.85, frame: at(160, 640, 280, 240), children: [shape("dot", { kind: "ellipse" }, at(0, 0, 120, 120), GREEN), shape("dot-2", { kind: "ellipse" }, at(140, 100, 120, 120), PALE)] },
    ]),
  ],
});
await send("looks", "4-looks");

// The whole round: a design saved as a PSD, opened, kept as a template, and used for a new one.
await make("design", {
  symbols: symbol("hills"),
  artboards: [
    board("cover", [
      { id: "photo", name: "photo", type: "smart", symbol: "hills", frame: at(-270, 0, 1620, 1080) },
      text("headline", "BIG IDEAS\nFOR", 100, at(90, 120, 900, 260), { fill: WHITE }),
      text("script", "later", 100, at(0, 0, 400, 140), { fill: WHITE, font: SERIF }, { after: { layer: "headline", gap: 24 } }),
    ]),
    board("chart", [shape("panel", { kind: "rect", radius: [0, 0, 0, 400] }, at(0, 0, 1080, 1080), GREEN), text("headline", "One thing", 76, at(90, 120, 900, 100), { fill: WHITE }), shape("chart", { kind: "ellipse" }, at(290, 330, 500, 500), WHITE), text("source", "Source: a report", 24, at(90, 990, 900, 32), { fill: WHITE })], INK, 1),
  ],
});
const first = JSON.parse(await call("canvas_export", { doc: "design", format: "psd", outDir: "out" }));
await call("psd_import", { path: resolve(work, first.files[0].path), id: "opened", replace: true });
const { profile } = JSON.parse(await call("template_save", { doc: "opened", name: "sample" }));
await call("template_save", { doc: "opened", profile, replace: true });
const [cover, chart] = Object.keys(profile.cards);
await call("template_use", {
  template: "sample", doc: "from-template", replace: true,
  cards: [
    { card: cover, slots: { headline: "NEW WORDS\nWITH", script: "care", photo: { source: "photo.jpg", focus: [0.7, 0.4], gradient: true } } },
    { card: chart, slots: { headline: "Two in three", source: "Source: another report", chart: { recipe: "ring", params: { percent: 67, number: "67%" } } } },
    { card: chart, slots: { headline: "Twice as many", source: "Source: another report", chart: { recipe: "bars", params: { values: [26, 13], numbers: ["26%", "13%"], labels: ["Now", "Then"] } } } },
  ],
});
await send("from-template", "5-from-template");
console.log(`\nIn ${out}. Open each in Photoshop and go through docs/release-check.md; compare with the pictures in previews/.`);
process.exit(0);
