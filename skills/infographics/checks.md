# Checks

- **The words match.** Run `copy_check` with the approved copy: every number and label is there, and nothing else is.
- **The number matches the shape.** Read the group's name in `canvas_outline`: `Ring 67%` next to the text `67%`. A chart whose text was edited afterwards still shows the old value, so apply the recipe again.
- **True to scale.** In `bars`, the frames' heights divide like the values. Two bar charts that are compared have the same `max`.
- **Nothing overflows.** `canvas_inspect` with `preflight: true` gives no errors or warnings for the chart's texts. If a label runs past its box, raise `labelLines`.
- **Nothing collides.** Render the chart at 100%: the dashed line doesn't run through a number inside a bar, the number in a ring clears the band, and labels don't touch their neighbours.
- **It reads small.** Render the card about 200 px wide. The number still reads, and the filled part stands out from the track.
- **Still live.** The outline shows shapes and texts in the chart, no images. After `canvas_export` to PSD, no warning names a chart layer.
