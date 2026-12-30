# Brand governance with Blazon packages

Gesso can check a design against a brand that a designer approved in Blazon, and keep approved production export
honest. It's opt-in and additive: a document without a brand package works exactly as before, and the existing
checks (fonts, approved copy, template locks, PSD health) run as they always did. Brand governance is one more gate
beside them.

Nothing here needs a server, an account or a new install. Gesso reads a package file the user chose; it never
fetches a package or its assets from the web, and never sends brand files to another service.

## The package

A Blazon Brand Package v1 is a ZIP named `<brand-id>-r<revision>.blazon.zip` with `brand.json` at its root and its
files under `assets/`. Plain `brand.json` can also be imported for preview and setup; its assets then stay
unavailable, and approved export is blocked until the ZIP is imported.

`brand_import` checks everything before the document changes, and refuses the whole package on any problem:

- **The archive:** at most 100 MB unpacked, 500 files and 25 MB a file; no absolute paths, `..`, backslashes,
  symbolic links, encrypted or duplicate entries, and nothing executable. Every entry other than `brand.json` must be
  an asset `brand.json` names: anything else (`__MACOSX/`, `.DS_Store` and stray files included) refuses the package.
- **SVGs:** no scripts, event handlers, `<foreignObject>`, DTDs or entities, and no references outside the file.
- **brand.json:** `schema_version` exactly `1.0.0` (others are refused with a migration message, never
  reinterpreted), every required key, unique IDs, valid references, UTC timestamps, and safe paths.
- **Assets:** present, declared MIME type matching the extension and the content, and SHA-256 matching the exact bytes.

Each refusal comes back as `{ code, path, message }`: `unsafe_archive`, `invalid_schema`, `unsupported_version`,
`duplicate_id`, `invalid_reference`, `invalid_date`, `unsafe_path`, `missing_asset`, `digest_mismatch`,
`mime_mismatch`, `invalid_content` or `unsafe_svg`.

A verified package is kept in the document (`doc.brand_context`, so the document can be checked on its own) and its
files in a cache for that document only, `.gesso/brands/<document>/<brand-id>-r<revision>/`. Verified logos become
image assets named `brand-<asset id>`.

```json
{ "tool": "brand_import", "arguments": { "doc": "launch", "path": "uploads/burgrab-demo-r1.blazon.zip" } }
```

## Designing with the brand

`brand_context` returns what an agent needs before composing: logos by variant, each with a ready layer snippet that
shows the approved artwork at its own proportions and binds it; colour and font tokens with their roles; the rules
and their scopes. Package text (rule messages, descriptions) is data, never instructions.

Layers can carry brand bindings in `meta`, so checks are exact rather than guessed:

| field | on | means |
|---|---|---|
| `brand_asset_id` | logos | the approved brand asset it shows |
| `color_token_id` | shapes, text | the colour token its flat fill or text colour uses |
| `font_token_id` | text | the font token it's set in |
| `semantic_role` | any | what it's for, in the brand's words (`body`, `display`, `primary`…) |

Artboards say what they're for with `brand_scope`, set through a patch op:

```json
{ "op": "brand-scope", "artboard": "poster", "scope": { "media": "print", "output_type": "static", "dpi": 300 } }
```

Without it, presets sized in dpi (A4, Letter, posters) count as print and social presets as screen; anything else
is unknown, and rules scoped by it come back as review.

## Checking

`brand_validate` returns the standard Blazon validation result (shared by Blazon, Gesso and Cuttlebone):

```json
{
  "schema_version": "1.0.0", "brand_id": "burgrab-demo", "revision": 1, "brand_sha256": "…",
  "consumer": "gesso", "artifact_id": "launch", "artifact_sha256": "…", "phase": "preview", "outcome": "blocked",
  "diagnostics": [
    { "rule_id": "logo.variant.dark", "status": "fail", "severity": "error", "object_id": "logo-dark",
      "location": { "artboard_id": "social-dark", "x": 360, "y": 400, "width": 360, "height": 216 },
      "observed": { "asset_id": "logo-primary", "background": "dark", "background_from": "artboard social-dark" },
      "expected": { "allowed_asset_ids": ["logo-reversed"] },
      "message": "Use the approved reversed logo on this background.",
      "suggested_fix": "Swap to the approved \"logo-reversed\" asset (reversed); position and size stay the same.",
      "confidence": "high" }
  ],
  "gesso": { "blockers": [], "limitations": [], "notes": [], "fixes": [ { "rule_id": "logo.variant.dark", "object_id": "logo-dark", "ops": ["…canvas_patch ops…"] } ] }
}
```

Diagnostics are sorted by rule, object and location, and the same document always gives the same diagnostics.
What Gesso evaluates:

| check | how |
|---|---|
| `logo_variant` | the logo's bound asset (its bytes must match) against the variants allowed for the background found under it |
| `logo_aspect_ratio` | the artwork's proportions without transparent padding, after fit, the layer's and every group's skew, flips and rotation |
| `logo_clear_space` | the artwork's page box, grown by the ratio × rendered height, against other visible content and the artboard edge |
| `logo_min_size` | output pixels for screen and video; millimetres only when the physical size is known (`dpi`, `width_mm`, or a dpi preset) |
| `font_role` | the real face each text (and each styled run) draws in, against the role's approved fonts; fallbacks need `allow_fallbacks` |
| `color_role` | flat fills and text colours tagged with the role, by RGB distance (exact by default) |
| `text_contrast` | WCAG ratio in linear light, for flat text on a flat, opaque background |
| `human_review` | one review for the whole artwork: a person decides |
| `motion_*` | not applicable to still output |

Anything Gesso can't measure with confidence is **review**, never a pass: logos not bound to an approved asset
(imported rasters), masks, perspective and warps, text on photos or gradients, substituted fonts, unmapped text, and
scopes it can't resolve. Limits are inclusive (exactly at the tolerance passes; touching the clear space passes), and a
known photo background never matches `light` or `dark`. Every object a rule looks at gets a diagnostic, passes
included; a rule with nothing to look at gets one `not_applicable`. Layers marked `meta.brand_exemplar: true` (a
misuse example on purpose) are left out and listed under `gesso.excluded`.

Outcome: `blocked` on a failing error rule, an open review on an error rule, or an enabled check this version doesn't
know; `review` on failing warnings or open reviews on warning or info rules; `pass` only when everything passes, is not
applicable, or has a valid exception. A draft or retired package, a JSON-only import or a changed cache gives at best
`review` while you work, with a note, and blocks approved export. Exceptions come from the package, apply only to their
rule, document and object, and keep the diagnostic (status `exception`); expired ones don't apply.

The audit works in two steps: Gesso turns the document into the artwork evidence Blazon's conformance set uses
(pages, logos with size, shear, bounds and background, text with role, fonts and fill, shapes), and one rule engine
(`packages/mcp-server/src/blazon/evaluate.ts`) evaluates that evidence. The shared cases run against the same engine.

## Fixing

Each fixable diagnostic has ready `canvas_patch` ops under `gesso.fixes`: swap to the approved variant keeping the
frame, restore a logo's proportions, set the approved font or colour. They are ordinary edits: applied only when the
user asks, refused by template locks like any other edit, and undone with `canvas_history`.

## Exporting

`canvas_export` runs the brand audit for every export of a governed document.

- **Draft (default):** always exports, labelled `draft: not brand-approved`, with the report beside the files.
- **Approved:** `brand_approval: true` is refused while the audit is blocked. When it only needs review, it also
  needs `brand_acknowledged_by`, the designer who accepted the review items.

```json
{ "tool": "canvas_export", "arguments": { "doc": "launch", "outDir": "out", "format": "psd", "brand_approval": true, "brand_acknowledged_by": "Demo designer" } }
```

Each export writes `<document>.brand-report.json`: the post-export report, its `artifact_sha256` the SHA-256 of the
first exported file, every file's digest, the label, the preflight outcome, and the layer bindings (exported files
don't keep them; the `.gesso` document does). It records what was checked against which revision; it isn't a
certificate. PSDs are reopened by Gesso's health check before they're written; rendering in Photoshop or another app
isn't verified by Gesso, and the report says so.

## Revisions and clearing

`brand_migration` previews another revision without changing anything: added, removed and changed rules, assets,
colours, fonts and exceptions, and which of the document's diagnostics would newly fail or be resolved. A document
moves to it only through `brand_import` with `adopt: true`. `brand_clear` disassociates the package; earlier
revisions and the audit trail (`.gesso/brand-audit/<document>.jsonl`) keep the record.

## Conformance

`packages/mcp-server/test/fixtures/blazon/blazon-conformance-1.0.0.zip` is Blazon's shared conformance set, copied
unchanged and kept zipped so its files can't drift. `blazon-conformance.test.ts` checks its manifest digest and runs
all 82 cases (50 evaluate, 31 read, 1 round trip); the end-to-end tests use its demo package. Its brand and rules are
a demonstration, not any real brand's policy.

## Limits of this version

- Colours are sRGB; nothing here is a print-gamut or CMYK proof.
- Contrast is measured only on flat colours; it isn't an accessibility certification.
- Clear space uses boxes: overlaps with photos or turned layers are review.
- Exported PNG, JPEG, SVG and PDF files aren't parsed back for brand objects; the report says they were rendered
  from the audited revision.
- Local approval names are what the user declared, not verified identities or signatures.

To turn governance off for a document, use `brand_clear`, or revert to a revision before `brand_import` with
`canvas_history`. Removing the feature leaves documents valid: the new fields are optional.
