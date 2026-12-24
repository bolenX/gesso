---
name: brand-template
description: "Brand templates: turn a finished PSD into a template once (its fonts, slots, colours and rules), then make every new carousel, card or post from it with new words, photos and charts, and check it before export."
---

# Brand template

The user has a design they like, as a PSD, and wants new ones in the same style. Save it as a template once; after that a new design needs only its content. Do it all with Gesso's tools: don't write a script that edits the PSD.

## Once per design: save the template

1. **Look first.** `template_list`. If the design is there, go to "Each new design".
2. **Open the PSD** with `psd_import`. Read the outline and what couldn't be kept.
3. **Check the fonts** with `font_list` and `names`: every font the import mentions. If one is missing, ask the user for the file and add it before going on, because positions are measured with it.
4. **Get a suggestion.** `template_save` without a profile saves nothing and answers with one: the cards, each card's slots, the fonts by use, the colours and the rules.
5. **Confirm it with the user, once, in plain words.** For example: "I found four cards: a cover, a figure, a chart and an icon card. The headline and source line stay where they are on every card. Is the large number on card 2 something that changes?" Ask about the `guesses` in particular.
6. **Save it.** Call `template_save` again with the confirmed profile.

### What to settle in the profile

- **Slot names** say what goes there: `headline`, `script`, `body`, `number`, `photo`, `chart`, `source`.
- **Locked** slots keep their place in every design. Lock what makes the series look like one: usually the headline, the source line and the logo's neighbours.
- **`after`** is for a last word in another font: it follows the headline's last line, `gap` px on.
- **`keepClear`** on a photo names the text that must stay off its subjects.
- **A chart slot** lists all the layers the chart replaces: icons, dividers and their labels too.
- **Text that never changes** (a handle, a page number) needs no slot. It's kept, and each new design lists it.
- **Rules:** `bodyMax`, `iconLabel` and `artboardGap`, in px.

## Each new design

1. **Get the approved copy and photos.** Don't write or improve the words yourself unless asked.
2. **`template_get`** shows each card's slots and the shape of the content. `preview: true` shows the cards.
3. **Look at each photo** before placing it. Note where the faces and products are.
4. **`template_use`** with the cards in the order you want, any number of times each:

   ```json
   { "template": "carousel-a", "doc": "june-carousel", "cards": [
     { "card": "cover", "slots": {
       "headline": "GOOD FOOD\nMADE WITH", "script": "care",
       "photo": { "source": "uploads/kitchen.jpg", "focus": [0.6, 0.4], "gradient": true,
                  "subjects": [{ "name": "face", "x": 0.55, "y": 0.3, "w": 0.12, "h": 0.16 }] } } },
     { "card": "stat", "slots": {
       "headline": "Two in three", "body": null, "source": "Source: 2026 survey",
       "chart": { "recipe": "ring", "params": { "percent": 67, "number": "67%", "label": "cook at home" } } } } ] }
   ```

   - Break headline lines yourself with `\n`, as the template does.
   - `focus` is the point of the photo to keep in view.
   - `gradient` adds a shade under the text. Leave it out when the card already has one.
   - `subjects` are fractions of the photo: 0,0 is its top left.
   - Charts come from the `infographics` skill: read it for their parameters.
5. **Look at every card** with `canvas_render`, next to the template's own card.
6. **Fix** what its layout checks found. Shorten or rebreak words before changing a size. Change single things with `canvas_patch`.
7. **`copy_check`** with the approved copy, card by card.
8. **Export** with `canvas_export`, format `psd`, and the same `copy`. The file is checked before it's delivered.

## When something is refused

- **"…is locked"**: the template keeps that slot in place. Leave its position out. If the user wants it elsewhere in all designs, change the template with `template_save` and `replace: true`; only in this one, set the layer's `meta.slot` to null first.
- **"…is missing fonts"**: ask the user for the file. Don't swap in another font without asking.
- **"runs over the face"**: try another `focus`, then another photo, then fewer words.
- **The copy doesn't match**: fix the design, not the copy. If the user agrees to a difference, pass it as an exception with its reason.
- **The PSD fails its check**: nothing was delivered. The message names the layer; change it and export again.
