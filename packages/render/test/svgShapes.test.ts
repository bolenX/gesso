import type { Doc, Layer } from "@gesso/core";
import { Doc as DocSchema, semanticErrors } from "@gesso/core";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { renderArtboard, svgShapes } from "../src/index.js";

const SIZE = 240;
const FRAME = { x: 20, y: 20, w: 200, h: 200 };

async function rendered(layer: Layer) {
  const doc: Doc = { id: "i", revision: 0, assets: {}, artboards: [{ id: "a", name: "A", background: "#FFFFFF", frame: { x: 0, y: 0, w: SIZE, h: SIZE }, layers: [layer] }] };
  expect(DocSchema.safeParse(doc).error?.issues).toBeUndefined();
  expect(semanticErrors(doc)).toEqual([]);
  const { pixels, warnings } = await renderArtboard(doc, "a");
  expect(warnings).toEqual([]);
  return pixels;
}

/** Brings an SVG in, and checks it looks as another renderer (librsvg) draws the file: no pixel far off beyond its edges' softness. */
async function same(svg: string, options: Partial<Parameters<typeof svgShapes>[1]> = {}) {
  const result = await svgShapes(svg, { id: "icon", frame: FRAME, ...options });
  const pixels = await rendered(result.layer);
  const sized = svg.replace(/<svg([^>]*)>/, (_, attrs: string) => `<svg${attrs.replace(/\swidth="(\d+)" height="(\d+)"/, ' viewBox="0 0 $1 $2"')} width="200" height="200">`);
  const icon = await sharp(Buffer.from(sized)).png().toBuffer();
  const want = await sharp({ create: { width: SIZE, height: SIZE, channels: 3, background: "#ffffff" } }).composite([{ input: icon, left: 20, top: 20 }]).ensureAlpha().raw().toBuffer();
  // Blurred by a pixel, so edges a fraction of a pixel apart don't count.
  const soft = (raw: Uint8Array) => sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).blur(1).raw().toBuffer();
  const [a, b] = [await soft(pixels), await soft(want)];
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
  expect(worst, `largest difference for ${svg.slice(0, 160)}`).toBeLessThan(45);
  return result;
}
const svg = (body: string, attrs = 'viewBox="0 0 24 24"') => `<?xml version="1.0"?><!-- an icon --><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${body}</svg>`;
const line = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';

