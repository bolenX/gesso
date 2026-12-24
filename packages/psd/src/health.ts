import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Doc } from "@gesso/core";
import { cellDifference, defaultAssetLoader, loadFonts, postscriptName, renderArtboard, type AssetLoader, type Rendered } from "@gesso/render";
import { readPsd, type Layer as PsdLayer, type Psd } from "ag-psd";
import { importPsd } from "./read.js";
import type { PsdResult } from "./write.js";
import { readStructure } from "./structure.js";

// The checks a PSD passes before it's delivered. Photoshop answers a file it can't take with "program error" and
// nothing else, so this looks for what is known or suspected to cause that: counts that don't match, leftovers
// from smart objects and filters that were removed, missing embedded files. Then it opens the file again and
// compares the picture. It can't prove that Photoshop will open a file; docs/release-check.md has files to try.

export type HealthReport = {
  ok: boolean;
  /** What's wrong, a line each. A file with any of these shouldn't be delivered. */
  problems: string[];
  /** What was looked at and found right. */
  passed: string[];
  /** Differences that come from what Gesso can't read back, not from the file. */
  notes: string[];
};

export type HealthOptions = {
  loader?: AssetLoader;
  /** What the file was written from, and writePsd's `flats` and `known`, to compare with the file opened again. */
  original?: { doc: Doc; flats: Rendered[]; known?: PsdResult["known"] };
};

/** How far the reopened file may be from the original: the mean colour difference, and the share of 16 px cells that visibly differ. */
const TOLERANCE = { mean: 1, cells: 0.01 };

export async function checkPsd(bytes: Uint8Array, options: HealthOptions = {}): Promise<HealthReport> {
  const { problems, passed } = checkStructure(bytes);
  const notes: string[] = [];
  if (!problems.length && options.original) {
    const reopened = await compareReopened(bytes, options.original, options.loader ?? defaultAssetLoader());
    problems.push(...reopened.problems);
    notes.push(...reopened.notes);
    if (!reopened.problems.length) passed.push("it reopens and looks the same");
  }
  return { ok: !problems.length, problems, passed, notes };
}

/** The checks on what the file says about itself; `where` names an embedded file. */
export function checkStructure(bytes: Uint8Array, where = "the file"): Pick<HealthReport, "problems" | "passed"> {
  const problems: string[] = [];
  let psd: Psd;
  let structure: ReturnType<typeof readStructure>;
  try {
    structure = readStructure(bytes);
    psd = readPsd(bytes, { skipLayerImageData: true, skipCompositeImageData: true, skipThumbnail: true });
  } catch (err) {
    return { problems: [`${where} can't be read: ${(err as Error).message}`], passed: [] };
  }
  const add = (problem: string) => problems.push(where === "the file" ? problem : `in ${where}: ${problem}`);
  const layers: PsdLayer[] = [];
  const visit = (list: PsdLayer[]) => {
    for (const layer of list) {
      layers.push(layer);
      if (layer.children) visit(layer.children);
    }
  };
  visit(psd.children ?? []);

  // Artboards: the header's count, and a real area for each.
  const boards = layers.filter((l) => l.artboard);
  const counted = psd.artboards?.count;
  if ((counted ?? 0) !== boards.length) add(`its header counts ${counted ?? "no"} artboard${counted === 1 ? "" : "s"}, but it has ${boards.length}`);
  for (const { name, artboard } of boards) {
    const { left, top, right, bottom } = artboard!.rect;
    if (!(right > left && bottom > top)) add(`artboard "${name}" has no area (${left},${top} to ${right},${bottom})`);
    else if (left < 0 || top < 0 || right > structure.width || bottom > structure.height) add(`artboard "${name}" reaches outside the ${structure.width}×${structure.height} canvas (${left},${top} to ${right},${bottom})`);
  }

  // Layers: groups that open and close, a box each, an id of their own.
  let depth = 0;
  const ids = new Map<number, string>();
  for (const { name, rect, id, group } of structure.layers) {
    const [top, left, bottom, right] = rect;
    if (bottom < top || right < left) add(`layer "${name}" has an impossible box (${left},${top} to ${right},${bottom})`);
    if (group) depth += group === "end" ? 1 : -1;
    if (depth < 0) break;
    if (id === undefined) continue;
    if (ids.has(id)) add(`layers "${ids.get(id)}" and "${name}" share the id ${id}`);
    ids.set(id, name);
  }
  if (depth !== 0) add("its groups don't open and close in pairs");

  // Smart objects: each has its file, each file has a smart object, and the same for smart filters.
  const files = new Map((psd.linkedFiles ?? []).map((f) => [f.id, f]));
  const used = new Set<string>();
  const instances = new Set<string>();
  for (const { name, placedLayer } of layers) {
    if (!placedLayer) continue;
    used.add(placedLayer.id);
    if (placedLayer.placed) {
      if (instances.has(placedLayer.placed)) add(`smart object "${name}" has the same instance id as another`);
      instances.add(placedLayer.placed);
    }
    const file = files.get(placedLayer.id);
    if (!file) add(`smart object "${name}" has no embedded file`);
    else if (!file.data?.length && !file.linkedFile) add(`smart object "${name}" has an empty embedded file, "${file.name}"`);
    if (!placedLayer.transform?.every(Number.isFinite)) add(`smart object "${name}" isn't placed anywhere`);
  }
  for (const [id, file] of files) {
    if (!used.has(id)) add(`it still carries "${file.name}", which no smart object uses`);
    if (file.data?.length && isPsd(file.data)) problems.push(...checkStructure(file.data, `${where === "the file" ? "" : `${where} › `}embedded "${file.name}"`).problems);
  }
  if (files.size !== (psd.linkedFiles ?? []).length) add("two of its embedded files share an id");
  for (const { id } of psd.filterEffectsMasks ?? []) {
    if (!instances.has(id)) add(`it still carries smart-filter data (${id}) for a smart object that isn't there`);
  }
  if (problems.length) return { problems, passed: [] };
  return {
    problems,
    passed: [
      ...(boards.length ? [`${boards.length} artboard${boards.length === 1 ? "" : "s"}, as counted in its header`] : []),
      `${layers.length} layers with valid boxes and no shared ids`,
      files.size ? `${used.size} smart object file${used.size === 1 ? "" : "s"}, all embedded and in use` : "no leftover smart-object or filter data",
    ],
  };
}

