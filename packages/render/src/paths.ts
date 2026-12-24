import type { CanvasKit, Path } from "canvaskit-wasm";
import { loadCanvasKit } from "./canvaskit.js";

/** A subpath as cubic Béziers: its first point, then two handles and an end point for each piece. */
export type Subpath = { points: number[]; closed: boolean };

/** A path's outlines as cubic Béziers, for vector output. Arcs and circles come through as conics and are converted. */
export function cubicPaths(ck: CanvasKit, path: Path): Subpath[] {
  const cmds = path.toCmds();
  const out: Subpath[] = [];
  let current: Subpath | undefined;
  let [x, y] = [0, 0];
  const cubic = (c1x: number, c1y: number, c2x: number, c2y: number, ex: number, ey: number) => {
    current!.points.push(c1x, c1y, c2x, c2y, ex, ey);
    [x, y] = [ex, ey];
  };
  for (let i = 0; i < cmds.length; ) {
    const verb = cmds[i++]!;
    const n = (k: number) => cmds[i + k]!;
    if (verb === ck.MOVE_VERB) {
      current = { points: [n(0), n(1)], closed: false };
      out.push(current);
      [x, y] = [n(0), n(1)];
      i += 2;
    } else if (verb === ck.LINE_VERB) {
      cubic(x, y, n(0), n(1), n(0), n(1));
      i += 2;
    } else if (verb === ck.QUAD_VERB || verb === ck.CONIC_VERB) {
      // A quadratic is a conic with weight 1; k = 4w / (3(1 + w)) gives the cubic handles.
      const w = verb === ck.CONIC_VERB ? n(4) : 1;
      const k = (4 * w) / (3 * (1 + w));
      cubic(x + (n(0) - x) * k, y + (n(1) - y) * k, n(2) + (n(0) - n(2)) * k, n(3) + (n(1) - n(3)) * k, n(2), n(3));
      i += verb === ck.CONIC_VERB ? 5 : 4;
    } else if (verb === ck.CUBIC_VERB) {
      cubic(n(0), n(1), n(2), n(3), n(4), n(5));
      i += 6;
    } else if (verb === ck.CLOSE_VERB && current) {
      current.closed = true;
    }
  }
  return out.filter((p) => p.points.length > 2);
}

/** Subpaths as SVG path data, straight pieces as lines. */
export function pathData(paths: Subpath[], places = 3): string {
  const f = (v: number) => String(+v.toFixed(places));
  return paths
    .map(({ points: p, closed }) => {
      let d = `M${f(p[0]!)} ${f(p[1]!)}`;
      for (let i = 2; i < p.length; i += 6) {
        const [x0, y0, c1x, c1y, c2x, c2y, x, y] = p.slice(i - 2, i + 6) as [number, number, number, number, number, number, number, number];
        const straight = c1x === x0 && c1y === y0 && c2x === x && c2y === y;
        d += straight ? `L${f(x)} ${f(y)}` : `C${[c1x, c1y, c2x, c2y, x, y].map(f).join(" ")}`;
      }
      return d + (closed ? "Z" : "");
    })
    .join(" ");
}

/**
 * The same area with every hole's outline running against the one around it, so it fills the same under the
 * non-zero rule, which SVG and the PSDs written here use. Outlines that cross each other can't be turned to do
 * that: they're redrawn as the edges of the area, or with `keep` left as they are. Consumes the path.
 */
export function wound(ck: CanvasKit, path: Path, keep = false): { path: Path; how: "turned" | "redrawn" | "kept" } {
  const paths = cubicPaths(ck, path);
  // Every outline is held against every other, which would take minutes for a drawing of thousands.
  const detail = paths.reduce((n, p) => n + p.points.length, 0);
  const turned = paths.length <= 400 && paths.length * detail <= 5_000_000 && detail <= 60_000 ? parse(ck, turnHoles(ck, paths)) : null;
  if (turned && sameArea(ck, path, turned)) {
    path.delete();
    return { path: turned, how: "turned" };
  }
  turned?.delete();
  const redrawn = keep ? undefined : redraw(path);
  if (!redrawn) return { path, how: "kept" };
  path.delete();
  return { path: redrawn, how: "redrawn" };
}

const parse = (ck: CanvasKit, paths: Subpath[]) => (paths.length ? ck.Path.MakeFromSVGString(pathData(paths, 6)) : null);

function redraw(path: Path): Path | undefined {
  const apart = path.copy();
  const out = apart.simplify() ? apart.makeAsWinding() : null;
  apart.delete();
  return out ?? undefined;
}

