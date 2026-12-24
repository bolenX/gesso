import { describe, expect, it } from "vitest";
import { applyOps, Doc, outline, TemplateProfile, type Layer, type Op } from "../src/index.js";

const profile = {
  name: "carousel-a",
  fonts: { display: "Foo-Regular" },
  colors: { primary: "#334455" },
  cards: { cover: { artboard: "card-1", slots: { headline: { layer: "headline", x: 90, capTop: 150, size: 92, locked: true }, script: { layer: "word", after: "headline", gap: 22, locked: true }, body: {} } } },
  rules: { bodyMax: 40 },
};
const text = (id: string, slot?: string, extra: object = {}) => ({ id, name: id, type: "text", content: "Hello", style: { font: "Foo", size: 92 }, frame: { x: 90, y: 100, w: 800, h: 200 }, ...(slot ? { meta: { slot, role: "headline" } } : {}), ...extra });
const doc = (): Doc =>
  Doc.parse({
    id: "d",
    revision: 0,
    assets: {},
    template: { name: "carousel-a", profile },
    artboards: [
      {
        id: "card-1", name: "Cover", card: "cover", frame: { x: 0, y: 0, w: 1080, h: 1350 },
        layers: [
          { id: "g", name: "g", type: "group", frame: { x: 0, y: 0, w: 1080, h: 1350 }, children: [text("headline", "headline")] },
          text("word", "script"),
          text("body", "body"),
          text("free"),
        ],
      },
    ],
  });
const set = (target: string, path: string, value: unknown): Op => ({ op: "set", target, path, value }) as Op;
const find = (d: Doc, id: string): Layer => {
  const walk = (layers: Layer[]): Layer | undefined => layers.flatMap((l) => (l.id === id ? [l] : l.type === "group" ? [walk(l.children)] : [])).find(Boolean);
  return walk(d.artboards[0]!.layers)!;
};

describe("a document made from a template", () => {
  it("keeps the template's profile, each artboard's card and each layer's slot", () => {
    const d = doc();
    expect(d.template!.profile.cards.cover!.slots.headline).toMatchObject({ capTop: 150, locked: true });
    expect(d.artboards[0]!.card).toBe("cover");
    expect(find(d, "headline").meta!.slot).toBe("headline");
    expect(outline(d)).toMatch(/card=cover/);
    expect(outline(d)).toMatch(/headline .*slot=headline\[locked\]/);
    expect(TemplateProfile.safeParse({ ...profile, colors: { primary: "blue" } }).success).toBe(false);
  });

  it("won't move a locked slot, and says why and what to do", () => {
    for (const [path, value] of [["frame.x", 10], ["frame", { x: 0, y: 0, w: 1, h: 1 }], ["rotation", 5], ["box.firstBaseline", 10], ["style.align", "center"], ["after", { layer: "body" }]] as const) {
      expect(() => applyOps(doc(), [set("#headline", path, value)]), path).toThrow(/"headline" slot of the template "carousel-a".*x 90 and capTop 150.*template_save/s);
    }
    expect(() => applyOps(doc(), [set("#word", "after.gap", 40)])).toThrow(/22 px after "headline"/);
    // Moving the group it's in would move it too.
    expect(() => applyOps(doc(), [set("#g", "frame.x", 10)])).toThrow(/"g" holds "headline"/);
  });

  it("still takes other changes, and moves what isn't locked", () => {
    const { doc: d } = applyOps(doc(), [set("#headline", "content", "New words"), set("#headline", "style.fill", "#FF0000"), set("#body", "frame.x", 10), set("#free", "frame.y", 10)]);
    expect(find(d, "headline")).toMatchObject({ content: "New words" });
    expect(find(d, "body").frame).toMatchObject({ x: 10 });
  });

  it("keeps the slot when meta is replaced, and lets go of it when told to", () => {
    const kept = applyOps(doc(), [set("#headline", "meta", { role: "body" })]).doc;
    expect(find(kept, "headline").meta).toEqual({ role: "body", slot: "headline" });
    const free = applyOps(doc(), [set("#headline", "meta.slot", null), set("#headline", "frame.x", 10)]).doc;
    expect(find(free, "headline").frame).toMatchObject({ x: 10 });
  });

  it("doesn't lock a copy of a locked slot", () => {
    const { doc: d } = applyOps(doc(), [{ op: "duplicate", target: "#headline", id: "again", offset: [0, 300] } as Op, set("#again", "frame.x", 10)]);
    expect(find(d, "again").meta).toEqual({ role: "headline" });
  });

  it("leaves documents without a template as they were", () => {
    const plain = { ...doc(), template: undefined };
    expect(find(applyOps(plain, [set("#headline", "frame.x", 10)]).doc, "headline").frame).toMatchObject({ x: 10 });
  });
});
