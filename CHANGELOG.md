# Changelog

Versions of `gesso-mcp`, the npm package and Claude Desktop extension. Each version's notes become its GitHub release.

## Unreleased

### Brand governance (Blazon packages)

Gesso can now be governed by a Blazon brand package: a portable `<brand-id>-r<revision>.blazon.zip` the user supplies. It is opt-in: documents without a package work exactly as before, and their exports say they're ungoverned. See [docs/brand-governance.md](docs/brand-governance.md).

- **`brand_import`** checks a package completely before the document changes: ZIP limits (100 MB, 500 files, 25 MB a file), no absolute or `..` paths, links, duplicates or executables, SVGs without scripts or outside references, the v1 schema with its IDs, references and dates, and each asset's type and SHA-256. Verified logos become image assets the design can use. Nothing is fetched from the web.
- **`brand_context`** gives the agent the approved logos by variant (with a layer snippet that keeps proportions and binds the logo), colour and font tokens, and the rules with their scopes.
- **Brand bindings on layers:** `meta.brand_asset_id`, `color_token_id`, `font_token_id` and `semantic_role`; artboards take a `brand_scope` (medium, background, output type, dpi or width in mm) through the new `brand-scope` patch op.
- **`brand_validate`** returns the standard Blazon validation result: logo variant per background, logo proportions (group transforms included, transparent padding excluded), clear space, minimum size (print only when the physical size is known), fonts and colours by role, and text contrast. Photos, gradients, masks, warps and unmapped objects are review, never a pass. Each fix comes as `canvas_patch` ops, applied only when the user asks, so template locks and undo work as usual.
- **`canvas_export`** runs the brand audit beside its own checks. `brand_approval: true` is refused while the audit is blocked, or needs review without `brand_acknowledged_by`. Drafts always export, labelled not brand-approved, with `<document>.brand-report.json` bound to the exported bytes by SHA-256.
- **Shared conformance:** Gesso passes all 82 cases of Blazon's conformance set 1.0.0, which is kept in the tests unchanged and still zipped. The audit turns a document into Blazon's artwork evidence and one rule engine evaluates it, so the shared cases test the same code. A package is refused if its ZIP holds anything `brand.json` doesn't name, system files included.
- **`brand_migration`** previews another revision (rule, asset, colour and font changes, and which diagnostics would change); `brand_import` with `adopt: true` adopts it. **`brand_clear`** disassociates a package and keeps the audit trail in `.gesso/brand-audit/`.

## 0.16.0 (2026-12-25)

Agents can now work from a PSD template with Gesso's tools alone: save a design once, then make each new one from its content. Opening a PSD and exporting it again keeps its fonts, its text positions and its overlays, charts are live shapes, and every PSD is checked before it's delivered. 0.14.0 and 0.15.0 never reached npm, so this is also the first npm release with their changes: every filter in Photoshop's Filter menu, Gesso as a plugin, and the film poster skill (see 0.14.0 and 0.15.0 in CHANGELOG.md).

### Templates, charts and checks

