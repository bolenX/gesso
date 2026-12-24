import { select, type Doc, type Layer, type Op } from "@gesso/core";
import { capHeight, defaultAssetLoader, fontFor, loadFonts, svgShapes, type AssetLoader } from "@gesso/render";

// Recipes: a skill's parameterised patches (skills/<name>/recipe.json). skill_apply fills one in and applies
// it as a single revision, so a proven layer setup (frequency separation, a flambient stack, a duotone) is one call.
//
// Templates are patch ops with placeholders in strings:
//   "{{name}}"                  a parameter; alone in a string it keeps its type (number, array, object)
//   "{{name.frame}}"            a field of a layer or artboard parameter (layers: the layer; artboards: its frame)
//   "{{name[i]}}"               an item of a list, by number or by a name that is one
//   "{{name | other}}"          the first of them that isn't null
//   "{{= expr}}"                arithmetic on numbers: + - * / ( ), < > <= >= (1 or 0), min(), max(), round(), sum(), count(); names as
//                               above, with null as 0, true as 1, has(name) as 1 when it isn't null or empty,
//                               and count(name) the length of a list or a text
//   "id-{{name}}"               mixed with text: always a string
// "forEach": "<selector>" on an op repeats it for every matching layer, with {{each}} bound to that layer;
// "forEach": "{{list}}" for every item. "repeat": n (or "{{param}}") repeats it n times. Both count in {{i}}, from 0.
// "if" and "unless" keep or drop an op by a value: null, "", 0, false and an empty list count as no.
// "let" in a recipe names values worked out from the parameters, in order; a default may be worked out too.
// The op "svg" draws an icon ("svg": markup, a path or a URL) as the live shapes of its "layer".

export type RecipeParam = {
  description: string;
  /**
   * layer: a layer id, read as the layer. artboard: an artboard id, read as its frame (x, y, w, h) and id.
   * font: a font of the document, by any of its names, read as that name and `cap`, its capitals' height as a
   * share of the size; the document's first font when null. numbers and strings: lists.
   */
  type?: "layer" | "artboard" | "number" | "string" | "color" | "boolean" | "json" | "font" | "numbers" | "strings" | "colors";
  /** null makes it optional. May use the parameters before it: "{{= size * 0.2}}". */
  default?: unknown;
  /** Limits for a number, or for each in a list. */
  min?: number;
  max?: number;
  integer?: boolean;
  options?: unknown[];
  /** How many a list may have, or the parameter it needs as many as. */
  minItems?: number;
  maxItems?: number;
  items?: string;
};

export type Recipe = { description: string; params: Record<string, RecipeParam>; let?: Record<string, unknown>; ops: Array<Record<string, unknown>> };

export type RecipeFile = { recipes: Record<string, Recipe> };

/** Checks a recipe file's shape, so a broken skill fails its test rather than an agent's call. */
export function parseRecipes(raw: unknown, skill: string): RecipeFile {
  const file = raw as RecipeFile;
  if (!file || typeof file !== "object" || !file.recipes || typeof file.recipes !== "object") throw new Error(`${skill}/recipe.json needs a "recipes" object`);
  for (const [name, recipe] of Object.entries(file.recipes)) {
    if (typeof recipe.description !== "string" || !recipe.params || !Array.isArray(recipe.ops) || !recipe.ops.length) {
      throw new Error(`${skill}/recipe.json: recipe "${name}" needs a description, params and ops`);
    }
  }
  return file;
}

/** A one-line summary of each recipe and its parameters, for skill_read. */
export function describeRecipes(file: RecipeFile): string {
  return Object.entries(file.recipes)
    .map(([name, r]) => {
      const params = Object.entries(r.params).map(([p, d]) => `  - \`${p}\`${d.type || d.options ? ` (${d.options ? d.options.map((o) => JSON.stringify(o)).join(" or ") : d.type})` : ""}${d.default === null ? ", optional" : d.default === undefined || isWorkedOut(d.default) ? "" : `, default ${JSON.stringify(d.default)}`}: ${d.description}`);
      return `- **${name}**: ${r.description}\n${params.join("\n")}`;
    })
    .join("\n");
}

type Scope = Record<string, unknown>;

const isWorkedOut = (value: unknown): value is string => typeof value === "string" && value.includes("{{");

/** What a recipe may need from outside the document: its fonts' files, and an icon's markup from a path or URL. */
export type RecipeSources = {
  loader?: AssetLoader;
  svg?: (source: string) => Promise<string>;
  /** Fonts to accept without their files, measured as an ordinary font: a template's own, saved without them. */
  expectedFonts?: string[];
};

