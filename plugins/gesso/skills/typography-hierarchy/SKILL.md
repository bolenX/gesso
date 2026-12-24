---
name: typography-hierarchy
description: "Typography hierarchy: a modular type scale (headline, subhead, body), line lengths, leading and tracking, set as live text layers."
---

# Typography hierarchy

Readers scan before they read. Size, weight and position tell them what matters.

## The scale

Pick a base size (the body) and a ratio, then size each level as base × ratio^n:

| Ratio | Feel | Body → subhead → headline (base 32) |
| --- | --- | --- |
| 1.25 (major third) | calm, editorial | 32 → 40 → 62 |
| 1.333 (perfect fourth) | balanced, default | 32 → 43 → 76 |
| 1.5 (perfect fifth) | bold, posters | 32 → 48 → 108 |
| 1.618 (golden) | dramatic | 32 → 52 → 136 |

The `type-scale` recipe sets all three levels from a base, a ratio and a font, stacked within the margins.

## Rules

- **Base size.** On 1080 px social formats, use at least 32 px for body text, and 28 px for fine print. In print at 300 dpi, body text is 9–11 pt (38–46 px).
- **Weight before size.** A bold subhead at a small size often beats a large regular one. Use two weights at most, three for complex layouts.
- **Leading.** Body text at 1.3–1.5× its size; headlines tighter, at 1.0–1.15×. Gesso's `style.leading` is in px.
- **Tracking.** Headlines slightly negative (−10 to −20 per thousand); all-caps labels positive (+50 to +100).
- **Line length.** Body text at 45–75 characters per line. Narrow the text frame instead of shrinking the type.
- **One alignment.** Left-align by default. Centre only short, symmetrical layouts.
- **Contrast.** Headline against background: the strongest contrast on the page.

## A last word in another font

Make the word its own text layer and place it with `after`, so it stays put when the headline changes:

```json
{ "id": "script-word", "type": "text", "content": "care", "style": { "font": "<script font>", "size": 110 }, "frame": { "x": 0, "y": 0, "w": 400, "h": 140 }, "after": { "layer": "headline", "gap": 22 } }
```

It starts 22 px past the headline's last word, on the same baseline. Keep a script font's tracking at 0, or its letters come apart.

## Details

- **Figures.** Use `"features": { "tnum": true }` for numbers in columns, so digits line up. Put `"frac": true` on a run holding only the fraction.
- **Alternates.** `ss01` to `ss20` switch on a font's stylistic sets. Gesso can't write them into a PSD yet, so the export warns which to turn on in Photoshop.
- **Paragraphs.** Space them with `spaceAfter` (about half the leading) rather than blank lines.
- **Check.** `canvas_inspect` with `preflight: true` finds a word alone on a last line, a word split in two, overflow, and body text (`meta.role: "body"`) that changes size between artboards.