- **Templates:** `template_save` turns an open design into a template. It suggests the cards, slots, fonts, colours and rules to confirm with the user, then keeps them with the design's fonts and images in the workspace. `template_use` makes a new document from any of its cards, in any order and number. `template_list` and `template_get` show what there is.
- **Locked slots stay put.** Moving one is refused, with the reason. `capTop` places text by the top of its capitals.
- **Photos in templates** go in as smart objects, clipped to their frame, with a crop focus and an optional live gradient under the text.
- **`infographics` skill:** `ring`, `ring-pair`, `bars`, `unit-grid`, `dials`, `icon-row` and `big-number`, as named groups of live shapes and live text, true to their numbers. They never add words of their own.
- **`brand-template` skill:** the whole round, from the PSD to the checked export.
- **Tested from start to finish:** one test opens a five-card PSD, saves it as a template, makes a new four-card design, checks it and exports it, with Gesso's tools alone.
- **`copy_check`** compares the live text with the approved copy, card by card: missing, added, changed and hidden text. Line breaks and All Caps don't count. `canvas_export` takes `copy` and refuses when it doesn't match.
- **Preflight checks template designs:** locked places within 1 px, sizes against the template's rules, and text over a photo's subjects (`subjects`). It now judges whether text is cut off by its letters, not by the room in its box.
- **Every PSD is checked before it's delivered:** the artboard count, left-over data, embedded files, layer ids and boxes, and that it looks the same when it's opened again. A file that fails isn't written, and the message says what to do. [docs/release-check.md](docs/release-check.md) lists the samples to open in Photoshop by hand.
- **Much smaller PSDs with photos:** a placed photo is embedded as its own file, as Photoshop does, instead of as pixels.
- **Recipes** can take lists, fonts, options and icons, repeat steps and leave steps out. See [skills/README.md](skills/README.md).
- **Fixed: filters and warps on a placed photo** weren't written to the PSD, so they vanished when Photoshop updated the smart object. They're now live smart filters and a live warp, or pixels with a warning when Photoshop has no equal.
- **Fixed: filters on shapes and text,** and the masks of groups and adjustment layers, were lost in a PSD or on opening it.
- **Fixed: a symbol placed only inside another symbol** left an unused file in the PSD.
- **Fixed: text with letter spacing** came back up to a few pixels off when its PSD was opened again.
- **Fixed: phone photos came in sideways.** `asset_import` turns them upright. Photos imported before stay as they are.
- **Fixed: warps bent the edges of a layer** even with an even grid. Designs that use `warp` look slightly different: parts of the layer move by up to about 7% of its size.
- **Fixed: `glass-bend`** slid the background sideways inside the glass. It now only bows it up.

### Typography and shapes

- **New shapes, all live in Photoshop:** rectangles with a radius per corner (`radius: [tl, tr, br, bl]`, up to the whole box), `arc` (part of a ring, or a line with a stroke), `pie`, and `grid` (rows of cells as one shape, drawing `count` of them from cell `from`). Angles are in degrees from the top, clockwise.
- **Dashed and dotted strokes:** `stroke.dash: [on, off]`, kept in the PSD, SVG and PDF, and read from PSDs.
- **`svg_import`** adds an SVG icon or logo as live shapes, recoloured and with a line weight if you like. One colour becomes one shape layer.
- **Place a layer beside text:** `after: { layer, gap }` starts it past the last word of a text, on the same baseline, and it follows when that text changes. Made for headlines whose last word is in a script font.
- **OpenType features** on styles and runs: `kern`, `liga`, `calt`, `ss01` to `ss20`, `lnum`, `tnum` and `frac`, in renders, SVG and PDF. PSDs keep kerning and ligatures; the export names the others, to turn on in Photoshop.
- **Paragraph spacing:** `spaceBefore` and `spaceAfter`, written to PSDs and read from them.
- **`canvas_inspect` with `textFit: true`** measures how text really falls: the box around its letters, each line with its words and baseline, and any overflow.
- **Preflight finds more:** a word alone on the last line, a word split across lines, text past its box, and body text that changes size between artboards.
- **Fixed: combined shapes lost their holes** in SVG, PDF and PSD exports, so a ring made by cutting one ellipse out of another came out solid.
- **Fixed: opening a PSD lost its shapes' holes and dashes.** Parts that subtract, intersect or exclude are now followed.
- **Fixed: adapting a design to another size** left path shapes, combined shapes, curved text and a run's own leading at their old size.

### Hosting your own server

- **Fixed: `deploy/setup-tunnel.sh` stopped on Node 25 and later,** which come without corepack, and left the old server running. It now fetches pnpm itself, and says so plainly when an update stops early.
- **Fixed: `--status` showed private links** from the tunnel's log. They're hidden now.

### Opening and exporting PSDs