/** A recipe's ops for a document, with its fonts measured and its icons turned into shapes. */
export async function buildOps(recipe: Recipe, given: Record<string, unknown>, doc: Doc, sources: RecipeSources = {}): Promise<Op[]> {
  const ops = instantiate(recipe, given, doc, await capHeights(recipe, doc, sources.loader ?? defaultAssetLoader(), sources.expectedFonts)) as Array<Record<string, unknown>>;
  return (await Promise.all(
    ops.map(async (op) => {
      if (op.op !== "svg") return op;
      const { svg, layer, color, strokeWidth, ...place } = op as { svg: string; layer: { id: string; name?: string; frame: Record<string, number> } & Record<string, unknown>; color?: string; strokeWidth?: number };
      const { id, name, frame, ...more } = layer;
      if (typeof svg !== "string" || !svg.trim()) throw new Error(`Icon "${id}" needs an SVG: its markup, a path or a URL`);
      const markup = /^\s*</.test(svg) ? svg : await (sources.svg ?? (() => Promise.reject(new Error("This recipe's icons have to be SVG markup here"))))(svg);
      const shapes = await svgShapes(markup, { id, ...(name ? { name } : {}), frame: frame as never, ...(color ? { color } : {}), ...(strokeWidth ? { strokeWidth } : {}) });
      return { ...place, op: "insert", layer: { ...shapes.layer, ...more } };
    }),
  )) as unknown as Op[];
}

/** A font's capital height by any of its names, or undefined when the document doesn't have it. */
type CapHeights = (name: string) => number | undefined;

async function capHeights(recipe: Recipe, doc: Doc, loader: AssetLoader, expected: string[] = []): Promise<CapHeights> {
  if (!Object.values(recipe.params).some((p) => p.type === "font")) return () => undefined;
  const { fonts } = await loadFonts(doc, loader);
  const caps = new Map<string, number>();
  for (const font of fonts) caps.set(font.id, await capHeight(font.bytes));
  return (name) => caps.get(fontFor(fonts, name)?.font.id ?? "") ?? (expected.includes(name) ? 0.7 : undefined);
}

/** Fills in a recipe for a document: parameters checked and resolved, placeholders replaced, forEach expanded. */
export function instantiate(recipe: Recipe, given: Record<string, unknown>, doc: Doc, capOf: CapHeights = () => undefined): Op[] {
  const scope: Scope = {};
  for (const name of Object.keys(given)) if (!(name in recipe.params)) throw new Error(`Unknown recipe parameter "${name}". Parameters: ${Object.keys(recipe.params).join(", ")}`);
  for (const [name, param] of Object.entries(recipe.params)) {
    const value = given[name] ?? (isWorkedOut(param.default) ? fill(param.default, scope) : param.default);
    if (value === undefined) throw new Error(`Recipe parameter "${name}" is required: ${param.description}`);
    scope[name] = resolveParam(name, param, value, doc, capOf);
    if (param.items) checkLength(name, param.items, scope);
  }
  for (const [name, value] of Object.entries(recipe.let ?? {})) scope[name] = fill(value, scope);
  const ops: Op[] = [];
  for (const template of recipe.ops) {
    const { forEach, repeat, if: when, unless, ...op } = template as { forEach?: string; repeat?: number | string; if?: unknown; unless?: unknown } & Record<string, unknown>;
    const add = (more: Scope) => {
      const inside = { ...scope, ...more };
      if (when !== undefined && !isSet(fill(when, inside))) return;
      if (unless !== undefined && isSet(fill(unless, inside))) return;
      ops.push(fill(op, inside) as Op);
    };
    if (repeat !== undefined) {
      const n = Number(fill(repeat, scope));
      if (!Number.isInteger(n) || n < 0 || n > 200) throw new Error(`Recipe "repeat" must be a whole number from 0 to 200, not ${String(n)}`);
      for (let i = 0; i < n; i++) add({ i });
    } else if (forEach) {
      const over = fill(forEach, scope);
      const items = Array.isArray(over) ? over : over === null ? [] : select(doc, over as string).map((m) => m.layer).filter((l): l is Layer => !!l);
      items.forEach((each: unknown, i) => add({ each, i }));
    } else add({});
  }
  return ops;
}

const isSet = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : Boolean(value));

