# Code layers and specs

A code layer is a running web app on the canvas (Figma's open beta, Figma Design files): a Vite + React + Tailwind project in its own Git repo on Figma's servers, rendered live. A spec is a document block on the canvas. Neither is in the Plugin API typings.

## What the Plugin API sees

| Type | Is | Plugin API |
|---|---|---|
| `CODE_INSTANCE` | code layer | `name`, `x`, `y`, `visible`, `locked`, `clone()`, `remove()`, plugin data, `exportAsync`; `width`/`height` read only. No `children`, `fills`, `resize`, code or files |
| `SPEC_BLOCK` | spec | the same box members; its blocks (headings, paragraphs, embedded code layers) aren't reachable |

- `__fx.recon` tags them (`CODE_INSTANCE "Checkout" [1:3] 1512x982 code layer`, `... spec`); `__fx.inventory` lists them as `CODE <name> [id] WxH` and `SPEC <name> [id] WxH` over its scope; `__fx.audit` has nothing to flag in them.
- Find them with `findAll(n => n.type === 'CODE_INSTANCE')`: `findAllWithCriteria` refuses that type (it accepts `SPEC_BLOCK`).
- An image of the layer as it renders: `figma_run.py --export <id> <out.png>`. A layer whose preview hasn't run yet exports one flat color; `--export` refuses it with what to do (`__fxCode.open(id)` then `__fxCode.close()`, or wait for a write).
- An extracted frame (below) is ordinary layers: recon, audit, components and `figma_fidelity.py` work on it as on any build.

## `__fxCode`: the code editor, extract and create

`figma_code.js`, loaded by `--lib` as `window.__fxCode`, drives Figma's own UI in the page: DOM clicks on the code editor and synthetic pointer events on the canvas. No Mac focus or input, so it works in a background or perch room tab. It spends no AI credits: nothing here prompts Figma's agent. Each call names the control it waited for when Figma's markup no longer matches.

| Call | Does |
|---|---|
| `__fxCode.files(id)` | every file path in the layer's project (`src/App.tsx`, `package.json`, ...) |
| `__fxCode.read(id, path)` | the file's text |
| `__fxCode.write(id, path, text)` | replaces the file's text; `{find, replace}` instead of `text` edits its first match. Returns `{before, after, changed, uncommitted}` (character counts, and the editor's "N change" marker) |
| `__fxCode.undo(id, path)` | puts back the text the last `write` replaced (same tab) |
| `__fxCode.extract(id)` | "Extract designs > Current state": a new top-level frame of the layer as it renders (auto layout, live text, vectors), named `<layer> - <route>`. Returns `{id, name, width, height, from}` |
| `__fxCode.create({x, y, width, height, name})` | a new empty code layer at those page coordinates, drawn with the Code tool (it moves the viewport there). It holds the Vite template; `write` fills `src/App.tsx`. A box larger than the canvas is drawn zoomed out, to the nearest 2 or 4 units |
| `__fxCode.open(id)` / `close()` | the editor dialog; every call above opens what it needs, and `extract` and `create` close it first |

```bash
python3 <skill-dir>/figma_run.py --lib --file <url> --timeout 200 -e '
var c = await __fxCode.create({x: 2000, y: 0, width: 1440, height: 900, name: "Checkout"});
await __fxCode.write(c.id, "src/App.tsx", APP_SOURCE);
return [c, await __fxCode.extract(c.id)]'
```

- A write saves to the layer's workspace at once: it survives a reload and the canvas re-renders. It stays uncommitted in the layer's Git repo until someone makes a version in Figma; `__fxCode.changes()` reads the marker.
- Writes go to the user's code, outside Figma's undo: read the file first, keep what `write` returns, and `undo` a mistake in the same tab.
- Each step waits for the UI (a few seconds; a new layer's file tree fills in over several): give these evals `--timeout 200`.
- A layer can't be resized from here: create it at the size it needs.
