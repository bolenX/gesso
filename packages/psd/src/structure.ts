// The bones of a PSD, read straight from its bytes: sections, layer records and the blocks each one carries.
// ag-psd reads what a file means and quietly skips what it can't; this reads whether the file holds together.

export type LayerRecord = {
  name: string;
  /** Top, left, bottom, right in document pixels. */
  rect: [number, number, number, number];
  id?: number;
  /** A group's place in the list: "open" at its top, "end" at its bottom. */
  group?: "open" | "end";
  artboard: boolean;
};

export type PsdStructure = {
  width: number;
  height: number;
  layers: LayerRecord[];
  /** Blocks that belong to the whole file, such as "artd" (artboards), "lnk2" (embedded files) and "FEid" (smart filters). */
  blocks: string[];
};

/** Blocks whose length takes eight bytes in a large document (PSB). */
const LONG = new Set(["LMsk", "Lr16", "Lr32", "Layr", "Mt16", "Mt32", "Mtrn", "Alph", "FMsk", "lnk2", "lnkD", "lnk3", "lnkE", "FEid", "FXid", "PxSD", "cinf", "pths", "extn"]);

/** Reads a PSD's structure, or throws with what's wrong when its parts don't add up to the file. */
export function readStructure(bytes: Uint8Array): PsdStructure {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  const need = (at: number, length: number, what: string) => {
    if (at + length > bytes.length) throw new Error(`the file ends inside its ${what}`);
  };
  need(0, 26, "header");
  if (tag(0) !== "8BPS") throw new Error("it isn't a Photoshop file");
  const version = view.getUint16(4);
  if (version !== 1 && version !== 2) throw new Error(`its header has version ${version}, not 1 or 2`);
  const large = version === 2;
  const long = (at: number) => (large ? Number(view.getBigUint64(at)) : view.getUint32(at));
  const [height, width] = [view.getUint32(14), view.getUint32(18)];
  const most = large ? 300_000 : 30_000;
  if (!width || !height || width > most || height > most) throw new Error(`its size, ${width}×${height}, isn't one Photoshop opens (up to ${most} px a side)`);

  let at = 26;
  for (const what of ["colour section", "image resources"]) {
    need(at, 4, what);
    const length = view.getUint32(at);
    need(at + 4, length, what);
    at += 4 + length;
  }
  const wide = large ? 8 : 4;
  need(at, wide, "layers");
  const end = at + wide + long(at);
  need(at, end - at, "layers");
  const layers: LayerRecord[] = [];
  const blocks: string[] = [];
  if (end === at + wide) return { width, height, layers, blocks };

  at += wide;
  const infoEnd = at + wide + long(at);
  if (infoEnd > end) throw new Error("its list of layers is longer than its layer section");
  at += wide;
  const pixels: number[] = [];
  if (at < infoEnd) {
    const count = Math.abs(view.getInt16(at));
    at += 2;
    for (let i = 0; i < count; i++) {
      need(at, 18, "layers");
      const rect: LayerRecord["rect"] = [view.getInt32(at), view.getInt32(at + 4), view.getInt32(at + 8), view.getInt32(at + 12)];
      const channels = view.getUint16(at + 16);
      at += 18;
      if (channels > 56) throw new Error(`layer ${i + 1} says it has ${channels} channels`);
      let size = 0;
      for (let c = 0; c < channels; c++, at += 2 + wide) size += long(at + 2);
      pixels.push(size);
      if (tag(at) !== "8BIM") throw new Error(`layer ${i + 1}'s record is damaged`);
      at += 12;
      const extraEnd = at + 4 + view.getUint32(at);
      if (extraEnd > infoEnd) throw new Error(`layer ${i + 1}'s settings run past the end of the layer list`);
      let x = at + 4;
      for (let skip = 0; skip < 2; skip++) x += 4 + view.getUint32(x); // its mask, then its blending ranges
      const nameLength = bytes[x] ?? 0;
      const record: LayerRecord = { name: String.fromCharCode(...bytes.subarray(x + 1, x + 1 + nameLength)), rect, artboard: false };
      x += Math.ceil((nameLength + 1) / 4) * 4;
      for (const block of readBlocks(x, extraEnd, 1)) {
        if (block.key === "lyid") record.id = view.getUint32(block.at);
        if (block.key === "luni") record.name = utf16(block.at + 4, view.getUint32(block.at));
        if (block.key === "artb" || block.key === "artd") record.artboard = true;
        if (block.key === "lsct" || block.key === "lsdk") {
          const kind = view.getUint32(block.at);
          if (kind === 1 || kind === 2) record.group = "open";
          if (kind === 3) record.group = "end";
        }
      }
      layers.push(record);
      at = extraEnd;
    }
    const sum = pixels.reduce((n, v) => n + v, 0);
    if (at + sum > infoEnd) throw new Error("its layers' pixels run past the end of the layer list");
  }
  // Global layer mask, then the blocks that belong to the whole file.
  at = infoEnd;
  if (at + 4 <= end) {
    at += 4 + view.getUint32(at);
    for (const block of readBlocks(at, end, 4)) blocks.push(block.key);
  }
  need(end, 2, "merged picture");
  return { width, height, layers, blocks };

  function utf16(from: number, units: number): string {
    let out = "";
    for (let i = 0; i < units; i++) out += String.fromCharCode(view.getUint16(from + i * 2));
    return out.replace(/\0+$/, "");
  }

  /** The tagged blocks between two places. They're padded to `pad` bytes, though files disagree on whether the length counts it. */
  function readBlocks(from: number, to: number, pad: number): Array<{ key: string; at: number }> {
    const out: Array<{ key: string; at: number }> = [];
    let p = from;
    while (p + 12 <= to) {
      const signature = tag(p);
      if (signature !== "8BIM" && signature !== "8B64") throw new Error(`there's damaged data after its "${out.at(-1)?.key ?? "first"}" block`);
      const key = tag(p + 4);
      const eight = large && LONG.has(key);
      const length = eight ? Number(view.getBigUint64(p + 8)) : view.getUint32(p + 8);
      const start = p + (eight ? 16 : 12);
      if (start + length > to) throw new Error(`its "${key}" block runs past the end of its section`);
      out.push({ key, at: start });
      p = start + length;
      // Up to the next block, over the padding.
      const next = Math.min(to, start + Math.ceil(length / pad) * pad + 4);
      while (p < next && p + 4 <= to && tag(p) !== "8BIM" && tag(p) !== "8B64") p++;
    }
    return out;
  }
}
