# Figma Plugin API gotchas

Every rule has a WRONG/CORRECT example.

## 1. FILL sizing MUST be set AFTER appendChild
```js
// WRONG
child.layoutSizingHorizontal = 'FILL';
parent.appendChild(child);  // throws!
// CORRECT
parent.appendChild(child);
child.layoutSizingHorizontal = 'FILL';
```

## 2. Fonts don't persist across evals: load every time
```js
// WRONG: assumes font loaded in previous eval
node.characters = 'Hello';
// CORRECT
await figma.loadFontAsync(node.fontName);
node.characters = 'Hello';
```

## 3. Colors use 0-1 range, not 0-255
```js
// WRONG
{r: 37, g: 99, b: 235}
// CORRECT: divide by 255
{r: 0.145, g: 0.388, b: 0.922}
```

## 4. Paint opacity goes on paint object, not color.a
```js
// WRONG
node.fills = [{type: 'SOLID', color: {r: 0, g: 0, b: 0, a: 0.5}}];
// CORRECT
node.fills = [{type: 'SOLID', color: {r: 0, g: 0, b: 0}, opacity: 0.5}];
```

## 5. Readonly arrays: clone before mutating
```js
// WRONG
node.fills.push(newFill);       // fills is readonly
// CORRECT
var f = node.fills.slice();
f.push(newFill);
node.fills = f;
```

## 6. Optional chaining (`?.`) and nullish coalescing (`??`) aren't supported — Figma's QuickJS sandbox
```js
// WRONG
var name = node?.parent?.name ?? 'none';
// CORRECT
var name = node && node.parent ? node.parent.name: 'none';
```

## 7. Return errors instead of throwing — `throw` crashes the eval and you lose context
```js
// WRONG: throw crashes the eval, you lose context
if (!node) throw new Error('not found');
// CORRECT
if (!node) return {error: 'Node not found'};
```

## 8. commitUndo() is expensive: once per user-visible change
```js
// WRONG: calling per property
node.name = 'X'; figma.commitUndo();
node.fills = [...]; figma.commitUndo();
// CORRECT: once after all mutations
node.name = 'X';
node.fills = [...];
figma.commitUndo();
```

## 9. Don't alternate ComponentNode writes + InstanceNode reads
```js
// WRONG: Figma recalculates instances on every component change
comp.fills = [...]; var x = inst.width;
comp.name = 'Y';   var y = inst.height;
// CORRECT: batch all component writes, then read instances
comp.fills = [...]; comp.name = 'Y';
var x = inst.width; var y = inst.height;
```

## 10. lineHeight/letterSpacing use {unit, value} format
```js
// WRONG
textNode.lineHeight = 24;
// CORRECT
textNode.lineHeight = {unit: 'PIXELS', value: 24};
textNode.letterSpacing = {unit: 'PERCENT', value: 0};
```

## 11. New top-level nodes default to (0,0): position them
```js
// WRONG: overlaps existing content at origin
var frame = figma.createFrame();
// CORRECT
var frame = figma.createFrame();
frame.x = 500; frame.y = 500;
```

## 12. resize() before sizing modes: resize resets to FIXED
```js
// WRONG: resize after sizing mode resets it
child.layoutSizingHorizontal = 'FILL';
child.resize(200, 40);  // resets to FIXED!
// CORRECT
child.resize(200, 40);
child.layoutSizingHorizontal = 'FILL';
```
An auto-layout frame too: `resize()` fixes both of its sizing modes, so a list set to hug and then resized stops growing and clips what it holds; `__fx.audit` lists it as `clippedContent`.

## 13. Top-level `await` or `return` makes the script an async body: its last expression is no longer the result
The helpers run a plain script as a program (result: its last expression) and one with top-level `await` or `return` as an async function body (result: what it returns).
```js
// WRONG: prints null; the trailing expression is dropped in an async body
await figma.loadFontAsync(f);
({ id: t.id })
// CORRECT
await figma.loadFontAsync(f);
return { id: t.id };
```

## 14. Verify parent after appendChild: silent reparenting
In long async scripts, `appendChild` can drop a node to page root with no error.
```js
// WRONG: assume it worked
parent.appendChild(child);
// CORRECT
parent.appendChild(child);
if (child.parent.id !== parent.id) return {error: 'reparent failed'};
```

