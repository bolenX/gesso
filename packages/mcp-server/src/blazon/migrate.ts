import type { BrandPackage } from "@gesso/core";
import { stableStringify, type BrandReport, type Diagnostic } from "./audit.js";

// What changes when a document moves to another revision of its brand: rules, assets, colours, fonts and
// exceptions, and how its own diagnostics would change. Read-only: adopting is a separate, explicit import.

type Change<T> = { added: T[]; removed: T[]; changed: Array<{ id: string; from: unknown; to: unknown }> };

function diffById<T extends { id: string }>(from: T[], to: T[], view: (item: T) => unknown = (x) => x): Change<string> {
  const a = new Map(from.map((x) => [x.id, x]));
  const b = new Map(to.map((x) => [x.id, x]));
  const out: Change<string> = { added: [], removed: [], changed: [] };
  for (const id of [...b.keys()].sort()) if (!a.has(id)) out.added.push(id);
  for (const id of [...a.keys()].sort()) {
    if (!b.has(id)) out.removed.push(id);
    else if (stableStringify(view(a.get(id)!)) !== stableStringify(view(b.get(id)!))) out.changed.push({ id, from: view(a.get(id)!), to: view(b.get(id)!) });
  }
  return out;
}

const key = (d: Diagnostic) => `${d.rule_id}|${d.object_id ?? ""}|${d.location?.artboard_id ?? ""}`;

export function brandMigration(current: BrandPackage, next: BrandPackage, before: BrandReport, after: BrandReport) {
  const was = new Map(before.diagnostics.map((d) => [key(d), d]));
  const now = new Map(after.diagnostics.map((d) => [key(d), d]));
  const bad = (d: Diagnostic | undefined) => d?.status === "fail" || d?.status === "review";
  const newly = after.diagnostics.filter((d) => bad(d) && !bad(was.get(key(d)))).map((d) => ({ rule_id: d.rule_id, object_id: d.object_id, artboard: d.location?.artboard_id, status: d.status, severity: d.severity, was: was.get(key(d))?.status ?? "absent" }));
  const resolved = before.diagnostics.filter((d) => bad(d) && !bad(now.get(key(d)))).map((d) => ({ rule_id: d.rule_id, object_id: d.object_id, artboard: d.location?.artboard_id, was: d.status, now: now.get(key(d))?.status ?? "absent" }));
  return {
    from: { brand_id: current.brand_id, revision: current.revision, status: current.status },
    to: { brand_id: next.brand_id, revision: next.revision, status: next.status },
    same_brand: current.brand_id === next.brand_id,
    direction: next.revision > current.revision ? "upgrade" : next.revision < current.revision ? "downgrade" : "same revision",
    rules: diffById(current.rules, next.rules),
    assets: diffById(current.assets, next.assets, (a) => ({ sha256: a.sha256, variant: a.variant, aspect_ratio: a.aspect_ratio, kind: a.kind })),
    colors: diffById(current.colors, next.colors),
    fonts: diffById(current.fonts, next.fonts),
    exceptions: diffById(current.exceptions, next.exceptions),
    outcome: { before: before.outcome, after: after.outcome },
    diagnostics: { newly_failing_or_review: newly, resolved },
  };
}
