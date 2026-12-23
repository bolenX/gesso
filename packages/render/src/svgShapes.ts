import type { Frame, Layer, ShapeLayer } from "@gesso/core";
import type { CanvasKit, Path } from "canvaskit-wasm";
import sharp from "sharp";
import { loadCanvasKit } from "./canvaskit.js";
import { cubicPaths, pathData, wound } from "./paths.js";

// Reads an SVG file, such as a line icon, as shape layers: outlines, fills and strokes that stay live in
// Photoshop. It covers what icons and logos are drawn with, and names what it leaves out.

export type SvgShapeOptions = {
  id: string;
  name?: string;
  /** Where the drawing goes: it's fitted inside and centred. Sizes in px; with only one, the other follows the drawing's proportions. */
  frame: ({ x: number; y: number } | Omit<Extract<Frame, { anchor: unknown }>, "w" | "h">) & { w?: number; h?: number };
  /** Draws everything in this colour. */
  color?: string | undefined;
  /** The weight of every line, in px as placed. */
  strokeWidth?: number | undefined;
};

/** One shape layer, or a group of them when the drawing has several colours. */
export type SvgShapes = { layer: Layer; warnings: string[] };

type Node = { name: string; attrs: Record<string, string>; children: Node[]; text: string };
type Matrix = [number, number, number, number, number, number];
type Rule = { name?: string; ids: string[]; classes: string[]; weight: number; props: Record<string, string> };

/** Properties that pass from an element to what's inside it, with their starting values. */
const INHERITED: Record<string, string> = {
  fill: "black",
  stroke: "none",
  "stroke-width": "1",
  "stroke-linecap": "butt",
  "stroke-linejoin": "miter",
  "stroke-dasharray": "none",
  "fill-rule": "nonzero",
  "fill-opacity": "1",
  "stroke-opacity": "1",
  color: "black",
  visibility: "visible",
};
const OWN = ["opacity", "display", "clip-path", "mask", "filter", "vector-effect", "stop-color"];
const DEFINITIONS = new Set(["defs", "symbol", "clippath", "mask", "pattern", "marker", "lineargradient", "radialgradient", "filter", "style", "title", "desc", "metadata", "script"]);
const LEFT_OUT = new Set(["text", "image", "foreignobject", "video", "switch"]);
const MAX_SHAPES = 2000;
const MAX_LENGTH = 2_000_000;
const MAX_RULES = 2000;
/** Elements drawn, counting each again wherever a <use> repeats it. */
const MAX_DRAWN = 20_000;
const TOO_DETAILED = "The SVG is too detailed for shapes";
const AS_IMAGE = "import it as an image with asset_import";

/** One painted outline, in px from the frame's corner. `plain` ones have every outline and hole turned the same way as each other's. */
type Piece = { path: Path; fill?: string; stroke?: NonNullable<ShapeLayer["stroke"]>; opacity: number; plain: boolean };

export async function svgShapes(source: string, options: SvgShapeOptions): Promise<SvgShapes> {
  if (source.length > MAX_LENGTH) throw new Error(`${TOO_DETAILED} (over 2 MB of outlines): ${AS_IMAGE}`);
  const root = parse(source);
  if (!root) throw new Error("That isn't an SVG file: it has no <svg> element");
  const ck = await loadCanvasKit();
  const reader = new Reader(ck, root, options);
  try {
    await reader.read();
    return { layer: reader.layer(), warnings: [...reader.warnings].slice(0, 20) };
  } finally {
    reader.release();
  }
}

class Reader {
  readonly warnings = new Set<string>();
  private pieces: Piece[] = [];
  private byId = new Map<string, Node>();
  private rules: Rule[] = [];
  private drawn = 0;
  private colors = new Map<string, string>();
  /** The part of the drawing that shows, in its own units. */
  private view = { x: 0, y: 0, w: 0, h: 0 };
  private scale = 1;
  private frame: Frame & { w: number; h: number };