function checkLength(name: string, other: string, scope: Scope): void {
  if (!(other in scope)) throw new Error(`Recipe parameter "${name}": there's no parameter "${other}" before it`);
  const [own, wanted] = [scope[name], scope[other]];
  if (Array.isArray(own) && Array.isArray(wanted) && own.length !== wanted.length) throw new Error(`Recipe parameter "${name}" needs one for each of "${other}": ${wanted.length}, not ${own.length}`);
}

function resolveParam(name: string, param: RecipeParam, value: unknown, doc: Doc, capOf: CapHeights): unknown {
  const wrong = (should: string) => new Error(`Recipe parameter "${name}" should be ${should}, not ${JSON.stringify(value)}`);
  if (param.type === "font") return resolveFont(name, value, doc, capOf);
  if (value === null) return null;
  if (param.options && !param.options.includes(value)) throw wrong(param.options.map((o) => JSON.stringify(o)).join(" or "));
  switch (param.type) {
    case "layer": {
      const layer = findLayer(doc, String(value));
      if (!layer) throw new Error(`Recipe parameter "${name}": no layer "${String(value)}"`);
      return layer;
    }
    case "artboard": {
      const artboard = doc.artboards.find((a) => a.id === value);
      if (!artboard) throw new Error(`Recipe parameter "${name}": no artboard "${String(value)}". Artboards: ${doc.artboards.map((a) => a.id).join(", ")}`);
      return { id: artboard.id, x: 0, y: 0, w: artboard.frame.w, h: artboard.frame.h, frame: { x: 0, y: 0, w: artboard.frame.w, h: artboard.frame.h } };
    }
    case "number": {
      const { min = -Infinity, max = Infinity } = param;
      if (typeof value !== "number" || !Number.isFinite(value)) throw wrong("a number");
      if (value < min || value > max) throw wrong(min === -Infinity ? `at most ${max}` : max === Infinity ? `at least ${min}` : `${min} to ${max}`);
      if (param.integer && !Number.isInteger(value)) throw wrong("a whole number");
      return value;
    }
    case "color":
      if (typeof value !== "string" || !/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) throw wrong("a colour like #RRGGBB");
      return value;
    case "boolean":
      if (typeof value !== "boolean") throw wrong("true or false");
      return value;
    case "string":
      if (typeof value !== "string") throw wrong("text");
      return value;
    case "numbers":
    case "strings":
    case "colors": {
      const { minItems = 0, maxItems = 200, min, max, integer } = param;
      if (!Array.isArray(value)) throw wrong(`a list of ${param.type}`);
      if (value.length < minItems || value.length > maxItems) throw new Error(`Recipe parameter "${name}" needs ${minItems === maxItems ? minItems : `${minItems} to ${maxItems}`} items, not ${value.length}`);
      const type = ({ numbers: "number", strings: "string", colors: "color" } as const)[param.type];
      return value.map((item, i) => resolveParam(`${name}[${i}]`, { description: "", type, min, max, integer }, item, doc, capOf));
    }
    default:
      return value;
  }
}

function resolveFont(name: string, value: unknown, doc: Doc, capOf: CapHeights): { id: string; cap: number } {
  const id = value ?? Object.values(doc.assets).find((a) => a.kind === "font")?.family;
  if (typeof id !== "string") throw new Error(`Recipe parameter "${name}" needs a font, and the document has none yet. Find one with font_list and add it with asset_import`);
  const cap = capOf(id);
  if (cap === undefined) throw new Error(`Recipe parameter "${name}": the font "${id}" isn't in the document. Find it with font_list and add it with asset_import`);
  return { id, cap };
}

function findLayer(doc: Doc, id: string): Layer | undefined {
  const walk = (layers: Layer[]): Layer | undefined => {
    for (const l of layers) {
      if (l.id === id) return l;
      if (l.type === "group") {
        const found = walk(l.children);
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const a of doc.artboards) {
    const found = walk(a.layers);
    if (found) return found;
  }
  return undefined;
}

const WHOLE = /^\{\{\s*(=?)\s*([^}]+?)\s*\}\}$/;
const PART = /\{\{\s*(=?)\s*([^}]+?)\s*\}\}/g;

function fill(value: unknown, scope: Scope): unknown {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value);
    if (whole) return whole[1] ? evaluate(whole[2]!, scope) : lookup(whole[2]!, scope);
    return value.replace(PART, (_, isExpr: string, body: string) => {
      const v = isExpr ? evaluate(body, scope) : lookup(body, scope);
      return typeof v === "object" ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, scope));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, scope)]));
  return value;
}