- **New fonts work at once.** `font_list` and `psd_import` find a font as soon as it's in the workspace, without a restart.
- **A font can be named any usual way**: the asset's family, the PostScript name, the full name, the family and style, or the family with a weight. Capitals, spaces and hyphens don't matter. The preview, PSD, SVG and PDF all look names up the same way, and a PSD always gets the font's real PostScript name. Before, only the exact asset name worked and anything else was drawn in another font without stopping.
- **No more exports in the wrong font.** `canvas_export` and `canvas_batch` refuse when a font is missing. They name it, the text that uses it, the closest fonts there are and how to add it. `allowMissingFonts: true` exports anyway. `canvas_render` still draws the preview but lists missing fonts first.
- **`font_list` takes `names`**, to check a design's fonts in one call: each is found, with its asset entry, or missing, with the closest matches. A font that's in both the workspace and the system is listed once.
- **Imported text sits where Photoshop puts it.** It used to be 4 to 27 px too low, depending on size and leading. Imported text boxes now set `firstBaseline`, which places the first line as Photoshop does and spaces lines by exactly the leading: `"cap-height"` for files from Photoshop 2027 and other programs, `"ascent"` for files saved by an older Photoshop, which measures the first line a little differently. Documents without that setting look the same as before. Exported PSDs place the text box so Photoshop 2027's lines land on Gesso's.
- **Soft returns** (Shift+Return in Photoshop) break the line. They were drawn as an empty box.
- **Layer effects saved by Photoshop 2027 are read.** It names their blend modes in a new way, and all of a layer's effects were lost without a warning: a recoloured icon came back in its old colour.
- **Point text that's centred or right-aligned is visible.** It was drawn far off the canvas.
- **Text runs can have their own `leading`**, so a large number over a small caption in one text layer survives an import.
- **All Caps and Small Caps are kept** as `caps: "all"` or `"small"` on a style or a run, drawn as capitals and written back to the PSD. `content` keeps the letters as typed.
- **Semi-transparent overlays stay live shapes** in a PSD, with the transparency in the layer's fill opacity. When the fill and stroke have different transparency, they become two shapes in a group. Translucent text gets the same treatment.
- **Gradients can say where they start**: `from: "top"`, `"bottom"`, `"left"` or `"right"` is the side of the first stop. The format guide now also says what `angle` means: 0 is left to right, 90 is bottom to top.
- **Gaps between artboards are white** in a PSD's flattened preview, where some programs showed black.

## 0.15.0 (2026-12-21)

Not published to npm: its changes first shipped in 0.16.0.

0.15.0 adds a film poster skill and makes hosted servers keep room for fonts: exported PSDs are removed after 24 hours, every PSD export says so, and a full workspace now explains itself instead of failing with a bare error.

- **A film poster skill** (`film-poster`): one-sheets, teasers and key art, the way a studio's designers make them. It covers the formats (US one-sheet, A1, UK quad, streaming box art, social), eight poster types and what each genre's colour, title and composition look like, the layout from the names above the title to the billing block, title treatments, and building the key art. It has checks a studio would make: the thumbnail test, reading order, title contrast and skin that survives the grade. Five recipes:
  - `one-sheet`: the type over your key art, in proportion: names, tagline, a bottom scrim, a title that shrinks to fit, the release line and a condensed billing block.
  - `blockbuster-grade`: orange and teal, with teal shadows, warm skin, punch, a vignette and grain.
  - `thriller-grade`: cold and muted, with a blue cast held to the shadows so faces don't go grey.
  - `atmosphere`: fog rising from the bottom and a glow behind the subject.
  - `title-metal`: a polished metal title, with a gradient, a bevel and a shadow sized to the type.
- **Presets** `one-sheet` (2025×3000) and `quad` (3000×2250).
- **Hosted uploads say why they fail:** when a workspace is over its size limit (exports count too), the upload page now explains it instead of showing a bare "error code: 502", because the server answers before closing the connection. Uploads to a workspace that is already full are refused at once.
- **Hosted servers remove exported PSDs after 24 hours**, so they stop filling the space that fonts and images need. The hourly clean-up deletes PSDs older than that from every workspace, including ones in use; uploads and imported assets are never touched. Every PSD export reminds the user: the result card shows "Download your PSD now: it will be removed from this server in 24 hours", with the time, and the agent is told to pass it on. A download link to a removed PSD says what happened instead of a bare 404. Change the hours with `GESSO_PSD_HOURS`, or set it to `0` to keep PSDs.

