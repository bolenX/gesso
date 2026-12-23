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
 * non-zero rule, which SVG and the PSDs written here use. Consumes the path.
 */
export function wound(path: Path): Path {
  const out = path.makeAsWinding();
  if (!out) return path;
  path.delete();
  return out;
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
  const path = wound(result);
  const d = pathData(cubicPaths(ck, path), 2);
  path.delete();
  return d;
}
