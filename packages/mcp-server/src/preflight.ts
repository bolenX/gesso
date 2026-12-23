import { PRESETS, type Doc, type Layer } from "@gesso/core";
import { defaultAssetLoader, resolveFrame, settleDoc, textFit, type AssetLoader, type Box, type TextFit } from "@gesso/render";
import { placeIssues, type Subject } from "./templateChecks.js";

// Preflight: layout problems an agent can't always see in a small preview, found from the document itself.

export type Issue = { layer: string; severity: "error" | "warning" | "info"; issue: string };

/** Roles whose content must stay readable and uncovered: text, logos and calls to action. */
const KEY_ROLES = new Set(["logo", "headline", "body", "cta"]);

const SOCIAL = /instagram|tiktok|facebook|linkedin|x-|youtube|pinterest|og-image|story|reel/;
const PRINT = /^(a3|a4|a5|letter|poster|business-card)/;

/** Smallest readable type for the artboard: 28 px on social sizes, 6 pt at 300 dpi in print, else 2% of the shorter side. */
function minTextSize(preset: string | undefined, shorter: number): number {
  if (preset && SOCIAL.test(preset)) return 28;
  if (preset && PRINT.test(preset)) return 25;
  return Math.max(10, Math.round(shorter * 0.02));
}

/** Subjects (a face, a product) are boxes in artboard px that text should stay clear of. */
export async function preflight(original: Doc, artboardId: string, loader?: AssetLoader, subjects: Subject[] = []): Promise<Issue[]> {
  const options = loader ? { loader } : {};
  const doc = await settleDoc(original, options);
  const artboard = doc.artboards.find((a) => a.id === artboardId)!;
  const { w, h } = artboard.frame;
  const preset = artboard.preset;
  const safe = preset ? PRESETS[preset]?.safe : undefined;
  const minSize = minTextSize(preset, Math.min(w, h));
  const issues: Issue[] = [];
  const add = (layer: Layer, severity: Issue["severity"], issue: string) => issues.push({ layer: layer.id, severity, issue });

  const fits = new Map((await textFit(doc, artboardId, options)).map((f) => [f.layer, f]));
  /** Texts that another layer finishes the last line of. */
  const continued = new Set<string>();
  walk(original.artboards.find((a) => a.id === artboardId)!.layers, (l) => l.after && continued.add(l.after.layer));
  const bodySizes = await bodyText(doc, artboardId, fits, options);

  const visit = (layers: Layer[], parent: Box, hidden: boolean) => {
    for (const layer of layers) {
      const box = resolveFrame(layer.frame, parent);
      const off = hidden || layer.visible === false || layer.opacity === 0;
      if (layer.visible === false && !hidden) add(layer, "info", "hidden");
      else if (layer.opacity === 0 && !hidden) add(layer, "info", "opacity is 0, so it's invisible");
      const key = layer.type === "text" || KEY_ROLES.has(layer.meta?.role ?? "");
      if (!off && key) {
        // A text box may be roomier than its words: only the letters count.
        const box = fits.get(layer.id)?.ink ?? resolveFrame(layer.frame, parent);
        const cut = box.x < -0.5 || box.y < -0.5 || box.x + box.w > w + 0.5 || box.y + box.h > h + 0.5;
        if (cut) add(layer, "error", `extends past the artboard (${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.w)}×${Math.round(box.h)} on ${w}×${h}), so it's cut off`);
        if (safe) {
          const [top, right, bottom, left] = safe;
          const sides = [box.y < top && "top", box.x + box.w > w - right && "right", box.y + box.h > h - bottom && "bottom", box.x < left && "left"].filter(Boolean);
          if (sides.length) add(layer, "warning", `inside the ${preset} safe-zone margin (${sides.join(", ")}): the platform's buttons or captions may cover it. Keep within x ${left}–${w - right}, y ${top}–${h - bottom}`);
        }
      }
      if (!off && layer.type === "text") {
        if (!layer.content.trim()) add(layer, "warning", "text layer is empty");
        const sizes = [layer.style.size, ...(layer.runs ?? []).map((r) => r.size ?? layer.style.size)];
        const smallest = Math.min(...sizes);
        if (smallest < minSize) add(layer, "warning", `type at ${smallest} px is small for this size (at least ${minSize} px reads well)`);
        const fit = fits.get(layer.id);
        for (const { severity, issue } of fit ? lineIssues(fit, continued.has(layer.id)) : []) add(layer, severity, issue);
        const others = isBody(layer) && fit ? [...bodySizes].filter(([size]) => size !== fit.size) : [];
        if (others.length) add(layer, "warning", `body text is ${fit!.size} px here but ${others.map(([size, boards]) => `${size} px on ${boards.map((b) => `"${b}"`).join(", ")}`).join(" and ")}; give it one size on every artboard`);
      }
      if (!off && layer.type === "image") {
        const asset = doc.assets[layer.asset];
        if (asset?.width && asset.height) {
          const [sx, sy] = [box.w / asset.width, box.h / asset.height];
          const fit = layer.fit ?? "cover";
          const scale = fit === "contain" ? Math.min(sx, sy) : fit === "fill" ? Math.max(sx, sy) : Math.max(sx, sy);
          if (scale > 1.25) add(layer, "warning", `image is enlarged ${scale.toFixed(1)}× past its pixels (${asset.width}×${asset.height}), so it will look soft; use a larger source or a gen_prepare upscale job`);
        }
      }
      if (layer.type === "group") visit(layer.children, box, off);
    }
  };
  visit(artboard.layers, { x: 0, y: 0, w, h }, false);
  issues.push(...(await placeIssues(original, artboardId, loader ?? defaultAssetLoader(), subjects)));
  const order = { error: 0, warning: 1, info: 2 };
  return issues.sort((a, b) => order[a.severity] - order[b.severity]);
}