## 0.14.0 (2026-10-29)

Not published to npm: its changes first shipped in 0.16.0.

0.14.0 completes Photoshop's Filter menu, with 47 new filters (the whole Filter Gallery, Adaptive Wide Angle, Vanishing Point, Flame, Picture Frame, Tree, Relight and Color to Alpha), and makes Gesso a plugin for Claude, ChatGPT and Codex, Copilot and Cursor, listed in the official MCP Registry.

- **Every filter in Photoshop's Filter menu:** 47 new ones, for 121 in all.
  - **The whole Filter Gallery:** the 13 Artistic filters Gesso didn't have (Colored Pencil, Dry Brush, Film Grain, Fresco, Neon Glow, Paint Daubs, Palette Knife, Plastic Wrap, Rough Pastels, Smudge Stick, Sponge, Underpainting, Watercolor), all 8 Brush Strokes, the 13 Sketch filters, which draw in any two colours, and all 6 Texture filters, with canvas, burlap, brick and sandstone surfaces. Each takes Photoshop's parameters, ranges and defaults.
  - **Adaptive Wide Angle:** straightens fisheye photos, eases stretched wide-angle edges, and makes a normal view of a 360° panorama.
  - **Vanishing Point:** clone along a wall or floor in perspective, so patches shrink with distance, and paste or tile an image onto it.
  - **Render › Flame, Picture Frame, Tree and Relight:** fire along a path; framed edges in six styles; oaks, maples, pines, willows and birches grown from a seed; new lights that follow a photo's own shapes or a depth map.
  - **Other › Color to Alpha:** drops white paper (or any colour) out of scans and sketches, keeping ink as ink.
  - Their sizes scale when a design is adapted to other sizes. The filters skill covers them all.

- **The Gesso plugin** (`plugins/gesso`): the hosted server plus the 31 skills and a get-started skill, in each agent's plugin format. Install it in Claude Code (`/plugin marketplace add bolenX/gesso`), claude.ai and Cowork, Codex, the Copilot CLI and Cursor. Nothing to install, since it uses `mcp.gesso.run`.
- **Ready for the directories:** the plugin passes `claude plugin validate`, its OpenAI manifest carries the listing and review test cases, and `node scripts/build-openai-plugin.mjs` builds the ZIP for OpenAI's plugin directory. Submission kits for every directory are in `docs/listing`.
- **The official MCP Registry:** `server.json` lists the npm package and the hosted server as `io.github.bolenX/gesso`, and each release now publishes there, which feeds VS Code, GitHub and other directories.
- **A Gemini CLI extension:** `gemini extensions install https://github.com/bolenX/gesso`.
- **One-click installs** for Cursor and VS Code in the install guide.
- **Skills load in strict YAML parsers:** 17 skill descriptions held an unquoted ": ", which some agents' skill loaders reject, so those skills were skipped. They're quoted now.
- **Every tool states all its hints** (`readOnlyHint`, `destructiveHint`, `openWorldHint`), as OpenAI's review requires, and the result card declares that it loads nothing from the web.

## 0.13.0 (2026-10-28)

0.13.0 gives Gesso its own masking engine for hard cut-outs (hair, fur, glass, smoke), a cutouts skill built from professional Photoshop technique, and fixes for hosted servers found by running every tool through claude.ai.

- **A real masking engine for hair, fur and fine edges.** Select and Mask (`refine`) now solves each edge pixel's opacity from the layer's own pixels with closed-form matting, guided by a local colour estimate, so a rough mask snaps to hair strand by strand. On a synthetic hair test with known answers, a decent rough mask's edge error dropped about fourfold compared with 0.12, and on a busy background it improved too.
  - **`smartRadius`** keeps the full radius only where the edge has fine detail, and a narrow band along clean edges.
  - **Decontaminate Colors** now estimates each edge pixel's own colour (multi-level foreground estimation), so strands keep their colour instead of an average, and the old background's fringe goes.
  - Wide edges are solved at a smaller size and brought back to full detail with a guided filter, so big cut-outs stay quick.
