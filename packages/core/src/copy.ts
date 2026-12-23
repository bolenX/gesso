import type { Artboard, Doc, Layer, TextLayer } from "./schema.js";

// Compares the copy someone approved with the text a document really shows, card by card. Line breaks and
// All Caps styling don't matter; words, numbers and punctuation do. A piece of copy may be split over several
// layers (a number and its unit), and a layer may hold several pieces (paragraphs).

/** The approved text of each card: by artboard id, name or template card, or a list in artboard order. A card's copy is one text or a list. */
export type ApprovedCopy = Record<string, string | string[]> | Array<string | string[]>;

/** A difference that's agreed on: the card may show `shown` where the copy says `approved`. An empty `approved` allows text that isn't in the copy. */
export type CopyException = { name: string; approved: string; shown: string; card?: string };

export type CopyOptions = {
  exceptions?: CopyException[];
  /** Layers that can't be seen for a reason the document alone doesn't tell, by artboard and layer id. */
  unseen?: Record<string, Record<string, string>>;
};

export type CopyChange = {
  layers: string[];
  approved: string;
  shown: string;
  /** The words that differ; an empty side means words left out or put in. */
  differences: Array<{ approved: string; shown: string }>;
  hint?: string;
};

export type CardCopy = {
  card: string;
  name?: string;
  ok: boolean;
  /** Approved text that isn't anywhere on the card. */
  missing: string[];
  /** Text on the card that isn't in the copy. */
  added: Array<{ layer: string; text: string }>;
  changed: CopyChange[];
  /** Text that's in the file and can't be seen. It fails the card when it's approved text. */
  hidden: Array<{ layer: string; text: string; why: string; approved: boolean }>;
  /** The exceptions this card needed. */
  exceptions?: string[];
};

export type CopyReport = { ok: boolean; cards: CardCopy[]; withoutCopy?: string[]; unusedExceptions?: string[] };

/** Text with its line breaks and spaces evened out; `caps` marks the letters drawn as capitals by styling. */
type Plain = { text: string; caps: boolean[] };
type Shown = Plain & { layer: string; hidden?: string };

export function checkCopy(doc: Doc, copy: ApprovedCopy, options: CopyOptions = {}): CopyReport {
  const approved = byArtboard(doc, copy);
  const exceptions = (options.exceptions ?? []).map((e) => ({ ...e, card: e.card === undefined ? undefined : artboardFor(doc, e.card).id }));
  const used = new Set<string>();
  const cards = doc.artboards.flatMap((artboard): CardCopy[] => {
    const pieces = approved.get(artboard.id);
    if (!pieces) return [];
    const own = exceptions.filter((e) => e.card === undefined || e.card === artboard.id);
    const card = checkCard(artboard, pieces, shownText(doc, artboard, options.unseen?.[artboard.id] ?? {}), own);
    for (const name of card.exceptions ?? []) used.add(name);
    return [card];
  });
  const withoutCopy = doc.artboards.filter((a) => !approved.has(a.id)).map((a) => a.id);
  const unused = exceptions.filter((e) => !used.has(e.name)).map((e) => e.name);
  return {
    ok: !withoutCopy.length && cards.every((c) => c.ok),
    cards,
    ...(withoutCopy.length ? { withoutCopy } : {}),
    ...(unused.length ? { unusedExceptions: unused } : {}),
  };
}

function artboardFor(doc: Doc, key: string): Artboard {
  const by = (pick: (a: Artboard) => string | undefined) => {
    const found = doc.artboards.filter((a) => pick(a) === key);
    if (found.length > 1) throw new Error(`"${key}" names ${found.length} artboards; use their ids: ${found.map((a) => a.id).join(", ")}`);
    return found[0];
  };
  const artboard = by((a) => a.id) ?? by((a) => a.name) ?? by((a) => a.card);
  if (!artboard) throw new Error(`There's no card "${key}" in "${doc.id}". Its artboards are ${doc.artboards.map((a) => (a.name && a.name !== a.id ? `${a.id} (${a.name})` : a.id)).join(", ")}`);
  return artboard;
}

