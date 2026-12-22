---
name: figma-cdp
description: "Code → Figma mockups. The reverse of Figma MCP, which goes design → code. Use this to build screens in Figma, edit copy and layouts, or convert UI code into a Figma file. Drives the Plugin API via perch. Triggers on Figma URLs, building or editing UI in Figma, code-to-Figma conversion, copy work, and design system tasks or DESIGN.md sync."
allowed-tools: Bash(python3 *figma_*.py *)
---

# Figma design automation

You coordinate: read, plan, build inline, dispatch large work to workers (`figma-worker.md`), gate the result. Plugin API for everything; REST only for renders and comments.

## Setup

`<skill-dir>` holds this SKILL.md; run helpers there. Step 3's recon is the check; no `ls` first. Failure or setup: `references/connection.md`; still failing: stop and report it. Never work around it with browser MCP tools, clicks, screenshots or exported code. Pass `--file` on every call. A room's tab on the file wins and runs locked (prefer it); `--where` names the tab; a signed-out room stops (`signed_out`), never falling back; other room errors can pass: re-check `rooms status <name>`. zsh runs `====` (use `echo ---`) and doesn't split `$p` into words.

## Flow

Open in one turn: manifest, source, recon and, for a build, `cat <skill-dir>/figma-worker.md`.

1. Parse the file key (after `/design/`, `/file/`, `/proto/`) and `node-id` (`-` → `:`).
2. **Source.** Find it (`~/Documents/<name>`, a path, a GitHub or live URL) and read the real UI; a DESIGN.md is the source (`references/fidelity.md` → DESIGN.md). No UI (CLI, library): ask what to design; never invent from a name. Manifest, once: `python3 <skill-dir>/figma_source.py <files> -o /tmp/figma_source_<slug>.json` (`references/fidelity.md`); under ~40 KB of source, read that and leave the JSON to `figma_fidelity.py`; past it, read the manifest (copy, tokens, CSS rules), not the source files, except a screen's markup. A component's `fillAcross` lists the usages its column parent stretches: build or brief those FILL across, never hug. A live URL goes through capture: `figma_capture.py walk <url>` (`--loft`; locked: a room), then `import <spec> --componentize --components <json>` (`references/capture.md`); workers only fix after.
3. **Recon, one call:** `python3 <skill-dir>/figma_run.py --lib --file <url> -e 'await figma.saveVersionHistoryAsync("pre <task>"); return [await __fx.recon({nodeId: "<id>"}), (await __fx.inventory()).text]'`: pages, text tree, a line per set, component, style, variable, pattern and code layer.
4. **An edit or "make it match"** on an existing frame: read it in step 3's call with `recon({nodeId: "<id>", props: true})`; diff (`figma_fidelity.py`), patch the existing nodes in place, never re-import, replace or remove one (nor brief it), swap it for an instance or add components unless asked; skip to 8.
5. **Component plan** (builds): every manifest `components` entry and unit repeating 2+ times, existing screens too (a shared header). Inventory first (`__fx.inventory({match: 'card'})`); a match is REUSE `<id>` as is, per-use differences (state, text) as instance overrides, never renamed, given variants or made a set unless asked; else NEW. Prop/state enums: VARIANT axes; varying text: TEXT; optional parts: BOOLEAN; swappable icons: INSTANCE_SWAP. A container with per-use content (card, panel) is still a component: a header with those props, or a slot (`createSlot`); a wrapper of repeated items (tabs, list) holds exposed item instances. A repeated PATTERN the task touches becomes a component first. Recipe: `references/building.md` → Repeated patterns.
6. **Inline or dispatch** (below). Dispatch: pre-create target frames, fill every `figma-worker.md` slot ([Reuse]: only the lines the task needs) for a subagent.
7. **Statuses.** Read a worker's render only on DONE_WITH_CONCERNS; DONE carries its gate numbers and PNG path. DONE_WITH_CONCERNS: verify its concerns; an `fxNote` means workers' areas overlapped: fix the split. NEEDS_CONTEXT: get it, re-dispatch. BLOCKED: from failures and `createdNodeIds`, re-split, roll back (`references/execution.md` → Rollback) or ask.
8. **Final gate:** `figma_run.py --lib --file <url> -e 'return (await __fx.audit("<rootId>")).text'` empty on what you built (an edit reports the lines it found) and `figma_fidelity.py /tmp/figma_source_<slug>.json <rootId> --scope <screen.html> --file <url>` 0 gaps, per screen. Fix gaps with targeted edits; report any left on purpose.
9. **Summarize:** changes, node ids, retries, every worker assumption verbatim, gaps left, next steps.

## Work decomposition

Run inline, following `figma-worker.md`'s cheat sheet and Loop, up to ~5 screens sharing components (each worker re-reads everything). Dispatch larger work, or independent areas; never shared nodes or dependent chains. Group small related units into one worker's Sections. Split a worker past ~40 operations or 25 assertions.

Specs are self-contained: verified ids, exact end state, assertions, no TBDs; [Reuse] and [Manifest] filled.

## References (load on demand)

| File | Load for |
|------|----------|
| `references/capture.md` | Live URL → Figma import |
| `references/conventions.md` | Value precedence, source → Figma mapping, design defaults, naming |
| `references/gotchas.md` | API pitfalls as WRONG/CORRECT |
| `references/reading.md` | Recon, inventory, deep reads |
| `references/building.md` | Creating nodes, templates, variants, layouts |
| `references/copy.md` | Text edits, fonts |
| `references/connection.md` | Setup, perch rooms, troubleshooting |
| `references/execution.md` | Helpers, `__fx`, batching, state, verification, rollback |
| `references/fidelity.md` | Source manifest and fidelity check |
| `references/rest-api.md` | REST renders and comments |
| `references/api-reference.md` | `figma` global, base mixins, fills |
| `references/api-text.md` | TextNode |
| `references/api-layout.md` | Frames, auto layout, constraints |
| `references/api-components.md` | Components, variables, styles |
| `references/api-styling.md` | Effects, gradients, prototype types |
| `references/prototyping.md` | Reactions, overlays, flows, interactive components, plan limits |
| `references/motion.md` | 3D transforms, perspective, Motion timeline keyframes |
| `references/code-layers.md` | Code layers and specs |

Per-task reference combos (a worker reads these only for calls its cheat sheet lacks):
- Build screens: conventions + building + api-layout
- Copy/text edit: copy + api-text
- Component/variant/design-system: building + api-components
- Color/effects/prototype: conventions + api-styling (+ prototyping for interactions)

## Rules

- Read before writing; make targeted edits; don't rebuild; preserve behavior unless asked.
