import { describe, expect, it } from "vitest";
import { closestFonts, fontsUsed, matchFont, resolveFont, type Doc, type FontNames, type Layer } from "../src/index.js";

const face = (family: string, style: string, weight: number, extra: Partial<FontNames> = {}): FontNames => ({
  family,
  style,
  fullName: `${family} ${style}`,
  postscriptName: `${family.replace(/ /g, "")}-${style.replace(/ /g, "")}`,
  weight,
  ...extra,
});
const book = face("Foo", "Book", 400);
const bold = face("Foo", "Bold", 700);
const italic = face("Foo", "Book Italic", 400, { italic: true });
const serif = face("Bar", "Regular", 400);
const faces = [serif, book, italic, bold];

describe("resolveFont", () => {
  it("finds a face by every name it goes by, ignoring case, spaces and hyphens", () => {
    for (const name of ["Foo-Book", "Foo Book", "foo book", "FOO-BOOK", "FooBook", "Foo"]) expect(resolveFont(faces, name), name).toBe(book);
    for (const name of ["Foo-Bold", "foo bold"]) expect(resolveFont(faces, name), name).toBe(bold);
  });

  it("picks the nearest weight and slant when only the family is named", () => {
    expect(resolveFont(faces, "Foo", 700)).toBe(bold);
    expect(resolveFont(faces, "Foo", 600)).toBe(bold);
    expect(resolveFont(faces, "foo", 300)).toBe(book);
    expect(resolveFont(faces, "Foo", 400, true)).toBe(italic);
  });

  it("lets the weight decide when a regular face's full name is just the family", () => {
    const plain = { ...book, fullName: "Foo", postscriptName: "Foo" };
    expect(resolveFont([plain, bold], "Foo")).toBe(plain);
    expect(resolveFont([plain, bold], "Foo", 700)).toBe(bold);
  });

  it("matches the name a document gave its font first, whatever the weight, so saved documents keep their fonts", () => {
    const named = [{ ...book, alias: "Foo Bold" }, bold];
    expect(matchFont(named, "Foo Bold", 700)).toEqual({ face: named[0], by: "alias" });
    const shared = [{ ...book, alias: "Foo" }, { ...bold, alias: "Foo" }];
    expect(resolveFont(shared, "Foo", 700)).toBe(shared[1]);
    expect(resolveFont(shared, "Foo")).toBe(shared[0]);
  });

  it("finds nothing for a font that isn't there, and suggests the closest", () => {
    expect(resolveFont(faces, "Baz")).toBeUndefined();
    expect(resolveFont(faces, "")).toBeUndefined();
    expect(closestFonts(faces, "Foo Bolt")[0]).toBe("Foo Bold");
    expect(closestFonts(faces, "Quux Zed")).toEqual([]);
  });
});

describe("fontsUsed", () => {
  it("lists each font and weight with its layers, runs and symbols included, and can leave out hidden text", () => {
    const text = (id: string, style: object, extra: object = {}) => ({ id, name: id, type: "text", content: "Hi", style: { size: 10, ...style }, frame: { x: 0, y: 0, w: 10, h: 10 }, ...extra }) as unknown as Layer;
    const doc: Doc = {
      id: "d",
      revision: 0,
      assets: {},
      symbols: { card: { id: "card", name: "Card", size: [10, 10], layers: [text("inside", { font: "Sym" })] } },
      artboards: [{
        id: "a", name: "A", frame: { x: 0, y: 0, w: 10, h: 10 },
        layers: [
          text("one", { font: "Foo", weight: 700 }, { runs: [{ text: "H" }, { text: "i", font: "Script" }] }),
          { id: "g", name: "g", type: "group", frame: { x: 0, y: 0, w: 1, h: 1 }, visible: false, children: [text("two", { font: "Hidden" })] },
          { id: "s", name: "s", type: "smart", symbol: "card", frame: { x: 0, y: 0, w: 1, h: 1 } },
        ],
      }],
    };
    expect(fontsUsed(doc)).toEqual([
      { font: "Foo", weight: 700, layers: ["one"] },
      { font: "Script", weight: 700, layers: ["one"] },
      { font: "Hidden", layers: ["two"] },
      { font: "Sym", layers: ["inside"] },
    ]);
    expect(fontsUsed(doc, { visibleOnly: true }).map((f) => f.font)).toEqual(["Foo", "Script", "Sym"]);
    expect(fontsUsed({ ...doc, artboards: [] })).toEqual([]);
  });
});