- **Two new keys that make the rough mask for you:**
  - `backdrop`: a subject on a plain studio backdrop, lighting falloff included.
  - `difference`: against a clean plate, the same scene shot without the subject.
  Both export to PSD as layer masks.
- **A cutouts skill** for hair, fur, glass, smoke and studio shots, written from Photoshop masking tutorials, with five recipes:
  - `studio-cutout`: a backdrop key with hair solved and the edge colour cleaned, in one step.
  - `glass`: a glass object rebuilt as a group of Shadows (multiply), Highlights (screen) and Color copies, with a Solid layer for the cap and label, so it's see-through on any background.
  - `glass-bend`: refraction, the background bowed inside the glass.
  - `glass-contact`: a cast shadow and a caustic in the liquid's colour.
  - `light-on-dark`: powder, smoke and sparks cut out by their own brightness.
- **`choke` on any mask:** Minimum (positive px) or Maximum (negative) on the finished mask, round or square, to remove a halo or recover an edge.
- **`fillHoles` on backdrop and clean-plate keys:** see-through pockets inside the subject become solid, so a key on glass gives its silhouette.
- **Saturation masks:** select by how colourful pixels are.
- **Pass-through groups with a mask or opacity work as in Photoshop:** the layers inside blend with what's below the group, and the mask fades between that and what was there. Before, a masked group was rendered on its own, so blend modes inside it couldn't reach the layers beneath.
- **Cut-out checks:** `canvas_inspect` with `matte: true` measures a cut-out's soft-edge width, its halo of old background (and whether it shows on dark or light backgrounds), specks and holes. `map: "matte"` shows it over black, white and red.
- **Download links in claude.ai:** export results now carry each file's download link in their structured part too. Some hosts, claude.ai among them, show the model only that part, so the links never arrived.
- **Hosted servers keep their own folders private:** every result, warning and error names files relative to the workspace, and the home folder as `~`. That covers `manifest.json` and `job.json` on disk. Results used to show the server's user name and the workspace's folder, which is its key.
- **Fonts on shared servers:**
  - `GESSO_FONT_DIRS` sets the font folders a server offers.
  - Font lists name those fonts as `font:<file>`, without the folder they're in.
  - `deploy/setup-tunnel.sh` gives `mcp.gesso.run` its own folder of open-licence fonts (Inter, Noto Sans, IBM Plex, DejaVu, Liberation and more, through Homebrew on a Mac), instead of the fonts the computer's owner installed for themselves.
- **App icon:** the connector and extension icon is a plain square that fills the image, with no see-through corners and no animation, so hosts that show icons on a white plate don't show white edges.
- **Logs on `mcp.gesso.run`:** `deploy/setup-tunnel.sh` keeps them for 30 days, as the privacy policy says (`GESSO_LOG_DAYS`).

## 0.12.0 (2026-10-25)

0.12.0 makes Gesso usable from claude.ai and ChatGPT for free: on your own computer with `npx -y gesso-mcp --tunnel`, or on a shared server with sign-in.

- **One-script setup for `mcp.gesso.run`:** on any always-on Mac or Linux computer, `bash deploy/setup-tunnel.sh` installs `cloudflared`, builds Gesso, makes the signing secret, creates the Cloudflare tunnel and its DNS record (after one browser login), installs both as services that start with the computer, and checks the address from the internet. Running it again updates; `--uninstall` removes the services.

- **Sign-in for hosted Gesso:** claude.ai and ChatGPT connect to one URL, `/mcp`, and sign in with OAuth 2.1:
  - Dynamic Client Registration and Client ID Metadata Documents
  - PKCE
  - one-hour access tokens, and refresh tokens that rotate, with reuse detection and revocation
  The consent page gives each person a private workspace. They can connect without an account, sign in with GitHub or Google (if the server sets them up) to get the same workspace each time, or reconnect with a workspace key. Tested end to end with the MCP SDK's own OAuth client.
