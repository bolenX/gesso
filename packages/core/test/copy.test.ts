import { describe, expect, it } from "vitest";
import { checkCopy, type Doc, type Layer } from "../src/index.js";

const text = (id: string, content: string, extra: object = {}) => ({ id, name: id, type: "text", content, style: { font: "Any", size: 20 }, frame: { x: 0, y: 0, w: 100, h: 40 }, ...extra }) as Layer;
const board = (id: string, layers: Layer[], name = id) => ({ id, name, frame: { x: 0, y: 0, w: 400, h: 400 }, layers });
const doc = (...artboards: Doc["artboards"]): Doc => ({ id: "d", revision: 0, assets: {}, artboards });
const one = (approved: string | string[], layers: Layer[], options: Parameters<typeof checkCopy>[2] = {}) => checkCopy(doc(board("a", layers)), { a: approved }, options).cards[0]!;

describe("checkCopy", () => {
  it("passes when every word is there, whatever the line breaks", () => {
    const layers = [text("h", "Good things\ntake\u2028time"), text("b", "One\u00a0in  four people")];
    expect(one(["Good things take time", "One in four\npeople"], layers)).toMatchObject({ card: "a", ok: true });
    // One text for the whole card, and paragraphs of one layer given one by one.
    expect(one("Good things take time\n\nOne in four people", layers).ok).toBe(true);
    expect(one(["First.", "Second."], [text("b", "First.\nSecond.")]).ok).toBe(true);
    // A number and its unit in layers of their own.
    expect(one(["67% of homes"], [text("n", "67"), text("u", "%"), text("l", "of homes")]).ok).toBe(true);
  });

  it("ignores All Caps styling, but not capitals someone typed", () => {
    expect(one("Good things", [text("h", "good things", { style: { font: "Any", size: 20, caps: "all" } })]).ok).toBe(true);
    expect(one("Good things", [text("h", "", { content: "Good things", runs: [{ text: "Good " }, { text: "THINGS", caps: "all" }] })]).ok).toBe(true);
    const typed = one("Good things", [text("h", "GOOD THINGS")]);
    expect(typed.ok).toBe(false);
    expect(typed.changed[0]!.hint).toMatch(/caps: "all"/);
  });

  it("reports changed words, numbers and punctuation, and where", () => {
    const card = one(["Up 25% since 2019.", "Stay warm, stay well"], [text("n", "Up 52% since 2019"), text("s", "Stay warm stay well")]);
    expect(card.ok).toBe(false);
    expect(card.changed).toMatchObject([
      { layers: ["n"], approved: "Up 25% since 2019.", shown: "Up 52% since 2019", differences: [{ approved: "25%", shown: "52%" }, { approved: "2019.", shown: "2019" }] },
      { layers: ["s"], differences: [{ approved: "warm,", shown: "warm" }] },
    ]);
    expect([card.missing, card.added]).toEqual([[], []]);
    expect(one(["67%", "of homes"], [text("n", "76%"), text("l", "of homes")]).changed).toMatchObject([{ layers: ["n"], differences: [{ approved: "67%", shown: "76%" }] }]);
    expect(one("Don’t wait", [text("s", "Don't wait")]).changed[0]!.hint).toMatch(/quote/);
  });

  it("reports missing and added text", () => {
    const card = one(["Headline", "Source: the survey, 2024"], [text("h", "Headline"), text("x", "Lorem ipsum")]);
    expect(card.missing).toEqual(["Source: the survey, 2024"]);
    expect(card.added).toEqual([{ layer: "x", text: "Lorem ipsum" }]);
    // The same line twice in the copy has to be there twice.
    expect(one(["Yes", "Yes"], [text("h", "Yes")]).missing).toEqual(["Yes"]);
  });

  it("finds the difference when a whole card's copy is one text", () => {
    const card = one("A headline here\nBody with 13 words in it\nSource: survey", [text("h", "A headline here"), text("b", "Body with 14 words in it"), text("s", "Source: survey")]);
    expect(card.changed).toMatchObject([{ layers: ["b"], differences: [{ approved: "13", shown: "14" }] }]);
    expect([card.missing, card.added]).toEqual([[], []]);
  });

  it("reports text that's there but can't be seen", () => {
    const hidden = { id: "g", name: "g", type: "group", visible: false, frame: { x: 0, y: 0, w: 1, h: 1 }, children: [text("s", "Source: survey")] } as unknown as Layer;
    const card = one(["Headline", "Source: survey"], [text("h", "Headline"), hidden, text("old", "Old line", { opacity: 0 })]);
    expect(card.ok).toBe(false);
    expect(card.hidden).toEqual([
      { layer: "s", text: "Source: survey", why: 'its group "g" is hidden', approved: true },
      { layer: "old", text: "Old line", why: "its opacity is 0", approved: false },
    ]);
    expect(card.missing).toEqual([]);
    // Hidden text that isn't in the copy is only mentioned.
    expect(one("Headline", [text("h", "Headline"), text("old", "Old line", { visible: false })])).toMatchObject({ ok: true, hidden: [{ layer: "old", approved: false }] });
    expect(one("Headline", [text("h", "Headline")], { unseen: { a: { h: "it's outside the artboard" } } }).hidden).toMatchObject([{ layer: "h", approved: true }]);
  });

  it("allows named exceptions, and only those", () => {
    const layers = [text("y", "2026"), text("b", "a year of change")];
    const comma = { name: "no comma after a year on its own", approved: "2026,", shown: "2026" };
    expect(one("2026, a year of change", layers).ok).toBe(false);
    const card = one("2026, a year of change", layers, { exceptions: [comma] });
    expect(card).toMatchObject({ ok: true, exceptions: [comma.name] });
    // For another card, or another word, it doesn't count.
    const both = doc(board("a", layers), board("b", [text("h", "Hi")]));
    expect(checkCopy(both, ["2026, a year of change", "Hi"], { exceptions: [{ ...comma, card: "b" }] }).cards[0]!.ok).toBe(false);
    expect(checkCopy(both, ["2026, a year of change", "Hi"], { exceptions: [{ ...comma, card: "a" }] }).ok).toBe(true);
    expect(one("2025, a year of change", [text("y", "2025"), text("b", "a year of change")], { exceptions: [comma] }).ok).toBe(false);
    // Text that's allowed without being in the copy.
    expect(one("Headline", [text("h", "Headline"), text("p", "1/5")], { exceptions: [{ name: "page number", approved: "", shown: "1/5" }] }).ok).toBe(true);
    const unused = checkCopy(doc(board("a", [text("h", "Hi")])), { a: "Hi" }, { exceptions: [comma] });
    expect(unused).toMatchObject({ ok: true, unusedExceptions: [comma.name] });
  });

  it("looks inside smart objects", () => {
    const d = doc(board("a", [{ id: "s", name: "s", type: "smart", symbol: "card", frame: { x: 0, y: 0, w: 10, h: 10 } } as Layer]));
    d.symbols = { card: { id: "card", name: "Card", size: [10, 10], layers: [text("t", "Inside")] } };
    expect(checkCopy(d, { a: "Inside" }).ok).toBe(true);
    expect(checkCopy(d, { a: [] }).cards[0]!.added).toEqual([{ layer: "s/t", text: "Inside" }]);
  });

  it("goes card by card, by id, name or order, and wants copy for each", () => {
    const d = doc(board("card-1", [text("h", "One")], "Cover"), board("card-2", [text("h", "Two")], "Stat"));
    expect(checkCopy(d, ["One", "Two"]).ok).toBe(true);
    expect(checkCopy(d, { Cover: "One", "card-2": "Two" }).ok).toBe(true);
    // The right words on the wrong card are wrong.
    expect(checkCopy(d, ["Two", "One"]).cards.map((c) => c.ok)).toEqual([false, false]);
    const part = checkCopy(d, { "card-1": "One" });
    expect(part).toMatchObject({ ok: false, withoutCopy: ["card-2"] });
    expect(() => checkCopy(d, { "card-3": "x" })).toThrow(/no card "card-3".*card-1 \(Cover\), card-2 \(Stat\)/i);
    expect(() => checkCopy(d, ["One", "Two", "Three"])).toThrow(/3 cards.*2 artboards/);
  });
});