describe("svgShapes", () => {
  it("turns a line icon into one shape with a live stroke", async () => {
    const { layer, warnings } = await same(svg('<path d="M3 11l9-8 9 8"/><path d="M5 10v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V10"/><circle cx="12" cy="14" r="3"/><line x1="2" y1="22" x2="22" y2="22"/>', line));
    expect(warnings).toEqual([]);
    expect(layer).toMatchObject({ id: "icon", type: "shape", frame: FRAME, stroke: { paint: "#000000", cap: "round", join: "round" }, shape: { kind: "path" } });
    expect((layer as { stroke: { width: number } }).stroke.width).toBeCloseTo(16.667, 2);
    expect(layer).not.toHaveProperty("fill");
  });

  it("recolours it and sets the line's weight in px", async () => {
    const { layer } = await svgShapes(svg('<path d="M3 11l9-8 9 8"/>', line), { id: "icon", frame: FRAME, color: "#E8572A", strokeWidth: 6 });
    expect(layer).toMatchObject({ stroke: { paint: "#E8572A", width: 6 } });
    const two = await svgShapes(svg('<rect width="10" height="10" fill="red"/><rect x="5" y="5" width="10" height="10" fill="blue" stroke="#0f0"/>'), { id: "icon", frame: FRAME, color: "#112233" });
    expect(JSON.stringify(two.layer)).not.toMatch(/#(ff0000|0000ff|00ff00)/i);
  });

  it("draws every basic shape", async () => {
    await same(svg('<rect x="1" y="1" width="9" height="6" rx="2"/><rect x="12" y="1" width="9" height="6" rx="4" ry="1"/><ellipse cx="6" cy="13" rx="5" ry="3"/><polygon points="13,10 21,10 17,17"/><polyline points="1 22, 6 18 11 22 16 18" fill="none" stroke="black"/><path d="M18 18.5a2 2 0 013.5 2 2 2 0 01-3.5-2z"/>'));
  });

  it("follows groups, transforms and inherited styles", async () => {
    await same(svg('<g fill="#c33" transform="translate(3 4) rotate(20 8 8)"><rect width="8" height="5"/><g transform="scale(1.5,.8) skewX(10)"><rect x="4" y="9" width="6" height="5" fill="#36c"/></g></g><g style="fill:none;stroke:teal;stroke-width:1.5" transform="matrix(1 0 0 1 2 1)"><path d="M1 20h18"/></g>'));
  });

  it("reads classes, style attributes and named or functional colours", async () => {
    await same(svg('<style>/* c */ .a, .b { fill: tomato } .b{stroke:rgb(0,0,255);stroke-width:1px} #c{fill:hsl(120 50% 40%)} rect{fill:gold}</style><circle class="a" cx="6" cy="6" r="4"/><circle class="b" cx="17" cy="6" r="4"/><circle id="c" cx="6" cy="17" r="4"/><rect x="12" y="13" width="8" height="8"/><rect x="1" y="1" width="3" height="3" style="fill:#0a0" class="a"/>'));
  });

  it("keeps holes, whichever rule makes them", async () => {
    await same(svg('<path fill-rule="evenodd" d="M2 2h20v20H2zM7 7h10v10H7z"/>'));
    await same(svg('<path d="M2 2h20v20H2zM7 7h10v10H7z"/>'));
    await same(svg('<path d="M2 2h20v20H2zM7 7v10h10V7z"/>'));
    // Outlines left open, as many icons have them: still holes, and a line along them stays open.
    await same(svg('<path fill-rule="evenodd" d="M2 2v20h20V2M8 18a1 1 0 1 1 0-6 1 1 0 0 1 0 6M14 5v5h5V5"/>'));
    await same(svg('<path fill-rule="evenodd" fill="#ccc" stroke="#000" d="M2 2v20h20V2M8 18a3 3 0 1 1 0-6M14 5v5h5V5"/>'));
  });

  it("fits any viewBox into the frame, centred", async () => {
    await same(svg('<rect x="100" y="50" width="40" height="20" fill="#333"/>', 'viewBox="100 50 40 20"'));
    await same(svg('<circle cx="16" cy="16" r="14" fill="#333"/>', 'width="32" height="32"'));
  });

  it("draws <use> and symbols, but nothing that is only defined", async () => {
    await same(svg('<defs><circle id="dot" r="3"/><symbol id="sq" viewBox="0 0 10 10"><rect width="10" height="10"/></symbol></defs><use href="#dot" x="6" y="6" fill="#a00"/><use xlink:href="#dot" transform="translate(16 6)"/><use href="#sq" x="12" y="12" width="8" height="8"/>'));
  });

  it("keeps see-through paints, and dashes", async () => {
    await same(svg('<rect x="2" y="2" width="12" height="12" fill="#c00" fill-opacity=".5"/><g opacity=".5"><rect x="8" y="8" width="12" height="12" fill="#00c"/></g><path d="M1 23h22" stroke="black" stroke-dasharray="3 2"/>'));
  });

  it("splits into a group only where the paint changes, or shapes with lines or see-through paint overlap", async () => {
    const parts = async (body: string, attrs?: string) => ((await svgShapes(svg(body, attrs), { id: "icon", frame: FRAME })).layer as { children?: Layer[] }).children?.map((c) => c.id);
    expect(await parts('<circle cx="5" cy="5" r="3"/><circle cx="15" cy="5" r="3"/>')).toBeUndefined();
    expect(await parts('<circle cx="5" cy="5" r="3"/><circle cx="15" cy="5" r="3" fill="red"/>')).toEqual(["icon-1", "icon-2"]);
    expect(await parts('<circle cx="8" cy="8" r="6" fill="#00000080"/><circle cx="14" cy="8" r="6" fill="#00000080"/>')).toHaveLength(2);
    expect(await parts('<circle cx="8" cy="8" r="6" stroke="red"/><circle cx="14" cy="8" r="6" stroke="red"/>')).toHaveLength(2);
    // Fills of one colour share a shape even where they overlap, without cutting holes in each other.
    const over = '<path fill-rule="evenodd" d="M2 2h20v20H2zM7 7h10v10H7z"/><path d="M12 6a6 6 0 1 0 0 12a6 6 0 1 0 0-12M12 10a2 2 0 1 1 0 4a2 2 0 1 1 0-4"/><g transform="scale(-1 1)"><path d="M-23 1h8v8h-8z"/></g>';
    await same(svg(over));
    expect(await parts(over)).toBeUndefined();
  });

  it("says what it leaves out, by name", async () => {
    const { layer, warnings } = await svgShapes(
      svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#00f"/></linearGradient><clipPath id="all"><rect width="24" height="24"/></clipPath><clipPath id="some"><circle r="3"/></clipPath></defs><g clip-path="url(#all)"><rect width="9" height="9" fill="url(#g)"/></g><rect x="12" width="5" height="5" clip-path="url(#some)"/><text x="1" y="20">Hi</text>'),
      { id: "icon", frame: FRAME },
    );
    expect(JSON.stringify(layer)).toMatch(/#ff0000/i);
    expect(warnings.join("\n")).toMatch(/gradient/);
    expect(warnings.join("\n")).toMatch(/clip/);
    expect(warnings.join("\n")).toMatch(/<text>/);
    expect(warnings).toHaveLength(3);
  });

  it("says when the drawing runs past its own edges, where a browser would crop it", async () => {
    const { warnings } = await svgShapes(svg('<circle cx="24" cy="12" r="6"/>'), { id: "icon", frame: FRAME });
    expect(warnings).toEqual([expect.stringContaining("past its edges")]);
  });

  it("refuses files it can't bring in, saying why", async () => {
    const read = (s: string) => svgShapes(s, { id: "icon", frame: FRAME });
    await expect(read("<html></html>")).rejects.toThrow(/isn't an SVG/);
    await expect(read(svg(""))).rejects.toThrow(/nothing to draw/);
    await expect(read(svg('<image href="a.png" width="9" height="9"/>'))).rejects.toThrow(/nothing to draw.*<image>/);
    await expect(read(svg('<g id="a"><use href="#a"/></g><use href="#a"/>'))).rejects.toThrow();
    await expect(read(svg('<circle r="1"/>'.repeat(5000)))).rejects.toThrow(/too detailed/);
  });

  it("answers quickly for files made to keep it busy", async () => {
    const read = (s: string) => svgShapes(svg(s), { id: "icon", frame: FRAME });
    // Each took from many seconds to hours before it was limited.
    const doubling = Array.from({ length: 16 }, (_, i) => `<g id="u${i + 1}"><use href="#u${i}"/><use href="#u${i}"/></g>`).join("");
    const tricks = [
      `<g transform="${"scale(".repeat(100000)}"/>`,
      `<style>${"a".repeat(500000)}</style>`,
      `<style>${".a{fill:red}".repeat(50000)}</style>${"<g/>".repeat(1000)}`,
      "<".repeat(500000),
      `<defs><g id="u0"><g/></g>${doubling}</defs><use href="#u16"/>`,
    ];
    for (const trick of tricks) await expect(read(trick)).rejects.toThrow(/nothing to draw|too detailed/);
  });
});
