# Live-page capture (URL → Figma)

Load when the source is a live URL to import into Figma: a rendered web page becomes Figma nodes by walking the live DOM, not by reconstructing a screenshot. The pipeline is coordinator-inline and deterministic; agentic cleanup workers handle only the constructs it can't place deterministically.

## When to use

- The user gives a public web URL and wants it in Figma.
- Replaces the screenshot-reconstruction slow path in `references/reading.md`.
- Not for: code repos (use the no-source-URL branch — read the code, don't render it).

## Walk, then import

The helper does both halves through perch, as `figma_run.py` does. The spec crosses between them as a **`/tmp` file**, never a shared tab:

```bash
python3 <skill-dir>/figma_capture.py walk <url> [wait_ms] [--width 1440] [--scheme light|page] [--no-scroll]   # → /tmp/figma_capture_<slug>.json
python3 <skill-dir>/figma_capture.py import /tmp/figma_capture_<slug>.json --componentize --components '<json-or-path>'   # into the Figma tab
```

Where to work: perch's rule (its SKILL.md "Where to work"). The user's logins, localhost, a set size or unseen painting: the loft (`new_tab {url, loft:"1280x800"}`, or `loft:true`). A login of its own, a phone or a locked Mac: a room. The user watching or acting: their tab. `walk`'s default follows it.

`walk` opens the URL in a new background tab (perch `new_tab`). By default that tab is on a loft of `--width`x900 (`new_tab {url, loft:"1440x900"}`; with `--width 0`, the loft as it is), which perch makes and removes after: a hidden screen on this Mac whose window paints (animation frames, WebGL, timers) without taking focus, reaches localhost where a room can't, and is the design's width, so the page needs no frame. When the Mac is locked (whether a loft paints then is untested) it goes to a perch room that is up; with none up the walk stops, naming `rooms up <name>`, `--loft` and `--app`. When the loft can't be made it goes to a room that is up and says so; with none, perch's error comes back with the same ways out. The default never opens the user's frontmost browser. Without the user's focus grant perch may open a loft window in another browser, whose sign-ins are its own, and the walk prints perch's note saying so. `--app <browser>` (or `FIGMA_CAPTURE_APP`) opens it in that browser instead, `--loft` (or `FIGMA_CAPTURE_APP=loft`) on the loft as it is (with it down, perch's `no_browser` error says to run `loft up`). `--loft WxH` walks on a loft of any size, which perch makes and removes after (`--loft <id>`: one you made): the window is then `--width` wide itself, so the page lays out there with no frame. A Mac browser other than Safari needs the user's focus grant to open a tab; without one the walk stops with `needs_focus`, opens nothing and never retries elsewhere: walk in Safari (`--app Safari`), which opens a tab without taking focus, bring up a room (`rooms up <name>`), or walk on the loft (`--loft`). Then it waits for the load plus `wait_ms` (default 2000) and readies the page (`figma_walk_prep.js`, in the walker's eval): a window of another width than `--width` (default 1440; `0` keeps the window's) loads the page again in a same-origin frame that wide, which the walker walks, so media queries see the design's width; `--scheme light` (default) applies the light color-scheme rules whatever the browser's setting; and it scrolls through the page and back (`--no-scroll` skips it), then shows content still waiting to fade in, since a background tab never runs scroll-into-view callbacks. Each step prints a note, and a page that would not load in a frame prints the width it laid out at. Then it runs `figma_walker.js` there with `eval_js {world:"main", awaitPromise:true}`, and closes the tab. The walker runs inline, not through `eval`, so a page whose CSP bans `eval` still walks; one whose CSP bans inline scripts fails with `tab_not_scriptable`. The tab shares the browser's logins, so authenticated pages capture too. `import` sends every eval in one `figma_perch.mjs` request to the Figma tab (`--file <url-or-key>` or `FIGMA_FILE` when several files are open); the first eval that fails ends it. Chrome-family browsers and Safari walk in the background. Both take `--timeout <seconds>` (or `FIGMA_TIMEOUT`, 1 to 300, default 100) per eval. `FIGMA_CAPTURE_PREP=<file.js>` runs that script in the tab before the prep and the walker (on the window's page, before any frame), for page fixes the walker can't make itself, such as swapping system fonts for ones Figma has; the walker's result is the last one returned.

## Spec format

One JSON document per walk, persisted to `/tmp/figma_capture_<slug>.json`. The schema is **frozen** — walker, importer, helper, and this doc mirror it exactly. Keys at their default are **omitted**, never null-filled.

### Envelope

```
meta     { url, title, viewport:{w,h}, dpr, nodeCount }
flagged  [ {i, reason} ]        reason ∈ "grid" | "transform"
assets   { <key>: asset }       key "a1", "a2", … — one per resolved URL (deduped), per canvas, per inline svg
nodes    [ node ]               flat, DFS-preorder, root i=0 (documentElement)
```

`flagged` carries only what the importer cannot place deterministically: `grid` (display grid / inline-grid) and `transform` (an own transform Figma's 2D matrix and fixed 3D order can't hold: `perspective()`, 3D scale or skew, singular). Positioned children are not flagged — the importer places them (see Import loop).

### asset

```
{ kind:"image", mime:"image/png"|"image/jpeg"|"image/webp"|"image/gif", b64:"<base64>", w:int, h:int }
{ kind:"svg",   svg:"<svg …>…</svg>", w:int, h:int }
{ kind:"image"|"svg", error:"fetch"|"tainted"|"too-large"|"timeout"|"decode"|"webgl" }     no bytes
```

### node

| Field | Shape | Rule |
|---|---|---|
| `i` | int | DFS-preorder index, root 0; siblings in paint order: absolute / fixed ones move to where their `z` paints them (below 0 first, then non-positioned boxes, then z auto / 0, then above 0), in-flow ones keep document order |
| `parent` | int | parent `i`; −1 for root |
| `tag` | string | lowercase tag; `"::before"` / `"::after"` for pseudo-element nodes; `"#text"` for text beside block siblings (one node per stretch of text and plain inline elements, text styles only) |
| `rect` | `{x,y,w,h}` | **layout space** — every ancestor transform and the node's own transform undone; page coordinates (the scroll offset is folded in, so a scrolled capture still lands at page origin); 2 dp |
| `xf` | `[a,b,c,d,e,f]` | the own transform's 2D affine part (see Geometry); omitted when identity |
| `xf3` | `{translateZ, rotateX, rotateY, rotateZ, origin?, backfaceVisible?}` | only when the own transform is 3D: what follows `xf`, in Figma's fixed order (px, degrees). `origin` `[x, y]` px in the node's box when `transform-origin` isn't its centre; `backfaceVisible: false` for `backface-visibility: hidden` |
| `scene` | `{perspective?, preserve3d?}` | only on an element with a `perspective` (px) or a used `transform-style: preserve-3d`: what its children's `xf3` render in |
| `text` | string | merged text content; `""` for containers |
| `runs` | null \| `[run]` | only when inline spans differ; run = `{text, color, fontSize, fontWeight, fontStyle, textDecoration, fontFamily}` (full values; `fontStyle` "normal"/"italic"; `textDecoration` "none"/"underline"/"line-through") |
| `lines` | int ≥ 1 | text nodes only — number of line boxes (see Text) |
| `kids` | int ≥ 1 | number of emitted child nodes (after pruning/hoisting, pseudo nodes included); omitted when 0 |
| `styles` | object | **sparse** — keys omitted at their default (table below) |
| `image` | `{asset, mode}` | when the node renders an image: asset key + `mode` ∈ FILL \| FIT \| TILE. `<img>`/`<video>`: object-fit contain/scale-down → FIT, else FILL. background-image: background-size contain → FIT, cover → FILL, otherwise repeat ≠ no-repeat → TILE else FILL. canvas/svg → FILL. A TILE background also carries `tile: {w, h, x, y, repeat}` (px; `w`/`h` null where background-size is auto, so the image's own; repeat ∈ repeat \| repeat-x \| repeat-y). A text node carries `image` only from `background-image`; the importer paints it on the text's wrapper frame |
| `role` | string \| null | explicit ARIA `role` attribute (first token, trimmed) if present, else IMPLICIT-ROLE by tag (see Semantic layer); unknown tag → `null` (NOT `"generic"`) |
| `cls` | string[] (absent when none) | the element's class list, first 16; matched by `--components` class keys |
| `axName` | string \| null | best-effort accessible name, ≤80 chars whitespace-collapsed; resolution order aria-label → aria-labelledby joined text → (form controls) button `value` / `<label for>` / wrapping `<label>` / `placeholder` → alt → title → (heading/button/link only) trimmed own text → null |
| `interactable` | bool | conservative true when tag ∈ {button, select, textarea}; OR `a[href]`; OR `input` with `type != hidden`; OR role ∈ {button, link, textbox, combobox, checkbox, radio, menuitem, tab}; OR `tabindex>=0`; OR computed `cursor === 'pointer'`; else false |
| `level` | int (1..6) | **heading nodes only** — h1→1 … h6→6. Heading depth rides here, NOT encoded in `role` (which is the bare string `"heading"`) |
| `iframe` | `"cross-origin"` | placeholder only, plus `origin` (string); no children |

`role`, `axName`, `interactable` are present on **every** node; pseudo-element nodes and the cross-origin iframe placeholder carry `role:null, axName:null, interactable:false`. `level` is present only on headings.

### styles (sparse — default ⇒ key omitted)

Layout — any node:

| Key | Default | Value when present |
|---|---|---|
| `display` | `"block"` | raw computed value (flex, inline-flex, grid, inline-grid, inline, inline-block, flow-root, list-item, table, table-cell, contents, …) |
| `position` | `"static"` | absolute \| fixed \| relative \| sticky |
| `pin` | `["l","t"]` | absolute / fixed only — `[h, v]` anchored edges from the `computedStyleMap()` insets: h `l` \| `r` \| `lr` \| `c`, v `t` \| `b` \| `tb` \| `c`. Both insets set → both edges, or `c` when both margins on that axis are auto; one inset at 50% → `c`; neither → the start edge |
| `mx` | absent | in-flow only — `c` when both side margins compute to `auto` (centred), `r` when only the left does; the importer aligns a column's children there when every other in-flow child stretches |
| `z` | absent | positioned only — a non-zero computed `z-index` |
| `flexDirection` | `"row"` | column \| row-reverse \| column-reverse |
| `flexWrap` | `"nowrap"` | wrap \| wrap-reverse |
| `justifyContent` | `"normal"` | raw |
| `alignItems` | `"normal"` | raw |
| `alignSelf` | `"auto"` | raw |
| `flexGrow` | `0` | number |
| `gap` | `0` | row-gap px |
| `columnGap` | `0` | column-gap px |
| `padding` | `[0,0,0,0]` | `[t,r,b,l]` px |
| `overflow` | `"visible"` | hidden \| clip \| auto \| scroll |
| `sz` | `["auto","auto"]` | `[w,h]` **specified**-size category from `el.computedStyleMap()`: keyword auto / fit-content / min-content / max-content → `"auto"`; px → `"px"`; percent or keyword stretch → `"pct"`; anything else → `"other"`; `computedStyleMap` unavailable → `["px","px"]` |
| `minW` `maxW` `minH` `maxH` | absent | px number, only when specified in px (`minW`/`minH` of 0 omitted) |

Box — any node:

| Key | Default | Value when present |
|---|---|---|
| `bg` | null | `{r,g,b,a}` 0..1; omitted when transparent (alpha 0) |
| `radius` | `0` | px, all four corners equal |
| `radii` | absent | `[tl,tr,br,bl]` px when corners differ (`radius` then omitted) |
| `border` | absent | `{w: number \| [t,r,b,l], color:{r,g,b,a}}` — omitted when every side is 0 / style none\|hidden / color alpha 0; `w` is a number when all four equal; color = first non-zero side's |
| `shadow` | absent | `[{x,y,blur,spread,color:{r,g,b,a},inset:bool}]` parsed from computed box-shadow (Chrome order `<color> <x> <y> <blur> <spread> [inset]`, comma-split outside parens) |
| `opacity` | `1` | number |
| `blur` | `0` | px from `filter: blur(Npx)` |
| `bgBlur` | `0` | px from `backdrop-filter: blur(Npx)` |

Text — ONLY on nodes whose `text` is non-empty (containers omit all of these):

| Key | Default | Value when present |
|---|---|---|
| `color` | null | `{r,g,b,a}` |
| `fontFamily` | `""` | first family in the stack, quotes stripped (`"Inter"`, `"Helvetica Neue"`, `"sans-serif"`) |
| `fontSize` | `16` | px |
| `fontWeight` | `400` | number |
| `fontStyle` | `"normal"` | italic |
| `lineHeight` | null | px number (`normal` → omitted) |
| `letterSpacing` | `0` | px |
| `textAlign` | `"start"` | left \| center \| right \| justify \| end |
| `textDecoration` | `"none"` | underline \| line-through (first token of text-decoration-line) |
| `textTransform` | `"none"` | uppercase \| lowercase \| capitalize |
| `writingMode` | `"horizontal-tb"` | vertical-rl \| vertical-lr \| sideways-rl \| sideways-lr |

Colors arrive pre-parsed to 0..1 `{r,g,b,a}` — map straight to SolidPaint.

## Geometry & transforms

`rect` is **layout space**: the box as CSS laid it out before any transform, ancestors' included, at page-viewport origin with scroll 0. The walker carries the accumulated inverse of ancestor transforms down the tree as a `DOMMatrix`; each element's width/height come from `offsetWidth/Height` when it has an own transform or sits under a rotated/skewed ancestor (bounding boxes inflate under rotation) and from `getBoundingClientRect` (scaled by the ancestor inverse) otherwise, and its top-left is the inverse-mapped visual center minus the own-transformed center. A same-origin iframe's content enters as a pure translation to the frame's content box (border + padding + inner scroll) in layout space — inner client rects are already untransformed. `display:none` subtrees and visually hidden ones (an absolute box clipped to nothing, `clip-path: inset(50%)`, or a pixel square hiding its overflow: the sr-only pattern) are skipped outright; `visibility:hidden` and zero-area nodes are pruned but their children still walk, hoisted to the nearest kept ancestor.

`xf = [a,b,c,d,e,f]` is the 2D affine part of the element's (HTMLElement only) own transform — CSS `transform`, `translate`, `rotate`, `scale` composed about `transform-origin` (percent `translate` resolved against the element's own size). It is expressed relative to the node's untransformed top-left:

```
P_parent = rect.xy + [[a, c], [b, d]] · p + [e, f]
```

No transform → no `xf`. A `matrix3d` whose depth components are identity (`translateZ(0)` hacks) is flattened to 2D.

A 3D own transform `M` (any function list, `transform-origin`'s z folded in) is split into Figma's order (`references/motion.md`), `M = A · translateZ · rotateX · rotateY · rotateZ`: `A` goes to `xf` and the rest to `xf3`. The rotation's z row is `M`'s own and its x and y rows are `M`'s with the symmetric 2D stretch taken out, so a pure rotation leaves `A` the identity (no `xf`) and a list already in that order keeps its angles. Figma renders the pair as CSS does, the tilt in the layer's own box about `transformOrigin` and the 2D transform after it, and a frame's `scene3d` perspective from the frame's centre (`tests/probes/transform3d_render.js`). The element's parent says how the tilt reads: its `perspective` and `transform-style` are that node's `scene`.

Client rects under a tilt are projections, so the walker takes the 3D part off the element for the rest of the walk (inline `transform: <A> !important`, transitions off; the `style` attribute is put back at the end): the element, its pseudo-elements and everything inside measure in its flat plane, as under any 2D transform.

What that order can't hold is flagged `transform` with no `xf` / `xf3`, and its subtree is measured with the transform absent: a `perspective()` in the element's own list, a 3D scale or skew (the z row isn't a unit vector orthogonal to the others, e.g. `rotateY(30deg) scale(1.5)`), or a singular matrix (|det| < 1e-6).

## Pseudo-elements

`::before` / `::after` on a **container** (an owner that is not inline text) with computed `content` ∉ {none, normal} become nodes of their own: `tag` `"::before"` / `"::after"`, `parent` = owner, placed in preorder immediately after the owner (`::before`) or after the owner's subtree (`::after`), `role:null, axName:null, interactable:false`, `styles` and `image` like any node. They are measured after the walk with sentinel spans: the real pseudo is suppressed through an adopted stylesheet (`[data-cap-nb]::before{content:none!important}` / `[data-cap-na]::after{…}`, one per document or shadow root touched); a `<span>` carrying every computed property of `getComputedStyle(owner, pseudo)` except `content`, with the resolved content as its text (quoted strings unescaped, `attr()` resolved, counters and `url()` → `""`), is prepended/appended and measured with the owner's inverse matrix; its `background-image` is collected as an image asset. Spans, marker attributes, and sheets are removed afterwards. A slot is dropped (indices compacted) when its rect has zero area or it has neither text, image, bg, border, nor shadow (clearfix). Pseudo glyphs on **inline-text** owners fold into the owner's `text` / `runs` instead, as runs carrying the pseudo's own computed style. `::marker` is not captured.

## Shadow DOM and slots

Rendered children follow one rule everywhere (inline-text test, run collection, recursion): `el.shadowRoot ? shadowRoot.childNodes : <slot> inside a ShadowRoot ? assignedNodes({flatten:true}) : el.childNodes`. Closed shadow roots are unreachable → the host is a leaf. `<slot>` and `display:contents` elements have no box → pruned, children hoisted to the parent.

## Text

`text` is the merged content of an inline-text node; `runs` is non-null only when inline spans differ, each run carrying full values. `lines` (text nodes only) counts line boxes: `Range.selectNodeContents(el).getClientRects()` clustered when midlines are within 1 px or fragments overlap by more than half the smaller height (mixed font sizes on one line); vertical writing modes cluster horizontally. `lines > 1` is what makes the importer size the text node to its rect instead of auto-sizing it.

## Assets

Sources: `<img>` (currentSrc), `<picture>` (its `<img>`), `<video>` (poster only), `<canvas>` (`toDataURL` png), inline `<svg>` (outerHTML with explicit width/height attributes set to the computed px; never recursed — the svg node has no children; `<use href="#id">` targets outside the svg are copied into a `<defs>` so the markup stands alone; each shape's and gradient stop's computed `fill`/`stroke`/`stop-color` is written into the copy as `rgb()` plus an opacity, since `createNodeFromSvg` sees the markup alone and paints the page's `var()`, `currentColor` and `color(srgb …)` black), `background-image: url(...)` on elements and pseudo-elements (first url only; gradients become gradient fills instead). A `src` ending in `.svg` or a response of `image/svg+xml` → kind `svg` with the text.

Fetch runs in the source tab during the walk: `fetch(url)` → blob → base64, all in parallel, 8 s per asset, 20 s global budget (anything still pending → `error:"timeout"`). An `<img>` whose fetch fails is drawn to a canvas → png (tainted canvas → `error:"tainted"`). Rasters over 4096 px on a side are drawn scaled to 4096 (Figma's `createImage` limit). Assets over 4 MB raw are skipped (`error:"too-large"`); collection stops past 24 MB total (`error:"too-large"`). Bytes that won't decode → `error:"decode"`.

Assets are deduped by resolved URL, so many nodes may reference one key through `image: {asset, mode}`. An `<image>` in an inline svg that shows an SVG file (a `.svg` URL or a `data:image/svg+xml` one) is fetched and inlined as a nested `<svg>` at the image's box, its ids prefixed, since `createNodeFromSvg` sees the markup alone.

The importer paints the root frame with its own background, else the body's, else white, as a browser paints the page, and clips it like a viewport. A TILE svg background becomes its tiles, each at `tile`'s size, clipped to the box (more than 400 tiles: one, stretched, with a warning). Text beside a `display: none` element stays inline text, and an inline child's `::before`/`::after` glyphs join its line.

## Semantic layer (role / axName / interactable)

The walker computes a lightweight semantic layer in-page (no native accessibility-tree join). `role` is the explicit `role` attribute if the author set one (open string — `search`, `note`, `tab`, `menuitem` all seen live), else the IMPLICIT-ROLE by tag:

- `button`→button, `a` (only with `href`; bare `a` → null), `nav`→navigation, `header`→banner, `footer`→contentinfo, `main`→main, `aside`→complementary, `ul`/`ol`→list, `li`→listitem, `h1..h6`→heading (+ `level`), `textarea`→textbox, `select`→combobox, `img`→img, `table`→table, `form`→form, `section`→region, `article`→article, `label`→label.
- `input` by `type`: checkbox→checkbox, radio→radio, button/submit/reset/image→button, range→slider, hidden→null, else (incl. default)→textbox.
- Unknown tag → `null`.

`axName` feeds Figma layer naming, not spec-perfect AX. It resolves the common name sources in-page — including form-control labels (`<label for=id>`, wrapping `<label>`, button `value`, `placeholder`) — so e.g. a GitHub login `<input>` whose name lives in a sibling `<label for>` resolves to "Username or email address". Exotic name-computation cases (`aria-owns`, full precedence chains) are the native-AXTree upgrade below. `interactable` is conservative — no false positives over correctness.

#### Accuracy upgrade path — native AXTree join (NOT built in this phase)

This in-page role map is a deliberate v1. The fidelity upgrade is a native `Accessibility.getFullAXTree` join keyed by `backendNodeId`, which needs a DevTools connection to the page that perch's AppleScript path doesn't have, replacing the heuristic `role`/`axName` with Chrome's computed accessibility tree (which resolves `<label for>`, `aria-owns`, name-computation precedence, and the full ARIA role taxonomy). That join is the documented next rung, **not implemented here** — the in-page map ships first because it is self-contained in the one walker eval.

## Import loop

The helper runs the whole deterministic loop — never hand-roll chunk evals. After the component inventory (`references/reading.md` → Component inventory):

```bash
python3 <skill-dir>/figma_capture.py import /tmp/figma_capture_<slug>.json --componentize --components '{"button":"1:2","input":"1:7"}'
```

It targets the Figma tab `figma_run.py` would pick. It evals, in order:

1. **Reset** — deletes the capture keys of `window.__batchState` (`captureIds`, `captureRects`, `captureLayout`, `captureReport`, `captureFonts`, `captureAssets`, `captureProps`) and seeds `captureAssets = {}`. Every import starts clean.
2. **Assets** — per asset, one eval setting `captureAssets[key]` to the metadata (`kind, mime, w, h, error` — no bytes), then the `b64` / `svg` string appended in ≤150 KB pieces (`a.b64 = (a.b64 || '') + piece`). The importer reads only finished objects.
3. **Node chunks** — consecutive nodes packed by JSON size (≤150 KB per chunk, a node is never split, order preserved). Each eval is `window.__captureSpec = {nodes, flagged, components, meta};` followed by `figma_importer.js`. `flagged`, `components`, and `meta` repeat in every chunk; `meta.title` names the root `[cap:0] <title>`.
4. **Report** — the last eval's return printed as JSON, then `created=N flagged=N fontsFallenBack=N components=N instantiated=N warnings=N`.

An eval whose result is missing, carries `error`, or exits non-zero stops the run with the error printed and exit 1 — fix and re-run (the reset makes a re-run safe). `--dry-run <dir>` writes each eval to `<dir>/NN_<kind>.js` instead of running it — inspect chunking without a Figma tab; `--chunk-bytes N` shrinks the node-chunk budget to exercise cross-chunk state. `node tests/import_replay.js <spec.json> [--componentize]` replays those dry-run evals against a stub Plugin API (font-before-characters and sizing rules enforced) and prints the report — the no-Figma smoke check after touching the importer; `python3 tests/importer_test.py` asserts sizing, constraints and componentize on `tests/capture_spec.json`.

### Componentize (`--componentize`)

Off unless passed; pass it on every import of a page with repeated rows, cards or items.

Before chunking, the helper hashes every captured subtree: each node's tag, role, layout mode, child count, full `styles`, `xf`, `image`, whether its text wraps and (for styled `runs`) run text, plus, rounded to 4 px, the root's rect, every fixed-size (`sz` px / other) axis and textless leaf's size, and the offset of every positioned node or child of a non-Auto-Layout parent. Text content is left out. Every group of **3+** identical-shape subtrees — siblings or cousins anywhere in the page, never overlapping, outermost group first — imports as one component plus instances:

- The first member is built in its own slot as a `COMPONENT` named from the members' shared `axName`, else `role`, else `tag`. Each of its texts that differs across members is bound to a `TEXT` component property (named the same way, from the texts), and the TEXT layer is named `[cap:<i>] <property>`.
- Every later member is `createInstance()` of it in its own slot, named `[cap:<i>] <readable>`, hugging where the master hugs, with the differing texts set through `setProperties` (directly on the text when it has no property, e.g. inside a nested instance). Its captured layers are not built: `captureIds` maps each to the instance layer at the same child-index path as the master's, so cleanup workers still resolve every spec index.
- `--components` still wins: a mapped group root makes every member an instance of the mapped component (no new component), and a mapped layer inside a master stays a nested instance. A master that failed to build degrades its members to plain subtrees.

The helper marks group nodes with `rep` (`{m, name}` master root, `{c, prop?}` master layer, `{m}` other root, `{src, in}` other layer) before chunking; the importer only follows the marks. Identical styles are part of the shape, so instances never need fill or stroke overrides.

Cross-batch state in `window.__batchState`:

| Key | Shape | Role |
|---|---|---|
| `captureIds` | `{i → figmaNodeId}` | cleanup workers resolve a spec index to a real node |
| `captureRects` | `{i → rect}` | parents from earlier chunks position later children |
| `captureLayout` | `{i → {mode:'HORIZONTAL'\|'VERTICAL'\|'NONE', alignItems, primaryGap}}` | parent layout for the placement rules |
| `captureReport` | divergence report (below), cumulative — `flagged`, `fontsFallenBack`, `instantiated`, `warnings` | |
| `captureFonts` | font-ladder cache per (family, weight, italic) | |
| `captureAssets` | `{key → asset}` | streamed by the helper, read by the importer; `figma.createImage` results are cached on the asset as `asset.hash`, so nodes sharing a URL upload once |
| `captureProps` | `{master text i → TEXT property key}` | componentize: later instances set their text through this key |

### Component instantiation contract

`--components` (inline JSON or a file path) is the category→component map the importer receives as `window.__captureSpec.components` in every chunk. Shape: `{ <category>: <componentId> }` where `componentId` is a **local** Figma component node id (resolved via `figma.getNodeByIdAsync`, NOT a published key).

The importer derives a node's category from `role` first, else `tag`:

| Category | role → | tag → |
|---|---|---|
| `button` | button | button |
| `link` | link | a |
| `input` | textbox, combobox | input, textarea, select |
| `checkbox` | checkbox | — |
| `radio` | radio | — |
| `nav` | navigation | nav |
| `tab` | tab | — |
| `menuitem` | menuitem | — |
| `list` | list | — |
| `listitem` | listitem | — |
| `img` | img | img |
| `heading` | heading | — |
| `banner` | banner | — |
| `contentinfo` | contentinfo | — |
| `card` | region | — |

A key that starts with `.` is a class key: `{".lrow": "1:2", ".card": "1:9"}` maps every element whose class list (`cls`) has that class, ahead of the role and tag categories, so a page's own components (a row, a card, a tile) come in as instances of the library's. When an element has several mapped classes, the first listed key wins.

A node instantiates **only** on an exact category hit present in the map: the importer does `figma.getNodeByIdAsync(componentId)` → `createInstance()`, resizes to the captured `rect`, sets the instance's primary text layer (`findOne(c => c.type === 'TEXT')`) from the node text, and names it (source-ref below). No match, or no component map → it falls through to the frame logic (conservative — no guessed instantiation). Instance subtrees are structurally frozen, so a captured child of a node that became an instance is placed at its absolute rect rather than appended into the frozen instance.

### Source-ref node naming

Every created node is named `[cap:<i>] <readable>` where `readable = axName || role || tag`; the root (i=0) is `[cap:0] <meta.title>` when the title is non-empty. Flag tags are a suffix — `[cap:42] [capture:grid] div`, `[cap:42] [capture:image tainted] img`, `[cap:42] [capture:iframe <origin>]`. Text and instance nodes are named too. A text node built with a wrapper frame (box paint — see the mapping table) gives the wrapper the `[cap:<i>]` name and the `captureIds` / `captureRects` / `captureLayout` entries; its TEXT child is `[cap:<i>] text`. This compact source-index ref is what makes source↔Figma traceable for review, and what `figma_fidelity.py --elements` pairs on (fidelity.md §3).

## Divergence report

Accumulated in `window.__batchState.captureReport`; every node-chunk eval returns the cumulative report plus `batchDone`:

```
created          int                                   Figma nodes created so far
flagged          [ {nodeId, reason} ]                  reason ∈ "grid" | "block" | "transform" | "image"
fontsFallenBack  [ "<family>/<style> → <used family>/<used style>" ]   each substitution once
instantiated     [ {nodeId, category, componentId} ]   nodes built as a component instance (category "repeat" for componentize)
components       [ {nodeId, name} ]                    components built by componentize
warnings         [ "[cap:<i>] <what>: <message>" ]     any try/catch'd Plugin API failure (e.g. an svg that fails to parse)
batchDone        int                                   nodes processed in this chunk
```

One reason string per flagged node, identical in the name tag and the report:

- `grid` — display grid / inline-grid → NONE frame, children at their layout-space rects.
- `block` — any other non-flex, non-block-flow display (inline, table*, contents, …) **with children** (`kids` present) → NONE frame. A NONE leaf (img, inline svg, a pseudo with only a bg) stays NONE but unflagged.
- `transform` — the walker flagged an own transform it couldn't map (`perspective()`, 3D scale or skew, singular), or an in-flow Auto Layout child has an `xf` that is neither a pure rotation nor a pure translation (it keeps its slot; geometry is approximate).
- `image` — the node's asset carries an `error` → no image fill, `[capture:image <error>]`.

When several apply, one wins: `image` > `grid` / `block` > walker `transform` > in-flow `transform`.

## CSS → Figma mapping

The deterministic import reads each node's sparse `styles` and maps to the nearest Figma primitive, same as `conventions.md` → Source layout semantics → auto layout but keyed on computed CSS. (This is the ONE allowed CSS-property table — AGENTS.md carries a carve-out to the no-per-language-tables rule for it.) The semantic `role` runs alongside: it drives layer naming (source-ref above) and component selection (Component instantiation contract above) — a node that hits a category in the component map becomes an instance and skips the mapping below.

| Spec construct | Figma |
|---|---|
| `display` flex / inline-flex + `flexDirection` row / row-reverse | `layoutMode = 'HORIZONTAL'` (reverse keeps DOM order) |
| `display` flex / inline-flex + `flexDirection` column / column-reverse | `layoutMode = 'VERTICAL'` (reverse keeps DOM order) |
| `display` omitted (block) / flow-root / inline-block / list-item | `layoutMode = 'VERTICAL'` (inferred stack) |
| `display` grid / inline-grid | `layoutMode = 'NONE'`, `[capture:grid]` |
| `display` inline / table* / contents / anything else | `layoutMode = 'NONE'`; `[capture:block]` only when `kids` present (leaves stay unflagged) |
| every frame | `resize(rect.w, rect.h)` at creation — the FIXED fallback; per-axis `layoutSizing*` below is set after `appendChild` |
| `flexWrap` wrap / wrap-reverse | `layoutWrap = 'WRAP'`, `counterAxisSpacing` = the other gap |
| `justifyContent` | `primaryAxisAlignItems`: space-between / space-around / space-evenly → SPACE_BETWEEN, center → CENTER, flex-end / end → MAX, else MIN |
| `alignItems` | `counterAxisAlignItems`: center → CENTER, flex-end / end → MAX, baseline → BASELINE (HORIZONTAL only), else MIN |
| `gap` / `columnGap` | `itemSpacing` = `columnGap` (HORIZONTAL) or `gap` (VERTICAL) |
| `padding` `[t,r,b,l]` | `paddingTop / Right / Bottom / Left` |
| `overflow` hidden / clip / auto / scroll | `clipsContent = true` (else false) |
| in-flow child of Auto Layout: `flexGrow` > 0, or `sz` `"pct"`, along the parent's primary axis | that axis `layoutSizing* = 'FILL'` |
| in-flow child of Auto Layout: `sz` `"auto"` / `"pct"` on the counter axis AND `alignSelf` auto / normal / stretch AND parent `alignItems` normal / stretch, not inline-level (computed `display` starting with `inline`: only a block parent's children, since a flex parent blockifies its items) | that axis `'FILL'` |
| `sz` `"auto"` on an axis that doesn't FILL, node an Auto Layout frame with children (or a textbox: height, and width when single-line) | `'HUG'` — except a width outside Auto Layout flow on a non-positioned block-level box (it fills a container Figma can't express) an absolute axis with `pin` on both edges, and a wrapping row's width; those stay `'FIXED'`. A frame's HUG waits until its first in-flow child lands, so one holding only positioned children stays `'FIXED'` |
| `sz` `"px"` / `"other"`, leaf frames, svg, iframe placeholders, category instances | `'FIXED'` at the captured rect (FILL still applies) |
| a child FILLs an axis its parent HUGs | the parent goes `'FIXED'` at its captured size on that axis first |
| `minW` `maxW` `minH` `maxH` | `minWidth` `maxWidth` `minHeight` `maxHeight` |
| `position` absolute / fixed inside an Auto Layout parent | `layoutPositioning = 'ABSOLUTE'`, placed at `rect − parentRect` |
| child of a NONE parent, or root | `x, y = rect − parentRect` (absolute rect when no parent) |
| `pin` on an absolute / fixed child (of either parent kind) | `constraints`: `l`/`t` → MIN, `r`/`b` → MAX, `lr`/`tb` → STRETCH, `c` → CENTER |
| `xf` on an absolute or NONE-parent child | `relativeTransform = [[a, c, rx+e], [b, d, ry+f]]` |
| `xf` translate-only on an in-flow Auto Layout child | dropped — flow position wins, not flagged |
| `xf` pure rotation on an in-flow Auto Layout child | `rotation = −atan2(b, a)·180/π` |
| `xf` neither pure rotation nor translate-only on an in-flow child | stays in flow, `[capture:transform]` |
| `xf3` (any child, in flow or not) | `transform3d = {type:'FIXED_ORDER', translateZ, rotateX, rotateY, rotateZ}`, `backfaceVisible: false` when given; `origin` → `transformOrigin` in `PIXELS`. The 2D geometry and the Auto Layout slot stay the flat ones |
| the parent's `scene`, once a child carries `xf3` | parent frame `scene3d = {perspective, preserve3d}`; `preserve3d` with no `perspective` gets 1e6 (a viewer too far to tell from none: 0 collapses the render). A `scene` with no tilted child sets nothing |
| `iframe` `"cross-origin"` | empty placeholder frame `[capture:iframe <origin>]` |
| `bg` | `fills = [{type:'SOLID', color:{r,g,b}, opacity:a}]` |
| `image` (asset kind image) | `fills += [{type:'IMAGE', imageHash: createImage(base64Decode(b64)).hash, scaleMode: mode}]` after `bg` |
| `image` (asset kind svg) | the svg through `__fxSvg.prepare`, `figma.createNodeFromSvg`, `__fxSvg.finish` (figma_svg.js: masks, patterns, CSS colors, shadows) resized to `rect`, in place of a frame |
| `image` (asset with `error`) | no image fill, `[capture:image <error>]` |
| `radius` / `radii` | `cornerRadius` / `topLeftRadius topRightRadius bottomRightRadius bottomLeftRadius` |
| `border` | `strokes = [SolidPaint]`, `strokeWeight` (number) or `strokeTop/Right/Bottom/LeftWeight` (array), `strokeAlign = 'INSIDE'` |
| `shadow` | `effects += {type: DROP_SHADOW \| INNER_SHADOW (inset), color:{r,g,b,a}, offset:{x,y}, radius: blur, spread, visible:true, blendMode:'NORMAL'}` |
| `blur` / `bgBlur` | `effects += {type: LAYER_BLUR \| BACKGROUND_BLUR, radius, visible:true}` |
| `opacity` | `opacity` |
| `color` (text) | text `fills` SolidPaint |
| `fontFamily` + `fontWeight` + `fontStyle` | `fontName` via the font ladder below |
| `fontSize` | `fontSize` |
| `lineHeight` / `letterSpacing` | `{unit:'PIXELS', value}` |
| `textAlign` | `textAlignHorizontal`: left / start → LEFT, center → CENTER, right / end → RIGHT, justify → JUSTIFIED |
| `textDecoration` | `textDecoration`: underline → UNDERLINE, line-through → STRIKETHROUGH |
| `textTransform` | `textCase`: uppercase → UPPER, lowercase → LOWER, capitalize → TITLE |
| `writingMode` | the text turned -90° (sideways-lr: 90°) inside a frame of the captured box, or in its text box |
| `runs` | `setRangeFontName / setRangeFontSize / setRangeFills / setRangeTextDecoration` per run |
| `lines` > 1, or the text's width FILLs | `resize(rect.w, rect.h)` then `textAutoResize = 'HEIGHT'` (then width `'FILL'` when it fills); otherwise `textAutoResize = 'WIDTH_AND_HEIGHT'`. A text's height never FILLs |
| text node with `bg`, `border`, `image`, non-zero `padding`, `radius` / `radii`, or `shadow` | wrapper FRAME (HORIZONTAL Auto Layout, padding and box paint/effects on the frame, `primaryAxisAlignItems` CENTER when `textAlign` center else MIN, `counterAxisAlignItems` CENTER) holding the TEXT node, whose width FILLs when `lines` > 1; every placement and sizing rule applies to the wrapper |

**Font ladder** per (family, weight, italic): style name from weight — 100 Thin, 200 ExtraLight, 300 Light, 400 Regular, 500 Medium, 600 SemiBold, 700 Bold, 800 ExtraBold, 900 Black — plus ` Italic` when italic (`Regular Italic` → `Italic`). Generic families (sans-serif, serif, monospace, system-ui, -apple-system, ui-*, cursive, fantasy, emoji, math) go to Inter directly. Try `{family, style}` → `{family, Regular}` → `{Inter, style}` → `{Inter, Regular}`; cached in `captureFonts`; every substitution lands once in `fontsFallenBack`. Never assume a font loaded — substitution is always reported.

## Fallback ladder + cleanup

**Deterministic import first.** `figma_capture.py import` runs the whole spec inline. Per node, three rungs:

1. **Exact** — flex and block-flow containers → Auto Layout from the sparse styles; positioned children → ABSOLUTE inside them; 2D transforms → `rotation` / `relativeTransform`; 3D ones → `transform3d` with the parent's `scene3d`; images → fills; inline svg → vector nodes.
2. **Geometric** — `grid` / `block` displays → `layoutMode = 'NONE'` frame at the rect; children placed at their layout-space rects (with `relativeTransform` when they carry `xf`).
3. **Rasterize** *(manual — no automated path)* — when even geometry won't reconstruct (overlap, unreadable structure), screenshot the region and drop it in by hand on the cleanup pass.

Each drop down a rung is one divergence-report entry.

**Then cleanup, worker-driven.** The `[capture:*]`-tagged nodes are the work-list: `grid`, `block`, `transform`, `image`. The coordinator reads the report, groups flagged subtrees, and dispatches **cleanup workers** via `figma-worker.md` — one per flagged area — with concrete assertions resolved through `captureIds`, e.g.:

```
- node 1:42 (was spec i=5, [capture:grid]): layoutMode is not 'NONE'
- node 1:51 (was spec i=8, [capture:image tainted]): fills.some(f => f.type === 'IMAGE')
```

**Budget scope.** The SKILL.md 20-operation / 25-assertion worker budget governs **only the cleanup workers** — they make per-node judgment calls and split like any other dispatch. It does **not** govern the deterministic import: that's coordinator-inline with no per-node judgment, so a 500-node page is one helper invocation, not 25 workers. (A 500-node import modeled as worker ops would force absurd splitting; capture sidesteps the rule by not being agentic.)

## Risks and limitations

- **Cross-origin iframes.** Captured as a single empty **placeholder** frame named `[capture:iframe <origin>]`; the walker cannot recurse into them: that needs DevTools frame-target routing, which perch's AppleScript path doesn't have (AGENTS.md Ceiling). Same-origin iframes are walked inline in layout space.
- **Images, svg, canvas — CORS-bound.** Pixels cross over only when the source tab can read them: a cross-origin `<img>` whose server blocks `fetch` falls back to a canvas draw, and a tainted canvas yields `error:"tainted"` — an empty box tagged `[capture:image tainted]` on the cleanup list. Same for `timeout` / `too-large` / `decode` / `fetch`. `<video>` contributes its poster only; `<canvas>` is a snapshot.
- **Fonts.** Real families are tried first through the ladder; anything missing in Figma degrades toward Inter and is reported in `fontsFallenBack`. Generic families (sans-serif, serif, monospace, system-ui, …) map to Inter directly and are not reported as substitutions. Variable-font axes, optical sizes, and weights outside the 100–900 names are not matched.
- **`mask-image` icons** arrive as solid boxes (only the element's bg color survives the capture); gradient and `mask` paints are not modelled.
- **Scripts that wait for the page to be seen.** A background tab draws no frames, so a page's scroll-into-view scripts (lazy sections, a physics shelf, a chart drawn when it scrolls in) never run there and what they add is missing; the walk says so. Content they would only fade in is shown. Walk in a room or on the loft (`--loft`; a localhost page only on the loft) to get the rest, and leave the user's windows alone. A WebGL canvas is snapshotted inside a frame, so it comes out only from a tab that paints (a room's or the loft's); from a background one it is `error:"webgl"` and the walk says so.
- **grid / non-flow displays.** Demoted to NONE frames (`grid` / `block`), never guessed into Auto Layout — they land on the cleanup work-list.
- **Stacking inside non-positioned wrappers.** Paint order is per sibling list: a raised box inside a static wrapper does not rise above the wrapper's later siblings.
- **3D transforms.** Kept as `transform3d` / `scene3d` when they fit Figma's fixed order. Not carried: a `perspective-origin` off the parent's centre (Figma looks from the frame's centre), a `perspective()` inside the element's own `transform`, and 3D scale or skew (the last two flagged `transform`, the layer left flat). A tilted child of a component instance keeps its `transform3d`; the instance gets no `scene3d`.
- **Still out:** CSS-variable / design-token recovery (computed values only — nothing binds to Figma variables), cross-origin iframes, native AXTree (Semantic layer → upgrade path).

`import` stamps the root with its page and width and refuses a page the current page already shows (by that stamp, or 60% of its texts at that width) with `screen_exists`, naming the screen and the in-place paths, cheapest first. `--new` imports a separate copy anyway: the costliest path.
