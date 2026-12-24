# Skills

A skill is not a macro. Each one pairs craft judgement with recipes and a visual check loop.

```
skills/<name>/
  SKILL.md       # when to use, workflow, judgement calls, failure modes (front matter: name, description)
  recipe.json    # parameterised patches that skill_apply fills in (optional)
  checks.md      # what to verify before finishing, with canvas_inspect measurements
  examples/      # documents with recipe steps and checks, run by the test suite
```

Gesso serves every skill whose front matter isn't `status: placeholder` in two ways:
- as an MCP prompt, which is a slash command in most agents
- through `skill_read`, which returns SKILL.md, the recipes with their parameters, and checks.md

They also ship in [the Gesso plugin](../plugins/gesso), copied there by `node scripts/sync-plugin.mjs`, and `npx skills add bolenX/gesso` installs them on their own. Either way, they drive Gesso's tools, so the agent needs the Gesso server too ([install.md](../docs/install.md)).

## Recipes

`recipe.json` holds named recipes, each a description, its parameters, and patch ops with placeholders:

```json
{
  "recipes": {
    "vignette": {
      "description": "Darkens the edges to draw the eye in.",
      "params": {
        "artboard": { "type": "artboard", "description": "The artboard" },
        "above": { "type": "layer", "description": "Put it just above this layer" },
        "amount": { "type": "number", "default": 0.5, "description": "Opacity, 0..1" }
      },
      "ops": [{ "op": "insert", "after": "#{{above}}", "layer": { "id": "vignette", "opacity": "{{amount}}", "frame": { "x": 0, "y": 0, "w": "{{artboard.w}}", "h": "{{artboard.h}}" } } }]
    }
  }
}
```

### Placeholders

- **`"{{name}}"`** is a parameter. Alone in a string it keeps its type: a number, a list or an object. A `layer` parameter stands for its id, and `{{name.frame}}` reads the layer's frame. An `artboard` parameter gives its `w` and `h`.
- **`"{{list[i]}}"`** is an item of a list, and **`"{{a | b}}"`** is the first that isn't null.
- **`"{{= expr}}"`** is arithmetic on numbers: `+ - * /`, parentheses, `min`, `max`, `round`, `abs`, `floor`, `ceil` and `sum` (which also take a list), and `<`, `>`, `<=`, `>=`, which give 1 or 0. `has(name)` is 1 when it isn't null or empty, and `count(name)` is the length of a list or a text. There are no angle functions: use the `arc` and `pie` shapes.
- **`"forEach": "<selector>"`** repeats an op for each matching layer, as `{{each}}`; **`"forEach": "{{list}}"`** for each item of a list.
- **`"repeat": n`** repeats an op n times. Both count in `{{i}}`, from 0.
- **`"if"`** and **`"unless"`** keep or leave out an op by a value. Null, empty, 0 and false count as no.

### Parameters

- **`type`** is `layer`, `artboard`, `number`, `string`, `color`, `boolean`, `json`, `numbers`, `strings`, `colors`, or `font`: a font of the document, whose `{{name.cap}}` is the height of its capitals as a share of the size.
- **`default`** makes it optional, `null` included. It can use the parameters before it: `"{{= size * 0.2}}"`.
- **Limits:** `min`, `max` and `integer` for numbers, `options` for a choice, `minItems` and `maxItems` for lists, and `items` for a list that needs as many as another.
- **`let`**, beside `params`, names values worked out from them, in order.

### Icons

The op `{ "op": "svg", "into": "…", "svg": "{{icon}}", "color": "…", "layer": { "id": …, "frame": … } }` draws an SVG (its markup, a path or a URL) as live shapes.

`skill_apply` applies a recipe as one revision.

## Examples

Each recipe needs an example in `examples/`, and a skill ships only when its examples pass (`packages/mcp-server/test/skills.test.ts`).

### The starting document

An example starts from one of:
- `layers`: synthetic photos from `packages/mcp-server/test/fixtures/photos.ts`, stacked bottom to top
- `doc`: an inline document. A font asset with the uri `fixture:sans` is a plain sans of the computer the tests run on

### Steps and checks

**Steps** are recipe calls, or raw `ops`. Steps marked `setup` build the scene and count as part of "before".

**Checks** compare the before and after renders:

| Check | Passes when |
| --- | --- |
| `metric` on a `region` | a measure (`noise`, `luminance.mean`, `color.lab.2`…) is `less`/`more` than a ratio of before, `max`/`min` an absolute value, or within `keep` of before |
| `sample` | the colour difference at a point is within `deltaE` bounds |
| `preflight` | the layout has at most `maxErrors` errors and `maxWarnings` warnings |
| `field` | a layer's field equals a value |
| `count` | a selector matches a number of layers |