const isPsd = (data: Uint8Array) => data.length > 4 && data[0] === 0x38 && data[1] === 0x42 && data[2] === 0x50 && data[3] === 0x53;

const REOPENED = "gesso-check:";

/** Opens the file as psd_import would, draws it, and compares each artboard with the original. */
async function compareReopened(bytes: Uint8Array, { doc, flats, known }: NonNullable<HealthOptions["original"]>, loader: AssetLoader): Promise<Pick<HealthReport, "problems" | "notes">> {
  const problems: string[] = [];
  const notes: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), "gesso-check-"));
  try {
    const { fonts } = await loadFonts(doc, loader);
    const { doc: again, warnings } = await importPsd(bytes, {
      id: doc.id,
      assetDir: dir,
      uriBase: REOPENED,
      findFont: async (name) => {
        const font = fonts.find((f) => postscriptName(f, f.asset.family!) === name);
        return font && { uri: font.asset.uri, family: font.asset.family!, ...(font.asset.face ? { face: font.asset.face } : {}) };
      },
    }).catch((err: Error) => {
      throw new Error(`it doesn't open again in Gesso: ${err.message}`);
    });
    const local: AssetLoader = (asset) => (asset.uri.startsWith(`${REOPENED}/`) ? readFile(join(dir, ...asset.uri.slice(REOPENED.length + 1).split("/").map((p) => basename(p)))) : loader(asset));
    if (again.artboards.length !== flats.length) return { problems: [`it reopens with ${again.artboards.length} artboards instead of ${flats.length}`], notes };
    for (const [i, flat] of flats.entries()) {
      const board = again.artboards[i]!;
      const drawn = await renderArtboard(again, board.id, { loader: local });
      if (drawn.width !== flat.width || drawn.height !== flat.height) {
        problems.push(`artboard "${flat.artboard}" reopens at ${drawn.width}×${drawn.height} instead of ${flat.width}×${flat.height}`);
        continue;
      }
      const { mean, share, bounds } = cellDifference(flat, drawn);
      if (mean <= TOLERANCE.mean && share <= TOLERANCE.cells) continue;
      const what = `artboard "${flat.artboard}" looks different when the file is opened again: ${Math.round(share * 1000) / 10}% of it${bounds ? `, around x ${bounds.x}–${bounds.x + bounds.w}, y ${bounds.y}–${bounds.y + bounds.h}` : ""}`;
      // Expected when the writer said so, or when the file has something Gesso writes and can't read back yet.
      const why = [...(known?.[flat.artboard] ?? []), ...flat.warnings.filter((w) => w.includes("is not loaded")), ...warnings.filter((w) => !w.startsWith("font "))];
      if (why.length) notes.push(`${what}. Expected, because ${why.join("; ")}`);
      else problems.push(what);
    }
  } catch (err) {
    problems.push((err as Error).message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return { problems, notes };
}
