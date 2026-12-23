import type { Doc } from "@gesso/core";
import type { AssetLoader } from "@gesso/render";
import { checkPsd, writePsd, type HealthReport, type PsdResult } from "@gesso/psd";

/** What the health check found, for an export's result and manifest. */
export type PsdHealth = Pick<HealthReport, "passed"> & { notes?: string[] };

/** Writes a document as a PSD and checks it before anyone gets it; throws, saying what's wrong and what to do, when it fails. */
export async function healthyPsd(doc: Doc, loader: AssetLoader): Promise<PsdResult & { health: PsdHealth }> {
  const result = await writePsd(doc, { loader });
  const { flats, known } = result;
  const { ok, problems, passed, notes } = await checkPsd(result.bytes, { loader, original: { doc, flats, known } });
  if (!ok) throw new Error(refusal(problems));
  return { ...result, health: { passed, ...(notes.length ? { notes } : {}) } };
}

function refusal(problems: string[]): string {
  const looks = problems.some((p) => p.includes("looks different"));
  const next = looks
    ? "Next: canvas_render that area to see which layer it is, merge that layer into pixels with canvas_stamp (merge: true), then export again."
    : "Next: this is a fault in Gesso rather than in the design. Export as png or pdf for now, and report it at https://github.com/bolenX/gesso/issues with the lines above.";
  return `The PSD failed its health check, so it wasn't written:\n- ${problems.join("\n- ")}\n${next}`;
}