function byArtboard(doc: Doc, copy: ApprovedCopy): Map<string, Plain[]> {
  const list = (value: string | string[]) => (Array.isArray(value) ? value : [value]).map((t) => plain([{ text: t, caps: false }])).filter((p) => p.text);
  if (Array.isArray(copy)) {
    if (copy.length !== doc.artboards.length) throw new Error(`The copy has ${copy.length} card${copy.length === 1 ? "" : "s"}, but "${doc.id}" has ${doc.artboards.length} artboard${doc.artboards.length === 1 ? "" : "s"}. Give one entry per artboard, in order, or name them: { "${doc.artboards[0]?.id}": [...] }`);
    return new Map(doc.artboards.map((a, i) => [a.id, list(copy[i]!)]));
  }
  const out = new Map<string, Plain[]>();
  for (const [key, value] of Object.entries(copy)) {
    const { id } = artboardFor(doc, key);
    if (out.has(id)) throw new Error(`The copy gives the card "${id}" twice`);
    out.set(id, list(value));
  }
  return out;
}

/** Spaces, breaks and characters that take no room, as one space or none. */
function plain(parts: Array<{ text: string; caps: boolean }>): Plain {
  const out: Plain = { text: "", caps: [] };
  let gap = false;
  for (const part of parts) {
    for (const char of part.text.normalize("NFC")) {
      if (/[\u00ad\u200b-\u200d\u2060\ufeff]/.test(char)) continue;
      if (char === "\u0003" || /\s/.test(char)) {
        gap = out.text !== "";
        continue;
      }
      if (gap) add(out, " ", false);
      gap = false;
      add(out, char, part.caps);
    }
  }
  return out;
}

function add(to: Plain, char: string, caps: boolean): void {
  to.text += char;
  for (let i = 0; i < char.length; i++) to.caps.push(caps);
}

const slice = (p: Plain, from: number, to = p.text.length): Plain => ({ text: p.text.slice(from, to), caps: p.caps.slice(from, to) });
const trimmed = (p: Plain): Plain => {
  const start = p.text.length - p.text.trimStart().length;
  return slice(p, start, start + p.text.trim().length);
};

/** Every text on the artboard, in layer order, smart objects included. */
function shownText(doc: Doc, artboard: Artboard, unseen: Record<string, string>): Shown[] {
  const out: Shown[] = [];
  const visit = (layers: Layer[], path: string, above: string | undefined, inside: string[]) => {
    for (const layer of layers) {
      const id = path + layer.id;
      const [own, asParent] = layer.visible === false ? ["it's hidden", "is hidden"] : layer.opacity === 0 ? ["its opacity is 0", "has an opacity of 0"] : [];
      const why = above ?? own ?? unseen[id];
      const below = above ?? (asParent && `its ${layer.type === "group" ? "group" : "smart object"} "${layer.id}" ${asParent}`);
      if (layer.type === "group") visit(layer.children, path, below, inside);
      else if (layer.type === "smart" && doc.symbols?.[layer.symbol] && !inside.includes(layer.symbol)) visit(doc.symbols[layer.symbol]!.layers, `${id}/`, below, [...inside, layer.symbol]);
      else if (layer.type === "text") {
        const text = plain(styled(layer));
        if (text.text) out.push({ ...text, layer: id, ...(why ? { hidden: why } : {}) });
      }
    }
  };
  visit(artboard.layers, "", undefined, []);
  return out;
}

function styled({ content, runs, style }: TextLayer): Array<{ text: string; caps: boolean }> {
  return (runs ?? [{ text: content }]).map((run) => ({ text: run.text, caps: (("caps" in run ? run.caps : undefined) ?? style.caps ?? "none") !== "none" }));
}

