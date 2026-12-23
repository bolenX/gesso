import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/index.js";

// A file the writer got wrong can't be made to order, so the check's verdict is set here.
const verdict = vi.hoisted(() => ({ problems: undefined as ((doc: { artboards: unknown[] }) => string[]) | undefined }));
vi.mock("@gesso/psd", async (original) => {
  const real = await original<typeof import("@gesso/psd")>();
  return {
    ...real,
    checkPsd: async (bytes: Uint8Array, options: { original: { doc: { artboards: unknown[] } } }) => {
      const problems = verdict.problems?.(options.original.doc) ?? [];
      return problems.length ? { ok: false, problems, passed: [], notes: [] } : real.checkPsd(bytes, options as never);
    },
  };
});

let client: Client;
let baseDir: string;
const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
const textOf = (r: CallToolResult) => (r.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");

beforeAll(async () => {
  baseDir = await mkdtemp(join(tmpdir(), "gesso-psd-health-"));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ baseDir }).connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const layers = [
    { id: "dot", name: "Dot", type: "shape", shape: { kind: "ellipse" }, fill: "#D04030", frame: { x: 20, y: 20, w: 40, h: 40 } },
    { id: "say", name: "Say", type: "text", content: "Hi", style: { font: "Any", size: 10 }, frame: { x: 0, y: 0, w: 100, h: 20 } },
  ];
  await call("canvas_create", { doc: { id: "card", assets: {}, artboards: [{ id: "a", name: "A", frame: { x: 0, y: 0, w: 120, h: 80 }, background: "#F3EDE4", layers }] } });
});
beforeEach(() => (verdict.problems = undefined));

describe("the health check on PSD exports", () => {
  it("says what it checked", async () => {
    const result = JSON.parse(textOf(await call("canvas_export", { doc: "card", outDir: "good", format: "psd", allowMissingFonts: true }))) as { files: Array<{ health?: { passed: string[] } }> };
    expect(result.files[0]!.health!.passed.join()).toMatch(/1 artboard, as counted/);
    expect(JSON.parse(await readFile(join(baseDir, "good", "manifest.json"), "utf8")).files[0].health.passed).toHaveLength(4);
  });

  it("doesn't write a file that fails, and says what's wrong and what to do", async () => {
    verdict.problems = () => ["its header counts 6 artboards, but it has 1"];
    const refused = await call("canvas_export", { doc: "card", outDir: "bad", format: "psd", allowMissingFonts: true });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/failed its health check, so it wasn't written:\n- its header counts 6 artboards, but it has 1\nNext: /);
    expect(existsSync(join(baseDir, "bad", "card.psd"))).toBe(false);
    verdict.problems = () => ['artboard "a" looks different when the file is opened again: 12% of it, around x 0–32, y 0–32'];
    expect(textOf(await call("canvas_export", { doc: "card", outDir: "bad", format: "psd", allowMissingFonts: true }))).toMatch(/Next: canvas_render that area.*canvas_stamp/);
  });

  it("leaves a failing file out of a batch and keeps the rest", async () => {
    verdict.problems = (doc) => (JSON.stringify(doc).includes("Bad") ? ["it lost a layer"] : []);
    const rows = [{ name: "one", say: "Good" }, { name: "two", say: "Bad" }];
    const result = JSON.parse(textOf(await call("canvas_batch", { doc: "card", outDir: "batch", format: "psd", rows, allowMissingFonts: true }))) as { files: Array<{ row: string }>; failed: Array<{ row: string; error: string }> };
    expect(result.files.map((f) => f.row)).toEqual(["one"]);
    expect(result.failed).toMatchObject([{ row: "two", error: expect.stringMatching(/it lost a layer/) }]);
    expect(existsSync(join(baseDir, "batch", "two.psd"))).toBe(false);
    expect((await call("canvas_batch", { doc: "card", outDir: "batch", format: "psd", rows: rows.slice(1), allowMissingFonts: true })).isError).toBe(true);
  });
});
