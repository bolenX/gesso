---
name: infographics
description: "Infographics: rings, bars, unit grids, dials, icon rows and big numbers as live shapes and live text, true to their numbers, that stay editable in Photoshop."
---

# Infographics

Use this for any figure on a card, slide or poster. Each recipe draws one chart in the frame you give it, as a named group (`Ring 67%`) of live shapes and live text. Never draw a chart as an image.

## Choose the chart

| The figure | Recipe |
|---|---|
| One share of a whole ("67% agree") | `ring`, or `unit-grid` when "of every 100 people" is the point |
| Two shares side by side | `ring-pair` |
| Values to compare | `bars`, with `compare` for an average or a target |
| A score or a count with a part left over (4.6 of 5) | `dials` |
| Two to four ideas, not numbers | `icon-row` |
| One figure that says it all | `big-number` |

One chart per card. If the figure isn't a share of a whole, a ring is wrong however good it looks.

## Workflow

1. **Get the numbers and words from the approved copy.** `number`, `numbers`, `label` and `labels` take text exactly as approved, sign and unit included (`"67%"`). Nothing is added: leave a text out and the chart has none.
2. **Add the font first** with `font_list` and `asset_import`. The recipes measure its capitals to centre the numbers.
3. **Draw it** with `skill_apply`. Give the space it has: `x`, `y`, `w`, `h` in artboard px, words included. The chart is as large as fits.
4. **Match the design.** Pass its colours and fonts (`color`, `trackColor`, `textColor`, `font`, `numberFont`) and its label size (`labelSize`).
5. **Look at it** with `canvas_render`, then go through checks.md.

In a template's chart slot, pass the same thing to `template_use` as `{ "recipe": "ring", "params": { … } }`, without a frame: the slot has one.

```json
{ "skill": "infographics", "recipe": "ring", "params": {
  "artboard": "card-2", "x": 90, "y": 420, "w": 900, "h": 560,
  "percent": 67, "number": "67%", "label": "of people agree",
  "color": "#1F5FBF", "trackColor": "#DDE3EA" } }
```

## Judgement

- **One accent.** Colour the part that matters and keep the rest quiet. In `bars`, pass `colors` with the accent for the one bar the headline is about.
- **Bars start at zero** and always keep their proportions. To compare two bar charts, give both the same `max`.
- **Labels wrap** where the column ends, or where you put a line break. Give `labelLines` the number of lines, so the chart leaves room for them.
- **Ring ends.** Round ends reach exactly from 0 to the percentage, tip to tip. For under 5%, use `roundEnds: false`: two round tips are wider than the slice.
- **Icons** come from one set, with one line weight: pass `strokeWidth` to make them match. Each is an SVG's markup, a file or a URL.
- **Several charts** on an artboard need their own `id`s.

## Change one later

The chart is ordinary layers. To change a number, remove the group and apply the recipe again with the new value; don't stretch a bar or turn an arc by eye. To move or resize the whole chart, set the group's frame `x` and `y`; for another size, apply it again.