- **Signed links:** exports come back as `/dl/…` links that open one file without revealing the workspace, and Gesso's instructions give the agent a private upload page for the workspace.
- **Limits and safety for hosted servers:**
  - each workspace has a request rate and concurrency limit, and the whole server has a cap
  - requests are limited in size
  - a ban list for workspaces and accounts
  - rate limits use the address the nearest proxy saw, so a forged `X-Forwarded-For` doesn't get around them
  - one JSON log line per request, never with content or keys
- **claude.ai and ChatGPT from your own computer, free:** `npx -y gesso-mcp --tunnel` runs Gesso on your computer and opens a free Cloudflare quick tunnel, with no account and no server anyone pays for. It prints the address to add as a custom connector, and a pairing code. Connecting signs in with that code, so only you can use it. After 10 wrong codes, pairing pauses for 15 minutes.
  - Tools work in your Gesso folder and can't reach outside it.
  - Answers are plain JSON, which every tunnel passes through.
  - Gesso waits until Cloudflare is actually connected before printing the address, and says so if a firewall blocks the tunnel.
  - `--personal` does the same behind a tunnel you run yourself, such as a named Cloudflare tunnel with a fixed address.
- **`mcp.gesso.run` for free:** `deploy/compose.tunnel.yaml` runs hosted Gesso on any always-on machine behind a Cloudflare Tunnel (no open ports, and HTTPS from Cloudflare). `GESSO_CLIENT_IP_HEADER` reads the visitor's address from Cloudflare's header. The runbook puts this first; paid hosts are optional.
- **Worker processes for hosted servers:** tool calls run in worker processes, one per core up to 4. Each workspace always goes to the same worker, so one long render no longer holds up everyone else, and sign-in, pages and downloads keep answering. A worker that crashes is restarted, and only its requests in flight fail.
- **Deploying hosted Gesso:** `deploy/` has a Fly.io configuration and a Docker Compose setup with Caddy for HTTPS, plus a runbook for `mcp.gesso.run`. It covers the volume, the secret, DNS, GitHub and Google sign-in, logs, bans and costs. A new workflow deploys each release when a `FLY_API_TOKEN` secret is set.
- **Hosted settings:**
  - `GESSO_DISABLE_TOOLS` leaves out tools, for example `gen_prepare` for a directory listing.
  - `GESSO_VERIFY` serves domain-verification files.
- **Launch kit:**
  - `docs/legal` has drafts of a privacy policy and terms of service, written from what the code does with data. They need review before publishing.
  - `docs/listing` has the fields for the Claude Connectors Directory and the ChatGPT app directory, ChatGPT's test cases, and a launch checklist.
- **npm provenance:** packages are published with `--provenance`, now that the repository is public.
- **Tool hints:** every tool has a title and says whether it only reads, or changes documents and files, so hosts can let read-only tools run without asking.
- **Directory readiness:**
  - Gesso no longer asks agents to credit it when handing over files. Exported files still carry Gesso in their metadata.
  - Job instructions no longer name third-party image services.
  - The npm and extension pages link to gesso.run and to GitHub issues for support.

## 0.11.0 (2026-10-25)

0.11.0 gives the agent ways to check its own work, tested recipes for 30 skills, Photoshop's selection and merging tools, and PSDs that keep more of the work live.

### Selections and masks

- **Select and Mask:** every raster, vector and computed mask takes `refine`, Photoshop's Refine Edge. It snaps a rough mask's edge to hair, fur and leaves by estimating each edge pixel's coverage from the nearby subject and background colours. It has `radius`, `smooth`, `contrast`, `shift` and Decontaminate Colors, which replaces the old background's colour in the edge with the subject's own.
- **Calculations:** a new `calculations` mask blends two channels (red, green, blue or gray, from any layer or from everything below) in one of 10 modes, then applies levels. It stays live, like the other computed masks.
- **Masks that follow a photo:** raster masks take `of`, the image layer they were made from. The mask then follows that photo's frame, crop, focus, rotation, flips, skew, distortion and warp, so one selection lines up on an adjustment, a group or the photo itself. They export to PSD as pixel masks.
- **Brush strokes:** vector masks take `stroke`, a width, so a path becomes a round-ended brush stroke along it. Shape strokes take `cap` (butt, round, square) and `join` (miter, round, bevel), and both round-trip through PSD.