  constructor(
    private ck: CanvasKit,
    private root: Node,
    private options: SvgShapeOptions,
  ) {
    const visit = (node: Node) => {
      if (node.attrs.id) this.byId.set(node.attrs.id, node);
      if (node.name === "style") this.rules = this.rules.concat(parseRules(node.text));
      node.children.forEach(visit);
    };
    visit(root);
    if (this.rules.length > MAX_RULES) throw new Error(`${TOO_DETAILED} (over ${MAX_RULES} style rules): ${AS_IMAGE}`);
    this.rules.sort((a, b) => a.weight - b.weight);
    const size = (key: string) => (/%$/.test(root.attrs[key] ?? "%") ? undefined : parseFloat(root.attrs[key]!) || undefined);
    this.view = viewBox(root) ?? { x: 0, y: 0, w: size("width") ?? size("height") ?? 100, h: size("height") ?? size("width") ?? 100 };
    const { w, h } = options.frame;
    if (!w && !h) throw new Error("The frame needs a size in px: w, h or both");
    const aspect = this.view.w / this.view.h;
    this.frame = { ...options.frame, w: w ?? round(h! * aspect), h: h ?? round(w! / aspect) };
  }

  release(): void {
    this.pieces.forEach((p) => p.path.delete());
  }

  async read(): Promise<void> {
    const matrix = fit(this.view, this.frame);
    this.scale = matrix[0];
    await this.draw(this.root.children, matrix, this.styleOf(this.root, INHERITED), 1, 0);
    if (!this.pieces.length) throw new Error(`The SVG has nothing to draw as shapes${this.warnings.size ? `: ${[...this.warnings].slice(0, 20).join("; ")}` : ""}`);
  }

