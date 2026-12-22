import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writePsd } from "@gesso/psd";
import type { Doc } from "@gesso/core";
import { createServer } from "../src/index.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const SERIF = "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf";
const found = [SANS, BOLD, SERIF].every((f) => existsSync(f));

const textOf = (r: unknown) => (r as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join("\n");
type Found = { name: string; found: boolean; asset?: { uri: string; family: string; postscriptName?: string }; closest?: string[]; next?: string };

// The computer's own fonts would hide what these tests check, so each server sees only the folders made here.
describe.skipIf(!found)("fonts in the server", () => {
  let system: string;
  const saved = process.env.GESSO_FONT_DIRS;
  beforeAll(async () => {
    system = await mkdtemp(join(tmpdir(), "gesso-system-fonts-"));
    await copyFile(SERIF, join(system, "DejaVuSerif.ttf"));
    process.env.GESSO_FONT_DIRS = system;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.GESSO_FONT_DIRS;
    else process.env.GESSO_FONT_DIRS = saved;
  });

  const start = async (options: Parameters<typeof createServer>[0] = {}) => {
    const baseDir = options.baseDir ?? (await mkdtemp(join(tmpdir(), "gesso-fonts-")));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ ...options, baseDir }).connect(b);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(a);
    return { baseDir, call: (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) };
  };

  it("finds a font added to the workspace after the first look, without a restart", async () => {
    const { baseDir, call } = await start();
    expect(textOf(await call("font_list", { query: "dejavu sans bold" }))).toContain("No fonts match");
    await mkdir(join(baseDir, "uploads"));
    await copyFile(BOLD, join(baseDir, "uploads", "Brand.ttf"));
    expect(textOf(await call("font_list", { query: "dejavu sans bold" }))).toContain("uploads/Brand.ttf");
  });

  it("uses a newly added font in psd_import too", async () => {
    const { baseDir, call } = await start();
    await call("font_list"); // the first look, before the font is there
    const doc: Doc = {
      id: "titled",
      revision: 0,
      assets: { bold: { uri: BOLD, kind: "font", family: "DejaVu Sans Bold", postscriptName: "DejaVuSans-Bold" } },
      artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 200, h: 80 }, layers: [{ id: "t", name: "T", type: "text", content: "Hello", style: { font: "DejaVu Sans Bold", size: 30 }, frame: { x: 10, y: 10, w: 180, h: 60 } }] }],
    };
    await writeFile(join(baseDir, "titled.psd"), (await writePsd(doc)).bytes);
    await copyFile(BOLD, join(baseDir, "Brand.ttf"));
    const imported = await call("psd_import", { path: "titled.psd" });
    expect(imported.isError).toBeFalsy();
    expect(textOf(imported)).not.toContain("isn't installed");
  });

  it("looks for several fonts at once and says which are missing", async () => {
    const { baseDir, call } = await start();
    await copyFile(BOLD, join(baseDir, "Brand.ttf"));
    const faces = JSON.parse(textOf(await call("font_list", { names: ["DejaVuSans-Bold", "dejavu serif", "DejaVu Sans Bald"] }))) as Found[];
    expect(faces.map((f) => [f.name, f.found])).toEqual([["DejaVuSans-Bold", true], ["dejavu serif", true], ["DejaVu Sans Bald", false]]);
    expect(faces[0]!.asset).toMatchObject({ uri: "Brand.ttf", family: "DejaVu Sans Bold", postscriptName: "DejaVuSans-Bold" });
    expect(faces[2]!.closest![0]).toBe("DejaVu Sans Bold");
  });

  it("lists a font once when it's in the workspace and the system, preferring the workspace copy", async () => {
    const { baseDir, call } = await start();
    await copyFile(SERIF, join(baseDir, "Mine.ttf"));
    const faces = JSON.parse(textOf(await call("font_list", { query: "dejavu serif" }))) as Array<{ asset: { uri: string } }>;
    expect(faces.map((f) => f.asset.uri)).toEqual(["Mine.ttf"]);
  });

  const poster = (font: string, extra: object = {}) => ({
    id: "poster",
    assets: { serif: { uri: SERIF, kind: "font", family: "DejaVu Serif" }, bold: { uri: BOLD, kind: "font", family: "DejaVu Sans Bold" } },
    artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 200, h: 80 }, layers: [{ id: "title", type: "text", content: "Hello", style: { font, size: 30 }, frame: { x: 10, y: 10, w: 180, h: 60 }, ...extra }] }],
  });

  it("refuses to export with a missing font, naming it, the closest matches and what to do", async () => {
    const { baseDir, call } = await start({ uploadUrl: "https://example.test/u/key" });
    await call("canvas_create", { doc: poster("DejaVu Sans Bald") });
    for (const format of ["png", "psd", "svg", "pdf"]) {
      const refused = await call("canvas_export", { doc: "poster", outDir: "out", format });
      expect(refused.isError, format).toBe(true);
      const message = textOf(refused);
      expect(message).toContain('"DejaVu Sans Bald"');
      expect(message).toContain("title");
      expect(message).toContain("DejaVu Sans Bold");
      expect(message).toContain("https://example.test/u/key");
      expect(message).toContain("allowMissingFonts");
    }
    expect(existsSync(join(baseDir, "out"))).toBe(false);
    const allowed = await call("canvas_export", { doc: "poster", outDir: "out", format: "psd", allowMissingFonts: true });
    expect(allowed.isError).toBeFalsy();
    expect(textOf(allowed)).toContain("poster.psd");
    // Any usual name for a font that's there exports without asking.
    await call("canvas_create", { doc: { ...poster("DejaVu Sans", {}), id: "fine" }, replace: true });
    await call("canvas_patch", { doc: "fine", baseRevision: 0, ops: [{ op: "set", target: "#title", path: "style.weight", value: 700 }] });
    expect((await call("canvas_export", { doc: "fine", outDir: "fine" })).isError).toBeFalsy();
  });

  it("only counts hidden text as missing in a PSD, where it's still a layer", async () => {
    const { call } = await start();
    await call("canvas_create", { doc: poster("Nowhere", { visible: false }) });
    expect((await call("canvas_export", { doc: "poster", outDir: "out", format: "png" })).isError).toBeFalsy();
    expect((await call("canvas_export", { doc: "poster", outDir: "out", format: "psd" })).isError).toBe(true);
  });

  it("puts missing fonts first in a render's reply, and says when a font on the computer would do", async () => {
    const { call } = await start();
    await call("canvas_create", { doc: { ...poster("DejaVuSerif-Bold"), assets: { bold: { uri: BOLD, kind: "font", family: "DejaVu Sans Bold" } } } });
    const rendered = await call("canvas_render", { doc: "poster" });
    expect(rendered.isError).toBeFalsy();
    const first = (rendered.content as Array<{ type: string; text?: string }>)[0]!;
    expect(first.text).toMatch(/^MISSING FONTS/);
    expect(first.text).toContain('"DejaVuSerif-Bold"');
    expect(first.text).toContain("DejaVu Serif");
    const card = (rendered.structuredContent as { gesso: { warnings: string[] } }).gesso;
    expect(card.warnings[0]).toContain("DejaVuSerif-Bold");
  });
});
