import type { Frame, Shape, ShapeLayer } from "./schema.js";

// The outlines of shapes as SVG path data, in their box's own coordinates (0, 0 at its top left). One place
// works them out, so the render, SVG, PDF and PSD all draw the same curves from the same starting point.

type Simple = Exclude<Shape, { kind: "compound" }>;
type Corners = [tl: number, tr: number, br: number, bl: number];

/** Handle length of a quarter circle, as a share of its radius. */
const KAPPA = 0.5522847498;
const TAU = Math.PI * 2;

const n = (v: number) => String(Math.round(v * 1e4) / 1e4);
const at = (...points: number[]) => points.map(n).join(" ");

export function shapePath(shape: Simple, w: number, h: number): string {
  switch (shape.kind) {
    case "path":
      return shape.d;
    case "rect":
      return rect(0, 0, w, h, shape.radius ?? 0);
    case "ellipse":
      return ellipse(w, h);
    case "pie":
      return pie(shape, w, h);
    case "arc":
      return arc(shape, w, h);
    case "grid":
      return grid(shape, w, h);
  }
}

/** True for a rectangle or ellipse that SVG, Skia and Photoshop each have a primitive for. */
export function isPrimitive(shape: Shape): shape is { kind: "rect"; radius?: number | undefined } | { kind: "ellipse" } {
  return shape.kind === "ellipse" || (shape.kind === "rect" && !Array.isArray(shape.radius));
}

/** The ends of a shape layer's stroke. An arc's own `cap` counts when it's drawn as a line. */
export function strokeCap(layer: Pick<ShapeLayer, "shape" | "stroke">): "butt" | "round" | "square" | undefined {
  return layer.stroke?.cap ?? (layer.shape.kind === "arc" && !layer.shape.thickness ? layer.shape.cap : undefined);
}

/** Corner radii that fit the box. As in CSS, radii that would overlap along a side all shrink by the same share. */
function fitted(radius: number | Corners, w: number, h: number): Corners {
  const r: Corners = Array.isArray(radius) ? radius : [radius, radius, radius, radius];
  const [tl, tr, br, bl] = r;
  const f = Math.min(1, ...([[w, tl + tr], [h, tr + br], [w, br + bl], [h, bl + tl]] as const).map(([side, sum]) => (sum > 0 ? side / sum : 1)));
  return r.map((v) => v * f) as Corners;
}

/** Clockwise from the end of the top left corner. */
function rect(x: number, y: number, w: number, h: number, radius: number | Corners): string {
  const [tl, tr, br, bl] = fitted(radius, w, h);
  const [r, b, k] = [x + w, y + h, 1 - KAPPA];
  return [
    `M${at(x + tl, y)}`,
    `L${at(r - tr, y)}`,
    tr ? `C${at(r - tr * k, y, r, y + tr * k, r, y + tr)}` : "",
    `L${at(r, b - br)}`,
    br ? `C${at(r, b - br * k, r - br * k, b, r - br, b)}` : "",
    `L${at(x + bl, b)}`,
    bl ? `C${at(x + bl * k, b, x, b - bl * k, x, b - bl)}` : "",
    tl ? `L${at(x, y + tl)}C${at(x, y + tl * k, x + tl * k, y, x + tl, y)}` : "",
    "Z",
  ].join("");
}

/** Degrees from the top, clockwise. */
const radians = (deg: number) => (deg * Math.PI) / 180;

/** Curves along an ellipse from one angle to another (in radians from the top, clockwise), in pieces of up to a quarter turn. */
function sweepTo(cx: number, cy: number, rx: number, ry: number, from: number, to: number): string {
  const steps = Math.max(1, Math.ceil(Math.abs(to - from) / (Math.PI / 2) - 1e-9));
  const step = (to - from) / steps;
  const k = (4 / 3) * Math.tan(step / 4);
  const point = (a: number): [number, number] => [cx + rx * Math.sin(a), cy - ry * Math.cos(a)];
  let out = "";
  for (let i = 0; i < steps; i++) {
    const [a, b] = [from + step * i, from + step * (i + 1)];
    const [[ax, ay], [bx, by]] = [point(a), point(b)];
    out += `C${at(ax + k * rx * Math.cos(a), ay + k * ry * Math.sin(a), bx - k * rx * Math.cos(b), by - k * ry * Math.sin(b), bx, by)}`;
  }
  return out;
}

const ellipse = (w: number, h: number) => `M${at(w / 2, 0)}${sweepTo(w / 2, h / 2, w / 2, h / 2, 0, TAU)}Z`;

function pie({ start, sweep }: { start: number; sweep: number }, w: number, h: number): string {
  if (!sweep) return "";
  if (Math.abs(sweep) >= 360) return ellipse(w, h);
  const [rx, ry, from] = [w / 2, h / 2, radians(start)];
  return `M${at(rx, ry)}L${at(rx + rx * Math.sin(from), ry - ry * Math.cos(from))}${sweepTo(rx, ry, rx, ry, from, from + radians(sweep))}Z`;
}

