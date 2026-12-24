import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/index.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";

async function connect() {
  const baseDir = await mkdtemp(join(tmpdir(), "gesso-type-"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer({ baseDir }).connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  const call = async (name: string, args: object) => {
    const result = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as { isError?: boolean; content: Array<{ text?: string }> };
    return { failed: Boolean(result.isError), text: result.content.map((c) => c.text ?? "").join("\n"), first: result.content[0]?.text ?? "" };
  };
  return { baseDir, call };
}
const text = (id: string, content: string, extra: object = {}, style: object = {}) => ({ id, type: "text", content, style: { font: "DejaVu Sans", size: 40, ...style }, box: { kind: "area" }, frame: { x: 50, y: 50, w: 500, h: 300 }, ...extra });
const board = (id: string, layers: object[], w = 800) => ({ id, name: id, frame: { x: 0, y: 0, w, h: 800 }, background: "#FFFFFF", layers });
const doc = (...artboards: object[]) => ({ id: "d", assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } }, artboards });

describe.skipIf(!existsSync(SANS))("canvas_inspect textFit", () => {
  it("reports each text layer's ink, lines and overflow", async () => {
    const { call } = await connect();
    await call("canvas_create", { doc: doc(board("a", [text("headline", "Several words that wrap\nand one more", { frame: { x: 50, y: 50, w: 400, h: 300 } }), text("small", "Too tall", { frame: { x: 50, y: 500, w: 300, h: 20 } }), text("word", "care", { frame: { x: 0, y: 0, w: 200, h: 60 }, after: { layer: "headline", gap: 22 } })])) });
    const { textFit } = JSON.parse((await call("canvas_inspect", { doc: "d", textFit: true })).first);
    const [headline, small, word] = textFit;
    expect(headline).toMatchObject({ layer: "headline", size: 40, lineCount: 3 });
    expect(headline.lines.map((l: { text: string; wrapped?: boolean }) => [l.text, l.wrapped ?? false])).toEqual([["Several words that", true], ["wrap", false], ["and one more", false]]);
    const last = headline.lines[2];
    expect(word.ink.x).toBeCloseTo(last.ink.x + last.ink.w + 22, 0);
    expect(word.lines[0].baseline).toBeCloseTo(last.baseline, 0);
    expect(headline.overflow).toBeUndefined();
    expect(small.overflow).toBeGreaterThan(20);
    // Only what's asked for, whole groups included.
    const one = JSON.parse((await call("canvas_inspect", { doc: "d", textFit: true, layers: ["small"] })).first);
    expect(one.textFit.map((t: { layer: string }) => t.layer)).toEqual(["small"]);
  });

  it("says when the font is missing, since the numbers are another font's", async () => {
    const { call } = await connect();
    await call("canvas_create", { doc: { ...doc(board("a", [text("t", "Hi", {}, { font: "Nowhere Sans" })])) } });
    expect((await call("canvas_inspect", { doc: "d", textFit: true })).first).toMatch(/missingFonts.*[^]*Nowhere Sans/);
  });
});

describe.skipIf(!existsSync(SANS))("preflight for text", () => {
  const issues = async (...artboards: object[]) => {
    const { call } = await connect();
    const made = await call("canvas_create", { doc: doc(...artboards) });
    expect(made.failed, made.text).toBe(false);
    const result = JSON.parse((await call("canvas_inspect", { doc: "d", artboard: "a", preflight: true })).first).preflight;
    return Array.isArray(result) ? result.map((i: { layer: string; issue: string }) => `${i.layer}: ${i.issue}`) : [];
  };

  it("warns of a word alone on the last line, unless something is placed after it", async () => {
    const headline = text("headline", "The new economy of care", { frame: { x: 50, y: 50, w: 440, h: 300 } });
    expect(await issues(board("a", [headline]))).toEqual([expect.stringMatching(/^headline: "care" is alone on the last line/)]);
    expect(await issues(board("a", [headline, text("script", "always", { frame: { x: 0, y: 0, w: 200, h: 60 }, after: { layer: "headline", gap: 10 } })]))).toEqual([]);
    // A line break put there on purpose, a single word, and text that fits are fine.
    expect(await issues(board("a", [text("one", "Spring\nSale"), text("two", "Spring", { frame: { x: 50, y: 400, w: 400, h: 60 } }), text("three", "One line", { frame: { x: 50, y: 600, w: 400, h: 60 } })]))).toEqual([]);
    // Joined by a no-break space, the last two words stay together, as the advice says.
    expect(await issues(board("a", [text("t", "The new economy of\u00a0care", { frame: { x: 50, y: 50, w: 440, h: 300 } })]))).toEqual([]);
  });

  it("warns of a word split across lines", async () => {
    expect(await issues(board("a", [text("t", "Internationalisation", { frame: { x: 50, y: 50, w: 300, h: 300 } })]))).toEqual([expect.stringMatching(/^t: "Internationalisation" is split across lines/)]);
    expect(await issues(board("a", [text("t", "well-established names", { frame: { x: 50, y: 50, w: 260, h: 300 } })]))).toEqual([]);
  });

  it("warns of text that runs past its box", async () => {
    expect(await issues(board("a", [text("t", "Tall words", { frame: { x: 50, y: 50, w: 400, h: 20 } })]))).toEqual([expect.stringMatching(/^t: runs \d+ px past the bottom of its box/)]);
  });

  it("warns of body text set at different sizes on artboards of one size", async () => {
    const body = (size: number, box: object = {}) => text("body", "Some words to read", { meta: { role: "body" }, frame: { x: 50, y: 300, w: 700, h: 100 }, box: { kind: "area", ...box } }, { size });
    expect(await issues(board("a", [body(30)]), board("b", [body(30)]), board("c", [body(28)]))).toEqual([expect.stringMatching(/^body: body text is 30 px here but 28 px on "c"/)]);
    expect(await issues(board("a", [body(30)]), board("b", [body(30)]))).toEqual([]);
    // Another format has its own sizes.
    expect(await issues(board("a", [body(30)]), board("b", [body(50)], 1600))).toEqual([]);
  });
});