const walk = (layers: Layer[], visit: (layer: Layer) => void) => {
  for (const layer of layers) {
    visit(layer);
    if (layer.type === "group") walk(layer.children, visit);
  }
};

const isBody = (layer: Layer) => layer.type === "text" && layer.visible !== false && layer.meta?.role === "body";

/** The sizes body text is drawn at on the other artboards of this one's size, and which have each. */
async function bodyText(doc: Doc, artboardId: string, fits: Map<string, TextFit>, options: { loader?: AssetLoader }): Promise<Map<number, string[]>> {
  const sizes = new Map<number, string[]>();
  const own = doc.artboards.find((a) => a.id === artboardId)!;
  const bodies = (layers: Layer[]) => {
    const ids = new Set<string>();
    walk(layers, (l) => isBody(l) && ids.add(l.id));
    return ids;
  };
  if (![...bodies(own.layers)].some((id) => fits.has(id))) return sizes;
  for (const board of doc.artboards) {
    if (board === own || board.frame.w !== own.frame.w || board.frame.h !== own.frame.h) continue;
    const ids = bodies(board.layers);
    const drawn = ids.size ? (await textFit(doc, board.id, options)).filter((f) => ids.has(f.layer)) : [];
    for (const size of new Set(drawn.map((f) => f.size))) sizes.set(size, [...(sizes.get(size) ?? []), board.id]);
  }
  return sizes;
}

/** What's wrong with how a text falls into lines. */
function lineIssues({ lines, overflow }: TextFit, continued: boolean): Array<Pick<Issue, "severity" | "issue">> {
  const out: Array<Pick<Issue, "severity" | "issue">> = [];
  if (overflow) out.push({ severity: "warning", issue: `runs ${Math.round(overflow)} px past the bottom of its box; make the box taller, the text smaller, or set box.shrinkToFit` });
  lines.forEach((line, i) => {
    const next = lines[i + 1];
    if (line.splits && next) {
      const word = `${/\S*$/.exec(line.text)![0]}${/^\S*/.exec(next.text)![0]}`;
      out.push({ severity: "warning", issue: `"${word}" is split across lines, because it's wider than the box; widen the box or make the text smaller` });
    }
    // The last line of a paragraph that wrapped, holding one word where the lines above have several.
    const before = lines[i - 1];
    const alone = line.ended && before && !before.ended && !before.splits && /^\S+$/.test(line.text.trim()) && !line.text.includes("\u00a0");
    if (alone && !(continued && !next) && lines.some((l) => /\s/.test(l.text.trim()))) {
      out.push({ severity: "warning", issue: `"${line.text.trim()}" is alone on the last line; change the box's width or the size, or keep it with the word before by putting a no-break space (U+00A0) between them` });
    }
  });
  return out;
}