/** Turns each outline by how many others it lies inside: the outermost one way, the ones in those the other, and so on. */
function turnHoles(ck: CanvasKit, paths: Subpath[]): Subpath[] {
  const areas = paths.map((p) => parse(ck, [{ ...p, closed: true }]));
  const around = paths.map(alongside);
  const boxes = around.map(boxOf);
  const samples = around.map((points) => points.filter((_, k) => k % Math.ceil(points.length / 64) === 0));
  const out = paths.map((p, i) => {
    const depth = areas.filter((area, j) => j !== i && area && overlap(boxes[i]!, boxes[j]!) && samples[i]!.filter(([x, y]) => area.contains(x, y)).length > samples[i]!.length / 2).length;
    const clockwise = signedArea(around[i]!) > 0;
    if (clockwise === (depth % 2 === 0)) return p;
    const pairs = Array.from({ length: p.points.length / 2 }, (_, k) => [p.points[2 * k]!, p.points[2 * k + 1]!]);
    return { ...p, points: pairs.reverse().flat() };
  });
  areas.forEach((area) => area?.delete());
  return out;
}

/** Points along an outline, four to a piece. */
function alongside({ points: p }: Subpath): Array<[number, number]> {
  const out: Array<[number, number]> = [[p[0]!, p[1]!]];
  for (let i = 2; i < p.length; i += 6) {
    for (const t of [0.25, 0.5, 0.75, 1]) {
      const at = (k: number) => (1 - t) ** 3 * p[i - 2 + k]! + 3 * (1 - t) ** 2 * t * p[i + k]! + 3 * (1 - t) * t * t * p[i + 2 + k]! + t ** 3 * p[i + 4 + k]!;
      out.push([at(0), at(1)]);
    }
  }
  return out;
}

type Edges = [number, number, number, number];
const boxOf = (points: Array<[number, number]>) => points.reduce<Edges>(([l, t, r, b], [x, y]) => [Math.min(l, x), Math.min(t, y), Math.max(r, x), Math.max(b, y)], [Infinity, Infinity, -Infinity, -Infinity]);
const overlap = (a: Edges, b: Edges) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

const signedArea = (points: Array<[number, number]>) => points.reduce((sum, [x, y], i) => sum + x * points[(i + 1) % points.length]![1] - points[(i + 1) % points.length]![0] * y, 0);

/** Whether two paths fill the same points of a grid laid over them, and of one over each outline, for small details. */
function sameArea(ck: CanvasKit, a: Path, b: Path): boolean {
  const same = ([l, t, r, bottom]: number[], n: number) => {
    for (let i = 0; i < n * n; i++) {
      const [x, y] = [l! + (((i % n) + 0.5) / n) * (r! - l!), t! + ((Math.floor(i / n) + 0.5) / n) * (bottom! - t!)];
      if (a.contains(x, y) !== b.contains(x, y)) return false;
    }
    return true;
  };
  // An outline with nothing over or in it fills the same whichever way it runs.
  const boxes = cubicPaths(ck, a).map((p) => boxOf(alongside(p)));
  const mixed = boxes.filter((box, i) => boxes.some((other, j) => j !== i && overlap(box, other)));
  if (!mixed.length && a.getFillType().value === ck.FillType.Winding.value) return true;
  return same([...a.computeTightBounds()], 48) && mixed.every((box) => same(box, 12));
}

/** Part of a drawing's outline: SVG path data filled by one rule, and how it joins the parts before it. */
export type PathPart = { d: string; evenOdd?: boolean; op?: "add" | "subtract" | "intersect" | "exclude" };

/** The parts combined into one outline that fills the same under the non-zero rule, as SVG path data. */
export async function combinePaths(parts: PathPart[]): Promise<string> {
  const ck = await loadCanvasKit();
  const ops = { add: ck.PathOp.Union, subtract: ck.PathOp.Difference, intersect: ck.PathOp.Intersect, exclude: ck.PathOp.XOR };
  let result: Path | undefined;
  for (const { d, evenOdd, op = "add" } of parts) {
    const piece = ck.Path.MakeFromSVGString(d);
    if (!piece) throw new Error(`Invalid SVG path "${d}"`);
    if (evenOdd) piece.setFillType(ck.FillType.EvenOdd);
    if (!result) {
      result = piece;
      continue;
    }
    const combined: Path = ck.Path.MakeFromOp(result, piece, ops[op]) ?? new ck.Path();
    result.delete();
    piece.delete();
    result = combined;
  }
  if (!result) return "";
  const { path } = wound(ck, result);
  const d = pathData(cubicPaths(ck, path), 2);
  path.delete();
  return d;
}