## 15. Append in the same eval that creates: node objects go stale across evals
Created nodes are parented to `currentPage` automatically, so nothing is lost — but a node *object* held from a previous eval can go stale. Store IDs in `window.__batchState`, re-fetch with `getNodeByIdAsync`.
```js
// WRONG: split across evals; the held object may be stale by step 2
window.__batchState.a = figma.createText();          // step 1
parent.appendChild(window.__batchState.a);           // step 2: stale reference
// CORRECT: create + append in the same script, pass the ID
var t = figma.createText();
parent.appendChild(t);
window.__batchState.aId = t.id;                      // next eval: getNodeByIdAsync(aId)
```

## 16. Find before create: reuse existing nodes and components
Two failure modes: (a) re-running a worker creates duplicate top-level nodes; (b) building raw structures when a local component or variant already covers the case. Inventory first (`references/reading.md` → Component inventory), then create only if nothing matches.
```js
// WRONG #1: second worker run leaves two "Hero" frames at page root
var hero = figma.createFrame();
hero.name = 'Hero';
// CORRECT: find first, create only if not present
var hero = figma.currentPage.children.find(function(c) {
  return c.name === 'Hero' && c.type === 'FRAME';
});
if (!hero) {
  hero = figma.createFrame();
  hero.name = 'Hero';
}

// WRONG #2: rebuilding a button as raw frame + text when a Button component exists
var btn = figma.createFrame(); btn.layoutMode = 'HORIZONTAL'; /* ...20 more lines... */
// CORRECT: search the cached inventory, instantiate the match with its properties
(await __fx.inventory({ match: 'button' })).text;  // SET Button [1:2] Variant=Primary|Secondary ...
await __fx.instance('1:2', { Variant: 'Primary', Label: 'Sign in' }, { parent: form });
```

## 17. An instance's own reactions replace its main component's: re-add the hover
An instance with no reactions of its own runs its main component's (the hover of an interactive component). Setting any reaction on the instance replaces that whole list, so the instance stops hovering. `__fx.audit` counts these as `lostHover`.
```js
// WRONG: the card now navigates but no longer hovers
await __fx.react(cardInstance, [{ on: 'click', do: { to: detail } }]);
// CORRECT: give the instance the hover back with its click
const hover = (await cardInstance.getMainComponentAsync()).reactions.filter(r => r.trigger.type === 'ON_HOVER');
await cardInstance.setReactionsAsync(hover.map(r => ({ trigger: r.trigger, actions: r.actions })));
await __fx.react(cardInstance, [{ on: 'click', do: { to: detail } }], { append: true });
```

## 18. Instance sublayer ids (`I…;…`) don't survive `setProperties` or a swap
A node inside an instance has an id starting with `I`. Changing the instance's properties or swapping it (in your eval or another worker's) rebuilds those sublayers, and a held object or id then fails with "The node (instance sublayer or table cell) with id … does not exist", even in a read-only walk.
```js
// WRONG: id kept from an earlier eval, after tabs were switched with setProperties
const label = await figma.getNodeByIdAsync(window.__batchState.labelId);  // I54:10290;54:10156
label.visible;                                                            // throws
// CORRECT: keep the instance's id and find the sublayer again in this eval
const tab = await figma.getNodeByIdAsync(window.__batchState.tabId);
const label = tab.findOne(n => n.name === 'Label');
```
A sublayer can also break for good: walks still list it and its `type` reads, but every other read throws, in every eval. Guard the walk: `page.findAll(n => { try { return n.type === 'TEXT' && n.characters.includes('5:54') } catch (e) { return false } })`. `__fx.audit` and `figma_fidelity.py` skip such layers and list their ids.

## 19. A cloned template's text: `findAll` also finds copies in hidden layers and instances
A template keeps old text in hidden layers and inside instances (ids starting with `I`). The first match by prefix is often one of those: `characters` takes the write and the visible slide does not change.
```js
// WRONG: the first match may be hidden or inside an instance
slide.findAll(n => n.type === 'TEXT' && n.characters.startsWith('Title'))[0].characters = 'Q3 results';
// CORRECT (--lib): the first visible text outside instances; no match is {error}, naming what was skipped
const t = __fx.findText(slide, 'Title');            // {nth: 1} the second; {instances: true} to override one
if (t.error) return t;
await figma.loadFontAsync(t.fontName); t.characters = 'Q3 results';
```