### AI jobs on the user's own tools

- **Select Subject, Select Sky and face parts:** `gen_prepare` has a new `segment` job. It takes `targets` like subject, person, sky, background, skin, face, hair, eyes, brows, lips, teeth or clothes, or a short description, and returns one mask per target with a prompt for the user's segmentation, face-parsing or background-removal tool. With `onto`, the ops put the first mask on a layer straight away.
- **Mask import:** `asset_import` with `kind: "mask"` saves a grey mask, from a cut-out's transparency or a black-and-white image's brightness.
- **One plate for every size:** an `expand` job with `artboards` sizes one plate for all of them and places it in each, lined up with the photo. That's one generation, and the same background in every size. Where a frame doesn't fill its artboard, the plate is masked to the frame.
- Job ops are scoped to their artboard, so they work on adapted sizes that share layer ids.

### Merging exposures

- **Auto-Align:** the new `canvas_align` tool lines up layers shot from nearly the same place, by phase correlation, to sub-pixel accuracy. It can also find small zoom (focus breathing) and rotation, and reports a confidence for each layer.
- **Auto-Blend:** the new `canvas_stack` tool blends them with raster masks: `focus` keeps each pixel from the sharpest frame, and `exposure` fuses brackets (Mertens exposure fusion).

### Retouching

- Content-aware fill and healing keep the surrounding grain and texture instead of smoothing it. Before, they kept 60–75% of it; now 95–100%.
- High Pass uses the same blur as Gaussian Blur, as in Photoshop. Frequency separation now rebuilds the original to within ΔE 3 in the tests, dark detail included.
- High Pass has a new `scale` option for 8-bit frequency separation.

### PSD fidelity

- Image layers whose filters all exist in Photoshop export as smart objects with live smart filters, with Fade opacity and blend modes. There are 25 filters, including Gaussian, Box, Motion and Surface Blur, Unsharp Mask, High Pass, Median, Dust & Scratches, Emboss, Mosaic, Twirl, Pinch, Spherize, Polar Coordinates and Offset. Opening the PSD in Gesso brings them back as filters.
- Distorted (quad) image, shape and text layers export as smart objects pinned by their four corners, so text and shapes inside stay editable.
- Warped layers export as smart objects with a Photoshop custom warp, fitted to Gesso's warp surface.
- Photoshop custom warps on smart objects import as Gesso warps.
- PSDs embed an sRGB colour profile.

### Checking work

- **Seeing detail:** `canvas_render` zooms into a region at up to 400%, pixel for pixel, and compares with an earlier revision or with layers hidden. The comparison is side by side or as a difference image, with the share of pixels changed, ΔE and where the changes are.
- **Measuring:** the new `canvas_inspect` tool works like Photoshop's Histogram and Info panels. It reports tonal range, clipping per channel, contrast, colour cast, chroma, sharpness and noise. Its eyedropper gives hex, RGB, HSB, Lab and the vectorscope angle against the skin-tone line. It also returns clipping and sharpness maps. It can measure a region, some layers on their own, or an earlier revision.
- **Preflight:** `canvas_inspect` with `preflight: true` lists:
  - text and logos in a preset's safe zones or off the artboard
  - type too small for the format
  - images enlarged past their pixels
  - hidden or empty layers
- **Photoshop reference kit** (`reference/`): 73 cases (adjustments, blend modes, layer styles and filters) to render in Photoshop. A test scores Gesso against those exports in ΔE, writes a report, and fails if a case gets worse.

### Skills