  private async draw(nodes: Node[], matrix: Matrix, inherited: Record<string, string>, opacity: number, depth: number): Promise<void> {
    if (depth > 40) throw new Error("The SVG is nested too deeply, or uses itself");
    for (const node of nodes) {
      if (++this.drawn > MAX_DRAWN) throw new Error(`${TOO_DETAILED} (over ${MAX_DRAWN} elements): ${AS_IMAGE}`);
      if (LEFT_OUT.has(node.name)) this.warnings.add(`<${node.name}> is left out${node.name === "text" ? "; add it as a text layer" : ""}`);
      if (DEFINITIONS.has(node.name) || LEFT_OUT.has(node.name)) continue;
      const style = this.styleOf(node, inherited);
      if (style.display === "none") continue;
      const alpha = opacity * share(style.opacity);
      if (alpha <= 0) continue;
      const at = multiply(matrix, parseTransform(node.attrs.transform));
      if (style["clip-path"] && !this.clipsNothing(style["clip-path"])) this.warnings.add("clip paths are left out, so clipped shapes show whole");
      for (const kind of ["mask", "filter"]) if (style[kind] && style[kind] !== "none") this.warnings.add(`${kind}s are left out`);

      if (node.name === "g" || node.name === "a") await this.draw(node.children, at, style, alpha, depth + 1);
      else if (node.name === "svg") await this.draw(node.children, this.viewport(node, node.attrs, at), style, alpha, depth + 1);
      else if (node.name === "use") {
        const target = this.byId.get((node.attrs.href ?? node.attrs["xlink:href"] ?? "").replace(/^#/, ""));
        if (!target) continue;
        const moved = multiply(at, [1, 0, 0, 1, this.length(node.attrs.x, "w"), this.length(node.attrs.y, "h")]);
        if (target.name === "symbol" || target.name === "svg") {
          const own = { ...target.attrs, ...node.attrs, x: "0", y: "0" };
          await this.draw(target.children, this.viewport(target, own, moved), this.styleOf(target, style), alpha, depth + 1);
        } else await this.draw([target], moved, style, alpha, depth + 1);
      } else await this.shape(node, at, style, alpha);
    }
  }

  /** The matrix inside a nested drawing: its viewBox fitted into the place it's given. */
  private viewport(node: Node, attrs: Record<string, string>, matrix: Matrix): Matrix {
    const moved = multiply(matrix, [1, 0, 0, 1, this.length(attrs.x, "w"), this.length(attrs.y, "h")]);
    const box = viewBox(node);
    return box ? multiply(moved, fit(box, { w: this.length(attrs.width ?? "100%", "w"), h: this.length(attrs.height ?? "100%", "h") })) : moved;
  }

  private async shape(node: Node, matrix: Matrix, style: Record<string, string>, opacity: number): Promise<void> {
    const d = this.outline(node);
    if (!d || style.visibility !== "visible") return;
    const fill = node.name === "line" ? undefined : await this.paint(style.fill!, style, share(style["fill-opacity"]));
    // Lines keep an even weight: a drawing stretched one way would need uneven ones.
    const scale = style["vector-effect"] === "non-scaling-stroke" ? 1 : Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
    const width = this.options.strokeWidth ?? this.length(style["stroke-width"], "w") * scale;
    const line = width > 0 ? await this.paint(style.stroke!, style, share(style["stroke-opacity"])) : undefined;
    if (!fill && !line) return;
    if (this.pieces.length >= MAX_SHAPES) throw new Error(`${TOO_DETAILED} (over ${MAX_SHAPES} of them): ${AS_IMAGE}`);
    const path = this.ck.Path.MakeFromSVGString(d);
    if (!path) {
      this.warnings.add(`a <${node.name}> with an outline that can't be read is left out`);
      return;
    }
    const stroke = line ? { paint: line, width: round(width), ...lineStyle(style, scale, (m) => this.warnings.add(m)) } : undefined;
    const [a, b, c, e, f, g] = matrix;
    path.transform(a, c, f, b, e, g, 0, 0, 1);
    const add = (outline: Path, paints: Pick<Piece, "fill" | "stroke">, plain = false) => this.pieces.push({ path: outline, opacity, plain, ...paints });
    if (!fill) return void add(path, { stroke: stroke! });
    const evenOdd = style["fill-rule"] === "evenodd";
    if (evenOdd) path.setFillType(this.ck.FillType.EvenOdd);
    else if (stroke) return void add(path, { fill, stroke });
    const traced = stroke ? path.copy() : undefined;
    const area = wound(this.ck, path, !evenOdd);
    // A line has to follow the outline as it was, so it can't share a redrawn one.
    if (area.how === "redrawn" && traced) {
      add(area.path, { fill });
      return void add(traced, { stroke: stroke! });
    }
    traced?.delete();
    add(area.path, { fill, ...(stroke ? { stroke } : {}) }, area.how === "turned");
  }

  /** An element's outline as path data in its own units. */
  private outline({ name, attrs }: Node): string | undefined {
    const x = (key: string) => this.length(attrs[key], "w");
    const y = (key: string) => this.length(attrs[key], "h");
    const ellipse = (cx: number, cy: number, rx: number, ry: number) => (rx > 0 && ry > 0 ? `M${cx + rx} ${cy}A${rx} ${ry} 0 1 1 ${cx - rx} ${cy}A${rx} ${ry} 0 1 1 ${cx + rx} ${cy}Z` : undefined);
    switch (name) {
      case "path":
        return attrs.d;
      case "circle":
        return ellipse(x("cx"), y("cy"), x("r"), x("r"));
      case "ellipse":
        return ellipse(x("cx"), y("cy"), x("rx"), y("ry"));
      case "line":
        return `M${x("x1")} ${y("y1")}L${x("x2")} ${y("y2")}`;
      case "polyline":
      case "polygon": {
        const points = numbers(attrs.points);
        if (points.length < 4) return undefined;
        return `M${points.slice(0, points.length - (points.length % 2)).join(" ")}${name === "polygon" ? "Z" : ""}`;
      }
      case "rect": {
        const [l, t, w, h] = [x("x"), y("y"), x("width"), y("height")];
        if (w <= 0 || h <= 0) return undefined;
        const rx = Math.min(attrs.rx ? x("rx") : y("ry"), w / 2);
        const ry = Math.min(attrs.ry ? y("ry") : x("rx"), h / 2);
        if (rx <= 0 || ry <= 0) return `M${l} ${t}h${w}v${h}h${-w}Z`;
        const corner = (dx: number, dy: number) => `a${rx} ${ry} 0 0 1 ${dx} ${dy}`;
        return `M${l + rx} ${t}h${w - 2 * rx}${corner(rx, ry)}v${h - 2 * ry}${corner(-rx, ry)}h${2 * rx - w}${corner(-rx, -ry)}v${2 * ry - h}${corner(rx, -ry)}Z`;
      }
      default:
        this.warnings.add(`<${name}> is left out`);
        return undefined;
    }
  }

  /** A paint as hex, or nothing for "none". */
  private async paint(value: string, style: Record<string, string>, opacity: number): Promise<string | undefined> {
    let color = value.trim();
    if (color === "none" || color === "transparent" || opacity <= 0) return undefined;
    const ref = /^url\(["']?#([^"')]+)["']?\)\s*(.*)$/.exec(color);
    if (ref) {
      const target = this.byId.get(ref[1]!);
      if (target?.name === "pattern") this.warnings.add("pattern fills are left out");
      const stops = this.stops(target);
      if (stops && !this.options.color) this.warnings.add("gradients become their first colour; set the layer's fill to a gradient to have one");
      color = stops ?? (ref[2] || "none");
      if (color === "none") return undefined;
    }
    if (this.options.color) color = this.options.color;
    else if (/^currentcolor$/i.test(color)) color = /^currentcolor$/i.test(style.color!) ? "black" : style.color!;
    const hex = await this.hex(color);
    if (!hex) return undefined;
    const alpha = (hex.length > 7 ? parseInt(hex.slice(7), 16) / 255 : 1) * opacity;
    if (alpha <= 0) return undefined;
    return hex.slice(0, 7) + (alpha < 1 ? Math.round(alpha * 255).toString(16).padStart(2, "0").toUpperCase() : "");
  }

  /** The first colour of a gradient, which may take its stops from another. */
  private stops(node: Node | undefined, depth = 0): string | undefined {
    if (!node || depth > 5 || !/gradient$/.test(node.name)) return undefined;
    const stop = node.children.find((c) => c.name === "stop");
    if (stop) return this.styleOf(stop, INHERITED)["stop-color"] ?? "black";
    return this.stops(this.byId.get((node.attrs.href ?? node.attrs["xlink:href"] ?? "").replace(/^#/, "")), depth + 1);
  }

  /** Any CSS colour as hex, by asking sharp for a pixel of it. */
  private async hex(color: string): Promise<string | undefined> {
    const known = this.colors.get(color);
    if (known !== undefined) return known || undefined;
    let hex = "";
    try {
      const [r, g, b, a] = await sharp({ create: { width: 1, height: 1, channels: 4, background: color } }).raw().toBuffer();
      hex = `#${[r!, g!, b!, ...(a === 255 ? [] : [a!])].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
    } catch {
      this.warnings.add(`the colour "${color.slice(0, 40)}" can't be read, so what it paints is left out`);
    }
    this.colors.set(color, hex);
    return hex || undefined;
  }

  /** An element's style: what it inherits, its attributes, the file's rules that name it, then its own style attribute. */
  private styleOf(node: Node, inherited: Record<string, string>): Record<string, string> {
    const style: Record<string, string> = {};
    for (const key of Object.keys(INHERITED)) style[key] = inherited[key]!;
    const classes = new Set((node.attrs.class ?? "").split(/\s+/));
    const matched = this.rules.filter((r) => (!r.name || r.name === node.name) && r.ids.every((id) => node.attrs.id === id) && r.classes.every((c) => classes.has(c)));
    for (const props of [node.attrs, ...matched.map((r) => r.props), parseProps(node.attrs.style ?? "")]) {
      for (const key of [...Object.keys(INHERITED), ...OWN]) if (props[key] !== undefined && props[key] !== "inherit") style[key] = props[key].trim();
    }
    return style;
  }

  private length(value: string | undefined, along: "w" | "h"): number {
    const n = parseFloat(value ?? "");
    if (!Number.isFinite(n)) return 0;
    return value!.trim().endsWith("%") ? (n / 100) * this.view[along] : n;
  }

  /** Whether a clip path is only the drawing's own edges, as design tools write it. */
  private clipsNothing(value: string): boolean {
    const id = /#([^"')]+)/.exec(value)?.[1];
    if (value === "none" || !id) return true;
    const only = this.byId.get(id)?.children ?? [];
    if (only.length !== 1 || only[0]!.name !== "rect" || only[0]!.attrs.transform) return false;
    const { attrs } = only[0]!;
    const [l, t] = [this.length(attrs.x, "w"), this.length(attrs.y, "h")];
    const { x, y, w, h } = this.view;
    return l <= x && t <= y && l + this.length(attrs.width, "w") >= x + w && t + this.length(attrs.height, "h") >= y + h;
  }

  /** The pieces as layers: neighbours that paint alike become one shape where that looks the same. */
  layer(): Layer {
    const { id, name = id } = this.options;
    const frame = this.frame;
    const merged: Array<Piece & { boxes: number[][]; look: string }> = [];
    for (const piece of this.pieces) {
      const look = JSON.stringify([piece.fill, piece.stroke, piece.opacity]);
      const pad = (piece.stroke?.width ?? 0) * (piece.stroke?.join === "miter" ? 2 : 0.5);
      const [l, t, r, b] = piece.path.computeTightBounds() as unknown as [number, number, number, number];
      const box = [l - pad, t - pad, r + pad, b + pad];
      const [w, h] = [this.view.w * this.scale, this.view.h * this.scale];
      const past = Math.max((frame.w - w) / 2 - l, r - (frame.w + w) / 2, (frame.h - h) / 2 - t, b - (frame.h + h) / 2) + (piece.stroke?.width ?? 0) / 2;
      if (past > Math.max(1, Math.max(w, h) / 100)) this.warnings.add("the drawing runs past its edges, where a browser would crop it; here all of it shows");
      const last = merged.at(-1);
      const solid = piece.opacity === 1 && [piece.fill, piece.stroke?.paint].every((p) => !p || String(p).length === 7);
      const joins = () => solid && (!piece.fill || (!piece.stroke && piece.plain && last!.plain));
      const apart = () => last!.boxes.every((o) => o[0]! >= box[2]! || box[0]! >= o[2]! || o[1]! >= box[3]! || box[1]! >= o[3]!);
      // Of one colour, lines can cross, and so can fills whose outlines run the same way: elsewhere they'd cut holes in each other.
      if (last?.look === look && (joins() || apart())) {
        last.path.addPath(piece.path);
        last.boxes.push(box);
        last.plain &&= piece.plain;
      } else merged.push({ ...piece, boxes: [box], look });
    }
    const shape = ({ path, fill, stroke, opacity }: Piece) => ({
      type: "shape" as const,
      shape: { kind: "path" as const, d: pathData(cubicPaths(this.ck, path), 3) },
      ...(fill ? { fill } : {}),
      ...(stroke ? { stroke } : {}),
      ...(opacity < 1 ? { opacity: round(opacity) } : {}),
    });
    const layers = merged.map(shape).filter((l) => l.shape.d);
    if (!layers.length) throw new Error("The SVG has nothing to draw as shapes");
    if (layers.length === 1) return { id, name, frame, ...layers[0]! };
    const inside = { x: 0, y: 0, w: frame.w, h: frame.h };
    return { id, name, type: "group", frame, children: layers.map((l, i) => ({ id: `${id}-${i + 1}`, name: `${name} ${i + 1}`, frame: inside, ...l })) };
  }
}

const round = (v: number) => Math.round(v * 1000) / 1000;
/** An opacity, which can be a percentage. */
const share = (value = "1") => {
  const n = parseFloat(value) / (value.trim().endsWith("%") ? 100 : 1);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
};
const numbers = (value = "") => (value.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);

function lineStyle(style: Record<string, string>, scale: number, warn: (message: string) => void) {
  const cap = (["round", "square"] as const).find((c) => c === style["stroke-linecap"]);
  const join = (["round", "bevel"] as const).find((j) => j === style["stroke-linejoin"]);
  const dashes = numbers(style["stroke-dasharray"]);
  if (dashes.length > 2) warn("a dash pattern keeps its first dash and gap only");
  const [on, off = on] = dashes;
  return { ...(cap ? { cap } : {}), ...(join ? { join } : {}), ...(on !== undefined && off! > 0 ? { dash: [round(on * scale), round(off! * scale)] as [number, number] } : {}) };
}

function viewBox(node: Node): { x: number; y: number; w: number; h: number } | undefined {
  const [x, y, w, h] = numbers(node.attrs.viewbox);
  return w! > 0 && h! > 0 ? { x: x!, y: y!, w: w!, h: h! } : undefined;
}

/** Scales a box to fit inside another, centred. */
function fit(box: { x: number; y: number; w: number; h: number }, into: { w: number; h: number }): Matrix {
  const s = Math.min(into.w / box.w, into.h / box.h);
  return [s, 0, 0, s, (into.w - box.w * s) / 2 - box.x * s, (into.h - box.h * s) / 2 - box.y * s];
}

/** Applies n, then m. */
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

function parseTransform(value = ""): Matrix {
  let out: Matrix = [1, 0, 0, 1, 0, 0];
  for (const step of value.split(")").slice(0, -1)) {
    const at = step.lastIndexOf("(");
    const [name, args] = [/[a-z]*$/i.exec(step.slice(0, Math.max(0, at)).trimEnd().slice(-12))![0], step.slice(at + 1)];
    const [a = 0, b, c, d = 0, e = 0, f = 0] = numbers(args);
    const rad = (a * Math.PI) / 180;
    const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
    const move: Matrix | undefined =
      name === "matrix" ? [a, b ?? 0, c ?? 0, d, e, f]
      : name === "translate" ? [1, 0, 0, 1, a, b ?? 0]
      : name === "scale" ? [a, 0, 0, b ?? a, 0, 0]
      : name === "rotate" ? multiply(multiply([1, 0, 0, 1, b ?? 0, c ?? 0], [cos, sin, -sin, cos, 0, 0]), [1, 0, 0, 1, -(b ?? 0), -(c ?? 0)])
      : name === "skewX" ? [1, 0, Math.tan(rad), 1, 0, 0]
      : name === "skewY" ? [1, Math.tan(rad), 0, 1, 0, 0]
      : undefined;
    if (move) out = multiply(out, move);
  }
  return out;
}

function parseProps(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split(";").flatMap((part) => {
      const at = part.indexOf(":");
      return at > 0 ? [[part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).replace(/!important/i, "").trim()]] : [];
    }),
  );
}

/** A stylesheet's plain rules; those inside @media and the like are skipped. */
function parseRules(css: string): Rule[] {
  const plain = css
    .split("/*")
    .map((part, i) => (i ? part.split("*/").slice(1).join("*/") : part))
    .join("");
  return plain.split("}").flatMap((rule) => {
    const [selectors = "", body, inner] = rule.split("{");
    if (body === undefined || inner !== undefined) return [];
    const props = parseProps(body);
    return selectors.split(",").flatMap((selector) => {
      // Selectors that look at an element's surroundings aren't followed.
      const parts = /^(\*|[a-z][\w-]*)?((?:[.#][\w-]+)*)$/i.exec(selector.trim());
      if (!parts?.[0]) return [];
      const marks = parts[2]!.match(/[.#][\w-]+/g) ?? [];
      const [ids, classes] = ["#", "."].map((mark) => marks.filter((m) => m[0] === mark).map((m) => m.slice(1))) as [string[], string[]];
      const name = parts[1] && parts[1] !== "*" ? parts[1].toLowerCase() : undefined;
      return [{ name, ids, classes, weight: ids.length * 100 + classes.length * 10 + (name ? 1 : 0), props }];
    });
  });
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (value: string) =>
  value.replace(/&(#x?[\da-f]+|\w+);/gi, (all, e: string) => {
    if (e[0] !== "#") return ENTITIES[e] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** The file's <svg> element and what's in it. Names are lower-cased, and any namespace prefix on an element is dropped. */
function parse(source: string): Node | undefined {
  const top: Node = { name: "", attrs: {}, children: [], text: "" };
  const open = [top];
  let i = 0;
  const skip = (end: string) => {
    const at = source.indexOf(end, i);
    i = at < 0 ? source.length : at + end.length;
  };
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    const node = open.at(-1)!;
    node.text += decode(source.slice(i, lt < 0 ? source.length : lt));
    if (lt < 0) break;
    i = lt;
    if (source.startsWith("<!--", i)) skip("-->");
    else if (source.startsWith("<![CDATA[", i)) {
      const from = i + 9;
      skip("]]>");
      node.text += source.slice(from, i - 3);
    } else if (source.startsWith("<!", i)) {
      // A doctype can hold declarations of its own in [brackets].
      const gt = source.indexOf(">", i);
      skip(source.slice(i, gt < 0 ? undefined : gt).includes("[") ? "]>" : ">");
    } else if (source.startsWith("<?", i)) skip("?>");
    else if (source[i + 1] === "/") {
      const name = localName(source.slice(i + 2, source.indexOf(">", i)).trim());
      skip(">");
      const at = open.map((n) => n.name).lastIndexOf(name);
      if (at > 0) open.length = at;
    } else {
      const tag = /^<([^\s/>]+)/.exec(source.slice(i, i + 200));
      if (!tag) {
        i++;
        continue;
      }
      i += tag[0].length;
      const child: Node = { name: localName(tag[1]!), attrs: {}, children: [], text: "" };
      node.children.push(child);
      ATTRIBUTE.lastIndex = i;
      for (let m = ATTRIBUTE.exec(source); m; m = ATTRIBUTE.exec(source)) {
        i = ATTRIBUTE.lastIndex;
        if (m[1]) child.attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? "");
        else {
          if (m[4] === ">") open.push(child);
          if (open.length > 200) throw new Error("The SVG is nested too deeply to read, or isn't well formed");
          break;
        }
      }
    }
  }
  const find = (node: Node): Node | undefined => (node.name === "svg" ? node : node.children.map(find).find(Boolean));
  return find(top);
}

const localName = (name: string) => name.replace(/^.*:/, "").toLowerCase();
/** The next attribute, or the end of the tag. */
const ATTRIBUTE = /\s*(?:([^\s=/>"']{1,100})\s*=\s*(?:"([^"]*)"|'([^']*)')|(\/?>)|[^\s>])/y;
