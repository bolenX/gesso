import { existsSync } from "node:fs";
import type { Doc } from "@gesso/core";
import { missingFonts, renderArtboard, writePdf, writeSvg } from "@gesso/render";
import { readPsd } from "ag-psd";
import { describe, expect, it } from "vitest";
import { writePsd } from "../src/index.js";

const BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const SERIF = "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf";

const docWith = (style: { font: string; weight?: number }, run?: { font: string; weight?: number }): Doc => ({
  id: "named",
  revision: 0,
  // The serif comes first: it's what text falls back to when its font isn't recognised.
  assets: {
    serif: { uri: SERIF, kind: "font", family: "DejaVu Serif" },
    headline: { uri: BOLD, kind: "font", family: "House Bold" },
  },
  artboards: [
    {
      id: "a",
      name: "A",
      frame: { x: 0, y: 0, w: 300, h: 80 },
      background: "#FFFFFF",
      layers: [{ id: "t", name: "T", type: "text", content: "Good day", style: { size: 40, fill: "#111110", ...style }, ...(run ? { runs: [{ text: "Good " }, { text: "day", ...run }] } : {}), frame: { x: 10, y: 10, w: 280, h: 60 } }],
    },
  ],
});

// Every usual way to name one font: the document's own name, PostScript, full name, family plus style, family plus weight.
const WAYS: Array<{ font: string; weight?: number }> = [{ font: "House Bold" }, { font: "DejaVuSans-Bold" }, { font: "DejaVu Sans Bold" }, { font: "dejavu-sans bold" }, { font: "DejaVu Sans", weight: 700 }];

describe.skipIf(!existsSync(BOLD) || !existsSync(SERIF))("one font, however it's named", () => {
  it("draws the same pixels", async () => {
    const [first, ...rest] = await Promise.all(WAYS.map((style) => renderArtboard(docWith(style), "a")));
    for (const [i, r] of rest.entries()) {
      expect(r.warnings, WAYS[i + 1]!.font).toEqual([]);
      expect(Buffer.compare(Buffer.from(first!.pixels), Buffer.from(r.pixels)), WAYS[i + 1]!.font).toBe(0);
    }
  });

  it("writes the same PostScript name to a PSD, in styles and runs", async () => {
    for (const style of WAYS) {
      const psd = readPsd((await writePsd(docWith({ font: "DejaVu Serif" }, style))).bytes, { useImageData: true });
      const text = psd.children![0]!.children!.find((l) => l.name === "T")!.text!;
      const run = text.styleRuns![1]!.style;
      expect(run.font?.name, style.font).toBe("DejaVuSans-Bold");
      expect(run.fauxBold ?? false, style.font).toBe(false);
      const plain = readPsd((await writePsd(docWith(style))).bytes, { useImageData: true });
      expect(plain.children![0]!.children!.find((l) => l.name === "T")!.text!.style!.font?.name, style.font).toBe("DejaVuSans-Bold");
    }
  });

  it("embeds the same font in SVG and PDF", async () => {
    const [first, ...rest] = await Promise.all(WAYS.map((style) => writeSvg(docWith(style), "a").then((r) => r.svg)));
    expect(first).toContain('@font-face{font-family:"House Bold"');
    for (const svg of rest) expect(svg).toBe(first);
    for (const style of WAYS) {
      const pdf = Buffer.from((await writePdf(docWith(style))).bytes).toString("latin1");
      expect(pdf, style.font).toContain("DejaVuSans-Bold");
      expect(pdf, style.font).not.toContain("Helvetica");
    }
  });

  it("keeps a thickened regular as it was, in the PSD too, and says when the document has the real bold", async () => {
    const doc = docWith({ font: "DejaVu Sans", weight: 700 });
    doc.assets.book = { uri: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", kind: "font", family: "DejaVu Sans" };
    const { warnings } = await renderArtboard(doc, "a");
    expect(warnings).toEqual(['text "t": "DejaVu Sans" at weight 700 is the regular thickened; the document has the real bold, so name it instead: "House Bold"']);
    const psd = readPsd((await writePsd(doc)).bytes, { useImageData: true });
    expect(psd.children![0]!.children!.find((l) => l.name === "T")!.text!.style).toMatchObject({ font: { name: "DejaVuSans" }, fauxBold: true });
  });

  it("reports what no loaded font matches, with the closest names", async () => {
    expect(await missingFonts(docWith({ font: "DejaVu Sans", weight: 700 }))).toEqual([]);
    expect(await missingFonts(docWith({ font: "DejaVu Sans Bold" }, { font: "Nowhere Script" }))).toEqual([{ font: "Nowhere Script", layers: ["t"], closest: [] }]);
    expect(await missingFonts(docWith({ font: "DejaVu Sans Bald" }))).toMatchObject([{ font: "DejaVu Sans Bald", closest: ["DejaVu Sans Bold", expect.any(String)] }]);
    const gone = docWith({ font: "House Bold" });
    gone.assets.headline!.uri = "/nowhere/gone.ttf";
    expect(await missingFonts(gone)).toMatchObject([{ font: "House Bold", file: expect.stringContaining("the file isn't there") }]);
  });
});
