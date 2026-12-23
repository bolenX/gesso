import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/index.js";

const SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
let client: Client;
let baseDir: string;
const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { failed: Boolean(r.isError), text: (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n"), first: (r.content as Array<{ text?: string }>)[0]?.text ?? "" };
};
const text = (id: string, content: string, y: number, extra: object = {}) => ({ id, name: id, type: "text", content, style: { font: "DejaVu Sans", size: 20 }, box: { kind: "area" }, frame: { x: 20, y, w: 360, h: 40 }, ...extra });
const board = (id: string, name: string, layers: object[]) => ({ id, name, frame: { x: 0, y: 0, w: 400, h: 300 }, background: "#FFFFFF", layers });

beforeAll(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "gesso-copy-"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ baseDir }).connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const made = await call("canvas_create", {
    doc: {
      id: "deck",
      assets: { sans: { uri: SANS, kind: "font", family: "DejaVu Sans" } },
      artboards: [board("card-1", "Cover", [text("headline", "Good things\ntake time", 20), text("away", "Swipe", 20, { frame: { x: 500, y: 20, w: 100, h: 40 } })]), board("card-2", "Stat", [text("number", "2026", 20), text("body", "Up 25% in a year.", 90)])],
    },
  });
  expect(made.failed, made.text).toBe(false);
});

describe.skipIf(!existsSync(SANS))("copy_check", () => {
  const good = { "card-1": "Good things take time", Stat: ["2026", "Up 25% in a year."] };

  it("compares each card's text with the approved copy", async () => {
    const passed = JSON.parse((await call("copy_check", { doc: "deck", copy: good })).first);
    expect(passed.ok).toBe(true);
    // Text off the artboard is hidden, whatever the layer says.
    expect(passed.cards[0].hidden).toMatchObject([{ layer: "away", why: expect.stringMatching(/outside the artboard/) }]);
    const failed = JSON.parse((await call("copy_check", { doc: "deck", copy: [["Good things take time", "Swipe"], ["2026,", "Up 52% in a year."]] })).first);
    expect(failed).toMatchObject({ ok: false, cards: [{ card: "card-1", ok: false }, { card: "card-2", changed: [{ layers: ["number"] }, { layers: ["body"], differences: [{ approved: "52%", shown: "25%" }] }] }] });
    expect(failed.next).toMatch(/canvas_patch.*exceptions/s);
    const allowed = await call("copy_check", { doc: "deck", copy: { ...good, Stat: ["2026,", "Up 25% in a year."] }, exceptions: [{ name: "no comma after a year alone", approved: "2026,", shown: "2026" }] });
    expect(JSON.parse(allowed.first).ok).toBe(true);
    const lost = await call("copy_check", { doc: "deck", copy: { "card-9": "x" } });
    expect([lost.failed, lost.text]).toEqual([true, expect.stringMatching(/card-1 \(Cover\), card-2 \(Stat\)/)]);
  });

  it("keeps an export with the wrong words from going out, unless told otherwise", async () => {
    const copy = { ...good, Stat: ["2026", "Up 52% in a year."] };
    const refused = await call("canvas_export", { doc: "deck", outDir: "out", format: "psd", copy });
    expect(refused.failed).toBe(true);
    expect(refused.text).toMatch(/doesn't match the approved copy[^]*card-2[^]*"body"[^]*"25%" instead of "52%"[^]*Next: [^]*allowCopyMismatch/);
    expect(existsSync(join(baseDir, "out"))).toBe(false);
    const forced = await call("canvas_export", { doc: "deck", outDir: "out", copy, allowCopyMismatch: true });
    expect(forced.failed).toBe(false);
    expect(JSON.parse(await readFile(join(baseDir, "out", "manifest.json"), "utf8")).copy).toMatchObject({ ok: false });
    const fine = await call("canvas_export", { doc: "deck", outDir: "out", format: "psd", copy: good });
    expect(fine.failed, fine.text).toBe(false);
    expect(JSON.parse(fine.first).copy).toMatchObject({ ok: true, cards: 2 });
  });
});