function checkCard(artboard: Artboard, pieces: Plain[], texts: Shown[], exceptions: CopyException[]): CardCopy {
  const card: CardCopy = { card: artboard.id, ...(artboard.name && artboard.name !== artboard.id ? { name: artboard.name } : {}), ok: true, missing: [], added: [], changed: [], hidden: [] };
  const used = new Set<string>();
  let wanted = pieces;
  let visible = texts.filter((t) => !t.hidden);
  let hidden = texts.filter((t) => t.hidden);
  const take = <T>(list: T[], indexes: number[]): T[] => list.filter((_, i) => !indexes.includes(i));

  // What's there, whole or in parts: a piece as one or more layers, then a layer as several pieces.
  const settle = () => {
    for (const whole of [true, false]) {
      wanted = wanted.filter((piece) => {
        const found = cover(piece, visible, whole ? 1 : Infinity);
        if (found) visible = take(visible, found);
        return !found;
      });
    }
    visible = visible.filter((text) => {
      const found = cover(text, wanted, Infinity);
      if (found) wanted = take(wanted, found);
      return !found;
    });
  };
  settle();

  // Differences that were agreed on.
  for (const exception of exceptions) {
    const [from, to] = [exception.approved, exception.shown].map((t) => plain([{ text: t, caps: false }])) as [Plain, Plain];
    if (!from.text) {
      const at = visible.findIndex((t) => cover(to, [t], 1));
      if (at < 0) continue;
      visible = take(visible, [at]);
      used.add(exception.name);
      continue;
    }
    wanted = wanted.filter((piece) => {
      const places: number[] = [];
      for (let at = piece.text.indexOf(from.text); at >= 0; at = piece.text.indexOf(from.text, at + 1)) if (atWord(piece.text, at, from.text.length)) places.push(at);
      for (const at of places) {
        const agreed = plain([{ text: piece.text.slice(0, at) + to.text + piece.text.slice(at + from.text.length), caps: false }]);
        const found = agreed.text ? cover(agreed, visible, Infinity) : [];
        if (!found) continue;
        visible = take(visible, found);
        used.add(exception.name);
        return false;
      }
      return true;
    });
    settle();
  }

  // Approved text that's only in hidden layers.
  wanted = wanted.filter((piece) => {
    const found = cover(piece, hidden, Infinity);
    if (!found) return true;
    for (const i of found) card.hidden.push({ layer: hidden[i]!.layer, text: hidden[i]!.text, why: hidden[i]!.hidden!, approved: true });
    hidden = take(hidden, found);
    return false;
  });
  for (const t of hidden) card.hidden.push({ layer: t.layer, text: t.text, why: t.hidden!, approved: false });

  // What's left differs: pair the pieces and layers that are most alike.
  const pair = (atLeast: number) => {
    for (;;) {
      let best: { i: number; j: number; score: number } | undefined;
      wanted.forEach((piece, i) => visible.forEach((text, j) => {
        const score = likeness(piece, text);
        if (score >= atLeast && (!best || score > best.score)) best = { i, j, score };
      }));
      if (!best) return;
      card.changed.push(change(wanted[best.i]!, visible[best.j]!));
      wanted = take(wanted, [best.i]);
      visible = take(visible, [best.j]);
    }
  };
  pair(0.6);
  // Copy given as one long text: take out the layers it does contain, longest first, and look at what's between them.
  for (const text of [...visible].sort((a, b) => b.text.length - a.text.length)) {
    for (const [i, piece] of wanted.entries()) {
      const at = find(piece, text);
      if (at < 0) continue;
      wanted.splice(i, 1, ...[slice(piece, 0, at), slice(piece, at + text.text.length)].map(trimmed).filter((p) => p.text));
      visible = visible.filter((t) => t !== text);
      break;
    }
  }
  pair(0.3);
  if (wanted.length === 1 && visible.length === 1 && /\d/.test(wanted[0]!.text) && /\d/.test(visible[0]!.text)) pair(0);
  card.missing = wanted.map((p) => p.text);
  card.added = visible.map((t) => ({ layer: t.layer, text: t.text }));
  const order = texts.map((t) => t.layer);
  card.changed.sort((a, b) => order.indexOf(a.layers[0]!) - order.indexOf(b.layers[0]!));
  if (used.size) card.exceptions = [...used];
  card.ok = !card.missing.length && !card.added.length && !card.changed.length && !card.hidden.some((h) => h.approved);
  return card;
}