/** A path into the scope: fields by name, list items by number. A layer, artboard or font on its own stands for its id. */
function lookup(path: string, scope: Scope): unknown {
  if (path.includes("|")) return path.split("|").map((p) => lookup(p.trim(), scope)).find((v) => v !== null) ?? null;
  const [head, ...rest] = path.match(/[A-Za-z_][\w-]*|\d+/g) ?? [];
  if (head === undefined || !(head in scope)) throw new Error(`Recipe uses "{{${path}}}" but has no parameter "${head}"`);
  const inBrackets = [...path.matchAll(/\[\s*(\w+)\s*\]/g)].map((m) => m[1]!);
  let v: unknown = scope[head];
  for (const key of rest) {
    if (v === null) return null; // a list or layer that was left out
    if (Array.isArray(v)) {
      const at = inBrackets.includes(key) && key in scope ? Number(scope[key]) : Number(key);
      if (!Number.isInteger(at) || at < 0 || at >= v.length) throw new Error(`Recipe placeholder "{{${path}}}": "${head}" has ${v.length} items, so there's no number ${at + 1}`);
      v = v[at];
      continue;
    }
    if (typeof v !== "object" || !(key in (v as object))) throw new Error(`Recipe placeholder "{{${path}}}": no "${key}"`);
    v = (v as Record<string, unknown>)[key];
  }
  if (!rest.length && v && typeof v === "object" && "id" in v && !Array.isArray(v)) return (v as { id: unknown }).id;
  return v;
}

/** Arithmetic for "{{= …}}": numbers, names, + - * / and parentheses, min, max, round, abs, sum, count. No other code runs. */
function evaluate(source: string, scope: Scope): number {
  const tokens = source.match(/\d+(?:\.\d+)?|[A-Za-z_][\w.]*(?:\[\w+\][\w.]*)*|[<>]=?|[-+*/(),]/g) ?? [];
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const fns: Record<string, (...a: number[]) => number> = { min: Math.min, max: Math.max, round: Math.round, abs: Math.abs, floor: Math.floor, ceil: Math.ceil, sum: (...a) => a.reduce((x, y) => x + y, 0) };
  /** A function's argument: a number, or all of a list. */
  const argument = (): number[] => {
    const name = peek();
    const list = name !== undefined && /^[A-Za-z_]/.test(name) && !(name in fns) && (tokens[i + 1] === "," || tokens[i + 1] === ")") ? lookup(name, scope) : undefined;
    if (!Array.isArray(list)) return [sum()];
    next();
    return [...(list as number[])];
  };
  const primary = (): number => {
    const t = next();
    if (t === undefined) throw new Error(`Recipe expression "${source}" ends too early`);
    if (t === "(") {
      const v = compare();
      if (next() !== ")") throw new Error(`Recipe expression "${source}": missing )`);
      return v;
    }
    if (t === "-") return -primary();
    if (/^\d/.test(t)) return Number(t);
    if (t in fns && peek() === "(") {
      next();
      const args = argument();
      while (peek() === ",") {
        next();
        args.push(...argument());
      }
      if (next() !== ")") throw new Error(`Recipe expression "${source}": missing )`);
      return fns[t]!(...args);
    }
    if ((t === "has" || t === "count") && peek() === "(") {
      const [, name, close] = [next(), next(), next()];
      if (name === undefined || close !== ")") throw new Error(`Recipe expression "${source}": ${t}() takes one name`);
      const value = lookup(name, scope);
      return t === "has" ? (isSet(value) ? 1 : 0) : Array.isArray(value) || typeof value === "string" ? value.length : 0;
    }
    const found = lookup(t, scope);
    const v = found === null ? 0 : typeof found === "boolean" ? Number(found) : found;
    if (typeof v !== "number") throw new Error(`Recipe expression "${source}": "${t}" isn't a number`);
    return v;
  };
  const product = (): number => {
    let v = primary();
    while (peek() === "*" || peek() === "/") v = next() === "*" ? v * primary() : v / primary();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (peek() === "+" || peek() === "-") v = next() === "+" ? v + product() : v - product();
    return v;
  };
  /** 1 or 0, to switch a length or an op on. */
  const compare = (): number => {
    const a = sum();
    if (!/^[<>]/.test(peek() ?? "")) return a;
    const [op, b] = [next()!, sum()];
    return Number(op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b);
  };
  const result = compare();
  if (i < tokens.length) throw new Error(`Recipe expression "${source}": unexpected "${tokens[i]}"`);
  return Math.round(result * 1000) / 1000;
}