/** A line along the ellipse in the box, or with a thickness the band just inside it. */
function arc(shape: Extract<Simple, { kind: "arc" }>, w: number, h: number): string {
  const { sweep, thickness } = shape;
  if (!sweep) return "";
  const [rx, ry, from] = [w / 2, h / 2, radians(shape.start)];
  const whole = Math.abs(sweep) >= 360;
  const to = from + (whole ? Math.sign(sweep) * TAU : radians(sweep));
  const point = (x: number, y: number, a: number): [number, number] => [rx + x * Math.sin(a), ry - y * Math.cos(a)];
  const outer = sweepTo(rx, ry, rx, ry, from, to);
  const begin = `M${at(...point(rx, ry, from))}`;
  if (!thickness) return `${begin}${outer}${whole ? "Z" : ""}`;
  const [ix, iy] = [rx - thickness, ry - thickness];
  if (ix <= 0 || iy <= 0) return pie(shape, w, h);
  // The inner edge runs back the other way, which leaves the middle of a ring empty.
  const inner = sweepTo(rx, ry, ix, iy, to, from);
  if (whole) return `${begin}${outer}Z M${at(...point(ix, iy, to))}${inner}Z`;
  const end = (a: number, out: boolean) => {
    const [[px, py], [qx, qy]] = out ? [point(rx, ry, a), point(ix, iy, a)] : [point(ix, iy, a), point(rx, ry, a)];
    if (shape.cap !== "round") return `L${at(qx, qy)}`;
    // Half a circle over the end, bulging the way the arc runs there.
    const forward = Math.sign(sweep) * (out ? 1 : -1);
    const r = Math.hypot(px - qx, py - qy) / 2;
    const [ux, uy] = [Math.cos(a) * r * forward, Math.sin(a) * r * forward];
    const [cx, cy, vx, vy] = [(px + qx) / 2, (py + qy) / 2, (px - qx) / 2, (py - qy) / 2];
    const k = KAPPA;
    return `C${at(px + ux * k, py + uy * k, cx + ux + vx * k, cy + uy + vy * k, cx + ux, cy + uy)}C${at(cx + ux - vx * k, cy + uy - vy * k, qx + ux * k, qy + uy * k, qx, qy)}`;
  };
  return `${begin}${outer}${end(to, true)}${inner}${end(from, false)}Z`;
}

/** Cells in reading order, one outline each. */
function grid(shape: Extract<Simple, { kind: "grid" }>, w: number, h: number): string {
  const { columns, rows, gap = 0, from = 0 } = shape;
  const [cw, ch] = [(w - gap * (columns - 1)) / columns, (h - gap * (rows - 1)) / rows];
  if (cw <= 0 || ch <= 0) return "";
  const cells: string[] = [];
  const last = Math.min(columns * rows, from + (shape.count ?? Infinity));
  for (let i = from; i < last; i++) cells.push(rect((i % columns) * (cw + gap), Math.floor(i / columns) * (ch + gap), cw, ch, shape.radius ?? 0));
  return cells.join(" ");
}

/** SVG path data scaled about the origin. */
export function scalePath(d: string, sx: number, sy: number): string {
  if (sx === 1 && sy === 1) return d;
  return d.replace(/([MLHVCSQTA])([^MLHVCSQTAZ]*)/gi, (_, command: string, rest: string) => {
    const type = command.toUpperCase();
    // An arc's two flags are single digits, which may run into the number after them.
    const args = (rest.match(type === "A" ? ARC_ARGS : NUMBER) ?? []).flatMap((s) => (type === "A" ? ARC_ARG.exec(s)!.slice(1) : [s])).map(Number);
    const by = type === "H" ? [sx] : type === "V" ? [sy] : type === "A" ? [sx, sy, 1, 1, 1, sx, sy] : [sx, sy];
    return command + at(...args.map((v, i) => v * by[i % by.length]!));
  });
}

const NUM = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?`;
const SEP = String.raw`[\s,]*`;
const NUMBER = new RegExp(NUM, "gi");
const ARC = [NUM, NUM, NUM, "[01]", "[01]", NUM, NUM];
const ARC_ARGS = new RegExp(ARC.join(SEP), "gi");
const ARC_ARG = new RegExp(ARC.map((a) => `(${a})`).join(SEP), "i");

/** A shape's own pixel sizes scaled by `s`, and its path or parts stretched as its box is. */
export function scaleShape(shape: Shape, s: number, sx = s, sy = s): Shape {
  const px = (v: number) => Math.round(v * s * 100) / 100;
  switch (shape.kind) {
    case "path":
      return { ...shape, d: scalePath(shape.d, sx, sy) };
    case "rect":
      return shape.radius ? { ...shape, radius: Array.isArray(shape.radius) ? (shape.radius.map(px) as Corners) : shape.radius * s } : shape;
    case "arc":
      return shape.thickness ? { ...shape, thickness: px(shape.thickness) } : shape;
    case "grid":
      return { ...shape, ...(shape.gap ? { gap: px(shape.gap) } : {}), ...(shape.radius ? { radius: px(shape.radius) } : {}) };
    case "compound":
      return {
        ...shape,
        parts: shape.parts.map((part) => ({
          ...part,
          shape: scaleShape(part.shape, s, sx, sy) as typeof part.shape,
          ...(part.frame ? { frame: scaleFrame(part.frame, s, sx, sy) } : {}),
        })),
      };
    case "ellipse":
    case "pie":
      return shape;
  }
}

/** A frame inside a box that has been scaled. */
export function scaleFrame(frame: Frame, s: number, sx = s, sy = s): Frame {
  const px = (v: number, by: number) => Math.round(v * by * 100) / 100;
  if ("x" in frame) return { x: px(frame.x, sx), y: px(frame.y, sy), w: px(frame.w, sx), h: px(frame.h, sy) };
  const length = <T>(v: T) => (typeof v === "number" ? (px(v, s) as T) : v);
  return {
    ...frame,
    ...(frame.margin !== undefined ? { margin: Array.isArray(frame.margin) ? [px(frame.margin[0], s), px(frame.margin[1], s)] : px(frame.margin, s) } : {}),
    ...(frame.w !== undefined ? { w: length(frame.w) } : {}),
    ...(frame.h !== undefined ? { h: length(frame.h) } : {}),
  };
}