const upper = (char: string) => char.toUpperCase();

/** Whether `part` is in `whole` at `at`. Letters drawn as capitals by styling match either case. */
function matches(whole: Plain, at: number, part: Plain): boolean {
  if (at + part.text.length > whole.text.length) return false;
  for (let i = 0; i < part.text.length; i++) {
    const [a, b] = [whole.text[at + i]!, part.text[i]!];
    if (a !== b && !((whole.caps[at + i] || part.caps[i]) && upper(a) === upper(b))) return false;
  }
  return true;
}

/** Which parts, end to end, make up the whole text; a space between two of them is optional. At most `most` parts. */
function cover(whole: Plain, parts: Plain[], most: number): number[] | undefined {
  let steps = 0;
  const next = (at: number, taken: number[]): number[] | undefined => {
    if (at === whole.text.length) return taken;
    if (taken.length >= most || ++steps > 5000) return undefined;
    for (const [i, part] of parts.entries()) {
      if (taken.includes(i) || !matches(whole, at, part)) continue;
      const end = at + part.text.length;
      const found = next(whole.text[end] === " " ? end + 1 : end, [...taken, i]);
      if (found) return found;
    }
    return undefined;
  };
  return next(0, []);
}

const LETTER = /[\p{L}\p{N}]/u;
/** Whether a stretch of text starts and ends between words. */
const atWord = (text: string, at: number, length: number): boolean => !(LETTER.test(text[at - 1] ?? " ") && LETTER.test(text[at] ?? " ")) && !(LETTER.test(text[at + length - 1] ?? " ") && LETTER.test(text[at + length] ?? " "));

function find(whole: Plain, part: Plain): number {
  for (let at = 0; at + part.text.length <= whole.text.length; at++) if (matches(whole, at, part) && atWord(whole.text, at, part.text.length)) return at;
  return -1;
}

const words = (p: Plain): Plain[] => [...p.text.matchAll(/\S+/g)].map((m) => slice(p, m.index, m.index + m[0].length));
const bare = (p: Plain) => p.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") || p.text;

/** How many words two texts share, 0 to 1, whatever their case and punctuation. */
function likeness(a: Plain, b: Plain): number {
  const [x, y] = [words(a).map(bare), words(b).map(bare)];
  const left = [...y];
  let shared = 0;
  for (const word of x) {
    const at = left.indexOf(word);
    if (at < 0) continue;
    left.splice(at, 1);
    shared++;
  }
  return (2 * shared) / (x.length + y.length);
}

function change(approved: Plain, shown: Shown): CopyChange {
  const [a, b] = [words(approved), words(shown)];
  const same = (i: number, j: number) => a[i]!.text.length === b[j]!.text.length && matches(a[i]!, 0, b[j]!);
  // The longest run of words both share, in order; what's between them differs.
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i]![j] = same(i, j) ? best[i + 1]![j + 1]! + 1 : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
  const differences: CopyChange["differences"] = [];
  let [from, to]: [string[], string[]] = [[], []];
  const flush = () => {
    // The same number of words on both sides: word for word.
    if (from.length === to.length) from.forEach((word, k) => differences.push({ approved: word, shown: to[k]! }));
    else if (from.length || to.length) differences.push({ approved: from.join(" "), shown: to.join(" ") });
    [from, to] = [[], []];
  };
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && same(i, j)) {
      flush();
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && best[i + 1]![j]! >= best[i]![j + 1]!)) from.push(a[i++]!.text);
    else to.push(b[j++]!.text);
  }
  flush();
  const all = (fold: (s: string) => string) => differences.length > 0 && differences.every((d) => fold(d.approved) === fold(d.shown));
  const hint = all((s) => s.toLowerCase())
    ? 'Only the capitals differ. Type the words as approved and set style.caps: "all" to show them in capitals'
    : all((s) => s.replace(/[‘’‚′`]/g, "'").replace(/[“”„″]/g, '"'))
      ? "Only the quote marks differ"
      : undefined;
  return { layers: [shown.layer], approved: approved.text, shown: shown.text, differences, ...(hint ? { hint } : {}) };
}