describe("svg_import", () => {
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 11l9-8 9 8"/><circle cx="12" cy="14" r="3"/></svg>';
  const start = async () => {
    const { baseDir, call } = await connect();
    await call("canvas_create", { doc: { id: "d", artboards: [board("a", [{ id: "g", type: "group", frame: { x: 100, y: 100, w: 300, h: 300 }, children: [{ id: "bg", type: "shape", shape: { kind: "rect" }, fill: "#EEEEEE", frame: { x: 0, y: 0, w: 300, h: 300 } }] }])] } });
    return { baseDir, call };
  };

  it("adds an icon as a live shape, from text, a file or data", async () => {
    const { baseDir, call } = await start();
    await writeFile(join(baseDir, "home.svg"), icon);
    const sources = [{ svg: icon }, { source: "home.svg" }, { data: Buffer.from(icon).toString("base64") }];
    for (const [i, from] of sources.entries()) {
      const result = await call("svg_import", { doc: "d", artboard: "a", id: `icon${i}`, ...from, frame: { x: 10, y: 20, w: 96 }, color: "#0A7D5A", strokeWidth: 6 });
      expect(result.failed, result.text).toBe(false);
      const [layer] = JSON.parse((await call("canvas_get", { doc: "d", selectors: [`#icon${i}`] })).first);
      expect(layer.layer ?? layer).toMatchObject({ type: "shape", frame: { x: 10, y: 20, w: 96, h: 96 }, stroke: { paint: "#0A7D5A", width: 6 } });
    }
  });

  it("puts it into a group, or above a layer", async () => {
    const { call } = await start();
    await call("svg_import", { doc: "d", artboard: "a", id: "icon", svg: icon, frame: { anchor: "center", w: 100, h: 60 }, into: "g" });
    await call("svg_import", { doc: "d", artboard: "a", id: "low", svg: icon, frame: { x: 0, y: 0, w: 50, h: 50 }, above: "bg" });
    const outline = (await call("canvas_outline", { doc: "d" })).first;
    expect([...outline.matchAll(/\b(bg|icon|low)\b/g)].map((m) => m[1]).filter((v, i, all) => all.indexOf(v) === i).sort()).toEqual(["bg", "icon", "low"]);
    const [group] = JSON.parse((await call("canvas_get", { doc: "d", selectors: ["#g"] })).first);
    expect((group.layer ?? group).children.map((c: { id: string }) => c.id)).toEqual(["bg", "low", "icon"]);
  });

  it("says what went wrong and what to do", async () => {
    const { call } = await start();
    const add = (args: object) => call("svg_import", { doc: "d", artboard: "a", id: "x", frame: { x: 0, y: 0, w: 50 }, ...args });
    expect((await add({})).text).toMatch(/needs svg.*source.*data/);
    expect((await add({ svg: "<p>hi</p>" })).text).toMatch(/isn't an SVG/);
    expect((await add({ svg: icon, id: "bg" })).text).toMatch(/already a layer "bg"/);
    expect((await add({ svg: icon, into: "nowhere" })).text).toMatch(/nowhere/);
    expect((await add({ svg: icon, frame: { x: 0, y: 0 } })).text).toMatch(/w.*h/);
  });
});
