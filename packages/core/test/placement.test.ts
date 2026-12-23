import { describe, expect, it } from "vitest";
import { applyOps, docIssues, outline, reflowArtboard, semanticErrors, type Doc, type Layer } from "../src/index.js";

const text = (id: string, extra: object = {}) => ({ id, name: id, type: "text", content: id, style: { font: "Inter", size: 60 }, frame: { x: 0, y: 0, w: 400, h: 100 }, ...extra });
const shape = (id: string, extra: object = {}) => ({ id, name: id, type: "shape", shape: { kind: "rect" }, fill: "#000000", frame: { x: 0, y: 0, w: 40, h: 40 }, ...extra });
const group = (id: string, children: object[], extra: object = {}) => ({ id, name: id, type: "group", frame: { x: 0, y: 0, w: 400, h: 400 }, children, ...extra });
const doc = (...layers: object[]): Doc => ({ id: "d", revision: 0, assets: {}, artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 1000, h: 1000 }, layers: layers as Layer[] }] });
const after = (layer: string, gap?: number) => ({ after: { layer, ...(gap === undefined ? {} : { gap }) } });

describe("a layer placed after a text", () => {
  it("can follow a text anywhere on the artboard, and others can follow it", () => {
    expect(semanticErrors(doc(group("g", [text("headline")]), text("word", after("headline", 22)), shape("dot", after("word"))))).toEqual([]);
  });

  it("says what's wrong with what it follows", () => {
    const issues = (...layers: object[]) => semanticErrors(doc(...layers)).join("\n");
    expect(issues(text("word", after("headline")))).toMatch(/"word".*"headline", which isn't there/);
    expect(issues(shape("photo"), text("word", after("photo")))).toMatch(/"photo", which is a shape layer; it needs a text layer/);
    expect(issues(text("word", after("word")))).toMatch(/whose own place depends on "word"/);
    expect(issues(text("one", after("two")), text("two", after("one")))).toMatch(/"one".*"two", whose own place depends on "one"/);
    // Moving a group moves the text inside it.
    expect(issues(group("g", [text("headline")], after("headline")))).toMatch(/whose own place depends on "g"/);
    expect(issues(text("headline", { path: { d: "M0 0L10 10" } }), text("word", after("headline")))).toMatch(/set on a path/);
  });

  it("is refused when a patch takes the text away", () => {
    expect(() => applyOps(doc(text("headline"), text("word", after("headline"))), [{ op: "remove", target: "#headline" }])).toThrow(/"headline", which isn't there/);
  });

  it("warns when a patch moves it by its frame, which only gives its size", () => {
    const d = doc(text("headline"), text("word", after("headline")));
    const move = (path: string, value: unknown) => ({ op: "set" as const, target: "#word", path, value });
    expect(applyOps(d, [move("frame.x", 50)]).warnings).toEqual([expect.stringMatching(/"word" is placed after "headline".*"after" to null/)]);
    expect(applyOps(d, [move("frame.w", 50)]).warnings).toEqual([]);
    expect(applyOps(d, [move("frame.x", 50), move("after", null)]).warnings).toEqual([]);
  });

  it("shows in the outline, and keeps its gap in proportion at other sizes", () => {
    const d = doc(text("headline"), text("word", after("headline", 22)));
    expect(outline(d)).toMatch(/word.*after headline \+22px/);
    const half = reflowArtboard(d.artboards[0]!, { w: 500, h: 500 });
    expect(half.layers[1]!.after).toEqual({ layer: "headline", gap: 11 });
  });
});

describe("arcs", () => {
  it("need a thickness or a stroke to be seen", () => {
    const arc = { kind: "arc", start: 0, sweep: 90 };
    expect(semanticErrors(doc(shape("ring", { shape: arc }))).join()).toMatch(/arc "ring".*"thickness".*"stroke"/);
    expect(semanticErrors(doc(shape("ring", { shape: { ...arc, thickness: 10 } }), shape("line", { shape: arc, stroke: { paint: "#000000", width: 4 } })))).toEqual([]);
  });
});

describe("text features", () => {
  it("names the ones Gesso sets when given another", () => {
    expect(docIssues(doc(text("t", { style: { font: "Inter", size: 60, features: { ss01: true, liga: false } } })))).toEqual([]);
    expect(docIssues(doc(text("t", { style: { font: "Inter", size: 60, features: { swsh: true } } }))).join()).toMatch(/"swsh" isn't a feature Gesso sets: use kern/);
  });
});
