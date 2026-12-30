import { inflateRawSync } from "node:zlib";

// A deliberately small, strict ZIP reader for .blazon.zip packages. It reads the central directory only,
// supports stored and deflated entries, and refuses anything that could escape the package or exhaust memory:
// absolute paths, "..", backslashes, symlinks, encryption, duplicates, ZIP64, and entries past the limits.
// No new dependency: Node's zlib does the inflating.

export type ZipLimits = { maxTotalBytes: number; maxFiles: number; maxFileBytes: number };

/** The limits Blazon's shared contract suggests: 100 MB uncompressed, 500 files, 25 MB a file. */
export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxTotalBytes: 100 * 1024 * 1024, maxFiles: 500, maxFileBytes: 25 * 1024 * 1024 };

export class UnsafeArchiveError extends Error {
  override name = "UnsafeArchiveError";
}

export type ZipEntry = { name: string; bytes: Buffer };

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Entries macOS and Windows add on their own; they're skipped and reported, never extracted. */
export const isOsJunk = (name: string) => name.startsWith("__MACOSX/") || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/.test(name);

export function readZip(zip: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): { entries: ZipEntry[]; skipped: string[] } {
  const fail = (message: string): never => {
    throw new UnsafeArchiveError(message);
  };
  if (zip.length < 22) fail("not a ZIP archive (too short)");
  // End of central directory: the last 22 bytes, or up to 64 KB earlier when there's a comment.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail("not a ZIP archive (no central directory)");
  const disk = zip.readUInt16LE(eocd + 4);
  const count = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (disk !== 0) fail("multi-part ZIP archives aren't supported");
  if (count === 0xffff || cdOffset === 0xffffffff) fail("ZIP64 archives aren't supported; a brand package must be under 4 GB anyway");
  if (count > limits.maxFiles) fail(`the archive has ${count} entries; the limit is ${limits.maxFiles}`);
  if (cdOffset + cdSize > eocd) fail("the archive's central directory is corrupt");

  const entries: ZipEntry[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== 0x02014b50) fail("the archive's central directory is corrupt");
    const madeBy = zip.readUInt16LE(p + 4) >> 8;
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const compressed = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const external = zip.readUInt32LE(p + 38);
    const local = zip.readUInt32LE(p + 42);
    const rawName = zip.subarray(p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    const name = flags & 0x800 ? rawName.toString("utf8") : rawName.toString("latin1");
    if (flags & 0x1) fail(`"${name}" is encrypted; brand packages can't be`);
    if (name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[a-zA-Z]:/.test(name)) fail(`unsafe path "${name}": paths must be relative, with forward slashes`);
    if (name.split("/").some((part) => part === ".." || part === ".")) fail(`unsafe path "${name}": ".." and "." aren't allowed`);
    // Unix (3) and macOS (19) archives keep the file mode in the high 16 bits.
    if ((madeBy === 3 || madeBy === 19) && ((external >>> 16) & S_IFMT) === S_IFLNK) fail(`"${name}" is a symbolic link; brand packages can't contain links`);
    if (name.endsWith("/")) continue; // a folder
    if (isOsJunk(name)) {
      skipped.push(name);
      continue;
    }
    const key = name.normalize("NFC").toLowerCase();
    if (seen.has(key)) fail(`"${name}" appears twice in the archive`);
    seen.add(key);
    if (size > limits.maxFileBytes) fail(`"${name}" is ${size} bytes; the limit is ${limits.maxFileBytes} a file`);
    total += size;
    if (total > limits.maxTotalBytes) fail(`the archive unpacks to more than ${limits.maxTotalBytes} bytes`);
    if (method !== 0 && method !== 8) fail(`"${name}" uses compression method ${method}; only stored and deflated entries are supported`);

    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) fail(`"${name}" has a corrupt local header`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + compressed > zip.length) fail(`"${name}" runs past the end of the archive`);
    const data = zip.subarray(start, start + compressed);
    let bytes: Buffer;
    if (method === 0) bytes = Buffer.from(data);
    else {
      try {
        // The declared size can lie; the cap stops a ZIP bomb from inflating past it.
        bytes = inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
      } catch {
        fail(`"${name}" couldn't be decompressed, or is bigger than it says`);
      }
    }
    if (bytes!.length !== size) fail(`"${name}" unpacks to ${bytes!.length} bytes but says ${size}`);
    entries.push({ name, bytes: bytes! });
  }
  return { entries, skipped };
}

// A tiny writer, for packages Gesso hands back and for tests. Entries are stored (not compressed) in the order given.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function writeZip(files: Array<{ name: string; bytes: Uint8Array; mode?: number }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const crc = crc32(file.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10); // a fixed time keeps archives byte-identical
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.bytes.length, 18);
    local.writeUInt32LE(file.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.bytes.length, 20);
    central.writeUInt32LE(file.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, Buffer.from(file.bytes));
    centrals.push(central, name);
    offset += 30 + name.length + file.bytes.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