- 15 new skills: duotone, double exposure, poster composition, typography hierarchy, layout grids, brand application, clean plates, typography reflow, social campaign sets, channel packs, safe zones, extreme-ratio relayout, RTL localisation, resolution adaptation, and data-driven variants.
- Every skill has a `checks.md`.
- 21 skills have recipes (51 in all): proven layer setups that the new `skill_apply` tool fills in and applies as one revision. `skill_read` lists them.
- Each recipe has an example, which applies it to a synthetic photo and checks the result with measurements in the test suite.
- The product, real-estate, beauty, compositing and manipulation skills use the new selection, merging and AI tools.

### Hosting and releases

- **Hosted Gesso** for claude.ai and ChatGPT connectors: `gesso-mcp --hosted` gives every user a private workspace, with a connector URL, an upload page, and download links for exports. Tools stay inside their own workspace, downloads only reach public addresses, renders are size-limited, and idle workspaces are deleted. There's a Dockerfile and a hosting guide.
- **Local HTTP** (`--http`) now listens on 127.0.0.1 only, and its download buttons work across requests.
- **Releases:** every version gets a GitHub release with the Claude Desktop extension attached, under its versioned name and as `gesso.mcpb`.

### Smaller changes

- `set` paths take list indexes and `+` to append, e.g. `filters.+` adds a filter and `filters.0.radius` tunes one.
- The `*` selector matches every layer.
- Filtered layers are cached by their content, so changing one layer doesn't re-run the filters on the others.
- Slice layer names can't write outside the export folder.

## 0.10.0 (2026-10-25)

- **Filters:** Photoshop's Filter menu as smart filters with Fade: Blur and Blur Gallery, Distort, Noise, Pixelate, Render, Sharpen, Stylize, Video and Other, plus Camera Raw, Liquify, Puppet Warp and Lens Correction.
- **Adjustments:** all 16 adjustment layers, including Colour Lookup with `.cube` LUTs, plus Shadows/Highlights, Desaturate, Equalize, Match Colour and Replace Colour.
- **Compositing:** all 27 blend modes, Blend If, and luminosity, colour-range and channel masks.
- **Layer styles:** all ten of Photoshop's layer styles.
- **Shapes and transforms:** boolean shapes, skew, distort, perspective and warp.
- **Retouching:** content-aware fill, healing, clone stamp and content-aware scale.
- **Production:** TIFF and CMYK export with ICC profiles, soft proofing, slices, `canvas_stamp` (stamp visible, merge, rasterize), `canvas_batch` (templates over images or data rows), and find and replace.
- **Skills:** 11 new skills: references for filters, adjustments, compositing, retouching and production, 50 core techniques, and 50 workflows for beauty, product, real estate, photo manipulation and restoration.

## 0.9.0

- SVG export.
- Print PDF with bleed, crop marks and page sizes.
- Text on a path.
- Radial blur, noise, sharpen, twirl, wave, shear and pixelate filters.

## 0.8.0

Glass refraction, path blur and motion blur.

## 0.7.0

Gradient maps and mesh gradients.

## 0.6.0

Background blur, fill opacity and the fractal-glass recipe.

## 0.5.1

Large documents no longer time out on export.

## 0.5.0

- **Documents:** saved to the Gesso folder and listed with `canvas_list`.
- **Layers:** rotation and flips.
- **Tools:**
  - `font_list` finds installed fonts.
  - `asset_import` adds images and fonts from a path, URL or data.
  - `artboard_create` adds sizes from presets, with the adapt-sizes skill.
  - `gen_prepare` prepares jobs for the user's image tools.
  - `psd_import` opens a PSD as an editable document.
- **PSD export:** live vector shapes and layer effects.
- **Text:** mixed styling within a text layer, with runs.
- **Reliability:** golden render tests and a decoded-image cache.

## 0.4.0 and earlier

- **0.4.0:** plain layers are drawn within their own bounds.
- **0.3.x:**
  - the Claude Desktop extension and `GESSO_WORKDIR`
  - install steps for more agents
  - teaching agents the document format
  - large-PSD export fixes
- **0.2.0:** exports as file cards with download buttons.
- **0.1.0:** the first npm release. It has the document format, patches with history, rendering, PSD export with artboards, live text, shapes, adjustments and smart objects.
