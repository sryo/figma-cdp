// Offline tests for figma_lib.js (window.__fx) against the stub Plugin API in tests/figma_stub.js.
//
//   node --test tests/figma_lib_test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createFigma } = require('./figma_stub');

const LIB = fs.readFileSync(path.join(__dirname, '..', 'figma_lib.js'), 'utf8');
// The version figma_lib.js stamps (`var V = n;`) and the file's hash at that version. Any edit
// changes the hash: bump V in figma_lib.js so tabs holding the old copy replace it, then pin the
// new pair here.
const PIN = { v: 25, sha: '7ef5e386508a8458' };

function load(src) { (0, eval)(src || LIB); return window.__fx; }
function fresh() {
  global.figma = createFigma();
  global.window = {};
  return load();
}
function solid(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { type: 'SOLID', visible: true, opacity: 1, color: { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 } };
}
async function fonts() { for (const s of ['Regular', 'Medium', 'Bold']) await figma.loadFontAsync({ family: 'Inter', style: s }); }
function mkText(parent, chars, name) {
  const t = figma.createText();
  t.characters = chars;
  t.name = name || chars;
  parent.appendChild(t);
  return t;
}
function mkFrame(parent, name, dir, w, h) {
  const f = figma.createFrame();
  if (name) f.name = name;
  if (parent) parent.appendChild(f);
  if (dir) f.layoutMode = dir;
  if (w) f.resize(w, h || f.height);
  return f;
}
// Button set: Variant=Primary|Secondary x State=Default|Disabled, a Label TEXT property linked
// on every variant.
function buttonSet(parent) {
  const comps = [], labels = [];
  for (const variant of ['Primary', 'Secondary']) {
    for (const state of ['Default', 'Disabled']) {
      const c = figma.createComponent();
      c.name = 'Variant=' + variant + ', State=' + state;
      c.layoutMode = 'HORIZONTAL';
      labels.push(mkText(c, 'Button', 'Label'));
      comps.push(c);
    }
  }
  const set = figma.combineAsVariants(comps, parent);
  set.name = 'Button';
  const key = set.addComponentProperty('Label', 'TEXT', 'Button');
  labels.forEach((t) => { t.componentPropertyReferences = { characters: key }; });
  return set;
}
// A row: FRAME:H[TEXT, FRAME:V[TEXT, TEXT]] at 320x64.
function row(parent, label) {
  const r = mkFrame(parent, 'Row', 'HORIZONTAL', 320, 64);
  mkText(r, label, 'Title');
  const col = mkFrame(r, 'Meta', 'VERTICAL');
  mkText(col, 'a', 'A');
  mkText(col, 'b', 'B');
  return r;
}
function tokens() {
  const col = figma.variables.createVariableCollection('Tokens');
  col.modes[0].name = 'Light';
  col.modes.push({ modeId: 'm2', name: 'Dark' });
  const blue = figma.variables.createVariable('blue/600', col, 'COLOR');
  blue.setValueForMode('m1', { r: 0x25 / 255, g: 0x63 / 255, b: 0xeb / 255, a: 1 });
  const primary = figma.variables.createVariable('color/primary', col, 'COLOR');
  primary.setValueForMode('m1', { type: 'VARIABLE_ALIAS', id: blue.id });
  const space = figma.variables.createVariable('space/4', col, 'FLOAT');
  space.setValueForMode('m1', 16);
  return { col, blue, primary, space };
}

// ---- install guard

test('installs once per tab; a newer copy replaces it, an equal or older one does not', () => {
  const fx = fresh();
  assert.equal(fx.v, PIN.v);
  fx.mark = 1;
  assert.equal(load(), fx, 'same version: the guard returns before building anything');
  assert.equal(load(LIB.replace(/var V = \d+;/, 'var V = 0;')).mark, 1);
  const next = load(LIB.replace(/var V = \d+;/, 'var V = ' + (PIN.v + 1) + ';'));
  assert.notEqual(next, fx);
  assert.equal(next.v, PIN.v + 1);
});

test('the version is bumped whenever the file changes', () => {
  const v = Number(/var V = (\d+);/.exec(LIB)[1]);
  const sha = crypto.createHash('sha256').update(LIB).digest('hex').slice(0, 16);
  assert.ok(v === PIN.v && sha === PIN.sha,
    `figma_lib.js changed (sha ${sha}): bump its V past ${PIN.v} and set PIN in tests/figma_lib_test.js to { v: ${v === PIN.v ? PIN.v + 1 : v}, sha: '<new sha>' }`);
});

test('the source is ASCII, so both backends carry it byte for byte', () => {
  assert.ok(/^[\x00-\x7f]*$/.test(LIB));
});

// ---- image

test('image: the hash of the bytes figma_run.py --image sent, made once per name', () => {
  const fx = fresh();
  let made = 0;
  const createImage = figma.createImage;
  figma.createImage = (bytes) => { made++; return createImage(bytes); };
  const b64 = Buffer.from('abcd').toString('base64');
  window.__fxImages = { hero: { parts: [b64.slice(0, 4), b64.slice(4)] } };
  assert.equal(fx.image('hero'), 'h4');
  assert.equal(fx.image('hero'), 'h4');
  assert.equal(made, 1);
  assert.equal(window.__fxImages.hero.parts, null, 'the base64 is dropped once the image exists');
});

test('image: a name that was not sent says what to pass', () => {
  const fx = fresh();
  assert.throws(() => fx.image('hero'), /no image "hero" in this tab: pass --image hero=<path to a PNG, JPG or GIF> to figma_run\.py/);
  window.__fxImages = { logo: { parts: ['AA=='] }, bg: { parts: ['AA=='] } };
  assert.throws(() => fx.image('hero'), /\(sent: logo, bg\)/);
});

// ---- findText

// Slide[Old(hidden)[TEXT], INSTANCE[TEXT], TEXT, Body[TEXT], TEXT(hidden)], every text starting with "Title".
async function slide() {
  await fonts();
  const root = mkFrame(figma.currentPage, 'Slide');
  const old = mkFrame(root, 'Old');
  old.visible = false;
  const inHidden = mkText(old, 'Title goes here');
  const comp = figma.createComponent();
  mkText(comp, 'Title in a card');
  const inst = comp.createInstance();
  root.appendChild(inst);
  const title = mkText(root, '  title goes here');
  const second = mkText(mkFrame(root, 'Body'), 'TITLE two');
  const off = mkText(root, 'Title off');
  off.visible = false;
  return { root, inHidden, inInstance: inst.children[0], title, second, off };
}

test('findText: the nth text starting with a prefix, outside hidden layers and instances', async () => {
  const fx = fresh();
  const s = await slide();
  assert.equal(fx.findText(s.root, 'Title'), s.title, 'not the text in the hidden layer or the instance before it');
  assert.equal(fx.findText(s.root, ' TITLE '), s.title, 'trimmed, any case');
  assert.equal(fx.findText(s.root, 'title', { nth: 1 }), s.second);
  assert.equal(fx.findText(s.root, 'Title', { instances: true }), s.inInstance);
  assert.equal(fx.findText(s.root, 'Title', { hidden: true }), s.inHidden);
  assert.equal(fx.findText(s.root, 'Title', { hidden: true, nth: 3 }), s.off);
  assert.equal(fx.findText(s.inInstance.parent, 'Title'), s.inInstance, 'an instance given as the root is searched');
});

test('findText: no match is an {error} that names the prefix and what was skipped, and cannot be written to', async () => {
  const fx = fresh();
  const s = await slide();
  const none = fx.findText(s.root, 'Subtitle');
  assert.deepEqual(JSON.parse(JSON.stringify(none)), { error: 'no text starting with "Subtitle" under "Slide": 0 found' });
  const skipped = fx.findText(s.root, 'Title', { nth: 2 });
  assert.match(skipped.error, /^no text #2 starting with "Title" under "Slide": 2 found, 2 more in hidden layers \(\{hidden: true\} takes them\), 1 more inside instances \(\{instances: true\} takes them\)$/);
  assert.throws(() => { none.characters = 'New title'; }, /no text starting with "Subtitle"/);
  assert.match(fx.findText(null, 'Title').error, /findText\(root, prefix\): root is a node with children/);
});

// ---- recon

test('recon: page list and a depth-capped flat tree of the current page', async () => {
  const fx = fresh();
  await fonts();
  const p2 = figma.createPage();
  p2.name = 'Library';
  const screen = mkFrame(figma.currentPage, 'Screen', 'VERTICAL', 375, 812);
  const r = row(screen, 'Hello world');
  const set = buttonSet(figma.currentPage);
  const inst = set.children[0].createInstance();
  screen.appendChild(inst);
  const out = await fx.recon();
  assert.deepEqual(out.pages, ['Page 1 [' + figma.currentPage.id + '] *', 'Library [' + p2.id + ']']);
  const lines = out.tree.split('\n');
  assert.equal(lines[0], 'PAGE "Page 1" [' + figma.currentPage.id + ']');
  assert.equal(lines[1], '  FRAME "Screen" [' + screen.id + '] 375x812 auto:V');
  assert.ok(lines.includes('    FRAME "Row" [' + r.id + '] 320x64 auto:H'), out.tree);
  assert.ok(lines.includes('      TEXT "Title" [' + r.children[0].id + '] "Hello world" 12px'), out.tree);
  assert.ok(lines.includes('      FRAME "Meta" [' + r.children[1].id + '] 100x100 auto:V +2'), 'depth 3 stops here and counts what it hid');
  assert.ok(out.tree.includes('INSTANCE "Button" [' + inst.id + '] -> Button {Variant=Primary, State=Default}'), out.tree);
  assert.equal(out.truncated, false);
  assert.equal(out.lines, lines.length);
});

test('recon: a node scope goes full depth; maxChars cuts whole lines and says so', async () => {
  const fx = fresh();
  await fonts();
  const screen = mkFrame(figma.currentPage, 'Screen', 'VERTICAL', 375, 812);
  const r = row(screen, 'One');
  const scoped = await fx.recon({ nodeId: r.id });
  assert.equal(scoped.tree.split('\n').length, 5);
  assert.ok(scoped.tree.includes('TEXT "A"'));
  for (let i = 0; i < 40; i++) row(screen, 'Row ' + i);
  const capped = await fx.recon({ nodeId: screen.id, maxChars: 500 });
  assert.equal(capped.truncated, true);
  assert.ok(capped.tree.length <= 500);
  assert.ok(capped.tree.endsWith(']') || /\S$/.test(capped.tree));
  await assert.rejects(fx.recon({ nodeId: '9:999' }), /node 9:999 not found/);
});

test('recon props: one line per node with the layout, paint and type a rebuild matches', async () => {
  const fx = fresh();
  tokens();
  const card = await fx.frame({ name: 'Card', dir: 'V', gap: 12, pad: [16, 24], w: 320, fill: 'color/primary', stroke: '#e5e7eb', radius: 8 });
  const head = await fx.frame({ parent: card, name: 'Head', dir: 'H', justify: 'between', align: 'center', w: 'fill' });
  const title = await fx.text('Title', { parent: head, weight: 'Bold', size: 20, lineHeight: 28 });
  const badge = await fx.frame({ parent: card, name: 'Badge', abs: true, x: 280, y: 8, w: 24, h: 24, constraints: { horizontal: 'MAX', vertical: 'MIN' } });
  const lines = (await fx.recon({ nodeId: card.id, props: true })).tree.split('\n');
  assert.equal(lines[0], 'FRAME "Card" [' + card.id + '] 320x100 auto:V | pad 16,24 gap 12 size FIXED/HUG fill color/primary stroke #e5e7eb 1 radius 8');
  assert.equal(lines[1], '  FRAME "Head" [' + head.id + '] 100x100 auto:H | justify between align center size FILL/HUG');
  assert.equal(lines[2], '    TEXT "Title" [' + title.id + '] 20px | size HUG/HUG Inter Bold lh 28 color #000000 resize WIDTH_AND_HEIGHT');
  assert.equal(lines[3], '  FRAME "Badge" [' + badge.id + '] 24x24 | abs MAX/MIN');
  assert.ok(!(await fx.recon({ nodeId: card.id })).tree.includes(' | '), 'props stay off by default');
});

// ---- inventory

async function designSystem() {
  await fonts();
  const page = figma.currentPage;
  const set = buttonSet(page);
  const input = figma.createComponent();
  input.name = 'Input';
  input.layoutMode = 'VERTICAL';
  mkText(input, 'Label').componentPropertyReferences = { characters: input.addComponentProperty('Label', 'TEXT', 'Label') };
  mkText(input, 'Placeholder').componentPropertyReferences = { characters: input.addComponentProperty('Placeholder', 'TEXT', 'x') };
  // Library components: remote mains on another page, used by instances here.
  const lib = figma.createPage();
  lib.name = 'Remote';
  await figma.setCurrentPageAsync(lib);
  const avatar = figma.createComponent();
  avatar.name = 'Avatar';
  avatar.addComponentProperty('Initials', 'TEXT', 'AB');
  avatar.remote = true;
  const sm = figma.createComponent(), md = figma.createComponent();
  sm.name = 'Size=sm'; md.name = 'Size=md';
  const tag = figma.combineAsVariants([sm, md], lib);
  tag.name = 'Tag';
  [tag, sm, md].forEach((n) => { n.remote = true; });
  await figma.setCurrentPageAsync(page);
  const screen = mkFrame(page, 'Screen', 'VERTICAL', 375, 812);
  screen.appendChild(avatar.createInstance());
  screen.appendChild(avatar.createInstance());
  screen.appendChild(md.createInstance());
  const rows = [row(screen, 'One'), row(screen, 'Two'), row(screen, 'Three')];
  const odd = mkFrame(screen, 'Wide', 'HORIZONTAL', 640, 64);
  mkText(odd, 'x');
  const col = mkFrame(odd, 'Meta', 'VERTICAL');
  mkText(col, 'a'); mkText(col, 'b');
  // Styles and variables.
  const red = figma.createPaintStyle();
  red.name = 'Brand/Primary';
  red.paints = [solid('#2563eb')];
  const body = figma.createTextStyle();
  body.name = 'Body';
  Object.assign(body, { fontName: { family: 'Inter', style: 'Medium' }, fontSize: 16, lineHeight: { unit: 'PIXELS', value: 24 } });
  const shadow = figma.createEffectStyle();
  shadow.name = 'Shadow/md';
  shadow.effects = [{ type: 'DROP_SHADOW', color: { r: 0, g: 0, b: 0, a: 0.1 }, offset: { x: 0, y: 4 }, radius: 12, spread: 0, visible: true }];
  const tk = tokens();
  return { set, input, avatar, tag, rows, red, body, shadow, tk, screen };
}

const at = (n) => Math.round(n.width) + 'x' + Math.round(n.height);

test('inventory: sets with collapsed axes, components, library, styles, variables and patterns as text lines', async () => {
  const fx = fresh();
  const d = await designSystem();
  const out = await fx.inventory();
  const lines = out.text.split('\n').filter((l) => !l.startsWith('# use:'));
  const want = [
    'SET Button [' + d.set.id + '] Variant=Primary|Secondary; State=Default|Disabled props: Label:TEXT ' + at(d.set.children[0]),
    'COMP Input [' + d.input.id + '] props: Label:TEXT, Placeholder:TEXT ' + at(d.input),
    'LIB Avatar [' + d.avatar.id + '] key=k' + d.avatar.id + ' uses=2 props: Initials:TEXT',
    'LIB Tag [' + d.tag.id + '] key=k' + d.tag.id + ' uses=1 Size=sm|md',
    'PAINT Brand/Primary [' + d.red.id + '] #2563eb',
    'TEXTSTYLE Body [' + d.body.id + '] Inter Medium 16/24',
    'EFFECT Shadow/md [' + d.shadow.id + '] DROP_SHADOW 0,4 blur 12 #0000001a',
    'VARS Tokens [' + d.tk.col.id + '] modes: Light|Dark',
    '  blue/600 [' + d.tk.blue.id + '] #2563eb',
    '  color/primary [' + d.tk.primary.id + '] #2563eb =blue/600',
    '  space/4 [' + d.tk.space.id + '] 16',
    'PATTERN x3 FRAME:H[TEXT,FRAME:V[TEXT,TEXT]] ~320x64 ids: ' + d.rows.map((r) => r.id).join(', '),
  ];
  assert.deepEqual(lines, want);
  assert.equal(out.truncated, false);
  assert.equal(figma._stats.variantDefReads, 0, 'componentPropertyDefinitions read on a variant: Figma throws there');
  for (const v of d.set.children) assert.ok(!out.text.includes('[' + v.id + ']'), 'no per-variant ids');
});

test('inventory: a component taller than its content says where, and one line shows how to place an instance', async () => {
  const fx = fresh();
  await fonts();
  const field = figma.createComponent();
  field.name = 'Field';
  field.layoutMode = 'HORIZONTAL';
  field.resize(200, 100);
  field.layoutSizingVertical = 'FIXED';
  const box = mkFrame(field, 'Box', 'HORIZONTAL', 40, 20);
  assert.equal(box.parent, field);
  const text = (await fx.inventory({ fresh: true })).text;
  assert.match(text, /^COMP Field \[[\d:]+\] 200x100 loose: 100>20$/m);
  assert.match(text, /^# use: __fx\.instance\(id, \{Label: 'Save'\}, \{parent, w: 'fill'\}\)/m);
  field.layoutSizingVertical = 'HUG';
  assert.doesNotMatch((await fx.inventory({ fresh: true })).text, /loose: \d/);
});

test('inventory: survives a set whose variants throw on componentPropertyDefinitions', async () => {
  const fx = fresh();
  await fonts();
  const set = buttonSet(figma.currentPage);
  assert.throws(() => set.children[0].componentPropertyDefinitions, /Can only get definitions/);
  const out = await fx.inventory();
  assert.match(out.text, /^SET Button \[/);
});

test('inventory: cached in __batchState; fresh rescans; match filters; maxChars caps', async () => {
  const fx = fresh();
  const d = await designSystem();
  await fx.inventory();
  assert.ok(Array.isArray(window.__batchState.fxInventory.lines));
  const late = figma.createComponent();
  late.name = 'Late';
  assert.ok(!(await fx.inventory()).text.includes('COMP Late'), 'served from the cache');
  assert.ok((await fx.inventory({ fresh: true })).text.includes('COMP Late [' + late.id + ']'));

  const m = await fx.inventory({ match: 'button|primary' });
  assert.deepEqual(m.text.split('\n'), [
    'SET Button [' + d.set.id + '] Variant=Primary|Secondary; State=Default|Disabled props: Label:TEXT ' + at(d.set.children[0]),
    'PAINT Brand/Primary [' + d.red.id + '] #2563eb',
    'VARS Tokens [' + d.tk.col.id + '] modes: Light|Dark',
    '  color/primary [' + d.tk.primary.id + '] #2563eb =blue/600',
  ]);
  const capped = await fx.inventory({ maxChars: 120 });
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length <= 120);
  assert.ok(capped.total > capped.lines);
});

// ---- build helpers

test('frame: auto layout with padding shorthand, fill sizing in a parent, hug by default, fill bound to a matching variable', async () => {
  const fx = fresh();
  const tk = tokens();
  const screen = await fx.frame({ name: 'Screen', dir: 'V', w: 375, h: 812 });
  assert.equal(screen.layoutMode, 'VERTICAL');
  assert.equal(screen.width, 375);
  assert.deepEqual([screen.layoutSizingHorizontal, screen.layoutSizingVertical], ['FIXED', 'FIXED']);
  assert.deepEqual(screen.fills, [], 'no fill unless asked');
  const r = await fx.frame({ parent: screen.id, name: 'Row', dir: 'H', gap: 8, pad: [12, 16], align: 'center', justify: 'between', w: 'fill', fill: '#2563eb', radius: 6 });
  assert.equal(r.parent, screen);
  assert.deepEqual([r.itemSpacing, r.paddingTop, r.paddingRight, r.paddingBottom, r.paddingLeft], [8, 12, 16, 12, 16]);
  assert.deepEqual([r.counterAxisAlignItems, r.primaryAxisAlignItems, r.cornerRadius], ['CENTER', 'SPACE_BETWEEN', 6]);
  assert.deepEqual([r.layoutSizingHorizontal, r.layoutSizingVertical], ['FILL', 'HUG']);
  assert.equal(r.fills[0].boundVariables.color.id, tk.primary.id, 'the semantic alias wins over the primitive');
  const box = await fx.frame({ parent: r, name: 'Box', w: 24, h: 24 });
  assert.equal(box.layoutMode, 'NONE');
  const abs = await fx.frame({ parent: screen, name: 'Badge', abs: true, constraints: { horizontal: 'MAX', vertical: 'MIN' }, x: 300, y: 8 });
  assert.equal(abs.layoutPositioning, 'ABSOLUTE');
  assert.deepEqual([abs.x, abs.y, abs.constraints.horizontal], [300, 8, 'MAX']);
  await assert.rejects(fx.frame({ name: 'Bad', dir: 'V', w: 'stretchy' }), /sizing/);
  const al = await fx.autoLayout(box.id, { dir: 'H', pad: 4 });
  assert.deepEqual([al.layoutMode, al.paddingLeft, al.paddingTop], ['HORIZONTAL', 4, 4]);
});

test('options: an unknown key fails before anything is made, naming the helper and the nearest key', async () => {
  const fx = fresh();
  await fonts();
  const before = figma.currentPage.children.length;
  const takes = (h) => h + ' takes ' + fx.OPTS[h].keys.join(', ');
  await assert.rejects(fx.frame({ name: 'Card', width: 100 }),
    { message: 'unknown option width for frame; did you mean w? ' + takes('frame') + '; set any other property on the node it returns' });
  await assert.rejects(fx.frame({ height: 10 }), /unknown option height for frame; did you mean h\?/);
  await assert.rejects(fx.frame({ padding: 8 }), /did you mean pad\?/);
  await assert.rejects(fx.frame({ cornerRadius: 8 }), /did you mean radius\?/);
  await assert.rejects(fx.frame({ layoutMode: 'VERTICAL' }), (e) => e.message === 'unknown option layoutMode for frame; ' + takes('frame') + '; set any other property on the node it returns');
  await assert.rejects(fx.text('Hi', { fontSize: 14 }), /unknown option fontSize for text; did you mean size\?/);
  await assert.rejects(fx.text('Hi', { textAlign: 'center' }), /did you mean align\?/);
  await assert.rejects(fx.autoLayout(mkFrame(figma.currentPage, 'Host'), { spacing: 8, gap: 4 }), /unknown option spacing for autoLayout/);
  assert.equal(figma.currentPage.children.length, before + 1, 'only the host frame was made');
  const set = buttonSet(figma.currentPage);
  await assert.rejects(fx.instance(set.id, { Label: 'Go' }, { Parent: figma.currentPage }), /unknown option Parent for instance; did you mean parent\?/);
  await assert.rejects(fx.recon({ node: '1:2' }), { message: 'unknown option node for recon; did you mean nodeId? ' + takes('recon') });
  await assert.rejects(fx.audit(null, { max: 3 }), /unknown option max for audit; audit takes limit$/);
  await assert.rejects(fx.react(set, [{ on: 'click', do: 'back' }], { add: true }), /unknown option add for react/);
  await assert.rejects(fx.react(set, [{ on: 'click', do: { to: set.children[0], navigation: 'change' } }]), /unknown option navigation for react do; did you mean nav\?/);
  await assert.rejects(fx.react(set, [{ when: 'click', do: 'back' }]), /unknown option when for react entry; react entry takes on, do/);
  const miss = fx.findText(figma.currentPage, 'Button', { index: 1 });
  assert.match(miss.error, /unknown option index for findText; findText takes nth, instances, hidden/);
  assert.throws(() => { miss.characters = 'x'; }, /unknown option index/);
  const t = await fx.frame({ name: 'Ok', w: 10, h: 10, dir: 'V' });
  assert.deepEqual([t.width, t.layoutMode], [10, 'VERTICAL'], 'known keys still work, and frame passes its layout keys on');
});

test('text: loads its font, binds color by variable name, fills width, applies a text style', async () => {
  const fx = fresh();
  const tk = tokens();
  const body = figma.createTextStyle();
  body.name = 'Body';
  Object.assign(body, { fontName: { family: 'Inter', style: 'Medium' }, fontSize: 16, lineHeight: { unit: 'PIXELS', value: 24 } });
  const row = await fx.frame({ name: 'Row', dir: 'H', w: 320 });
  const t = await fx.text('Hello', { parent: row, weight: 'Bold', size: 18, color: 'color/primary', w: 'fill' });
  assert.deepEqual(t.fontName, { family: 'Inter', style: 'Bold' });
  assert.deepEqual([t.characters, t.name, t.fontSize], ['Hello', 'Hello', 18]);
  assert.equal(t.fills[0].boundVariables.color.id, tk.primary.id);
  assert.deepEqual([t.layoutSizingHorizontal, t.textAutoResize], ['FILL', 'HEIGHT']);
  const s = await fx.text('Styled', { parent: row, textStyle: 'Body', name: 'Caption' });
  assert.deepEqual([s.textStyleId, s.fontName.style, s.fontSize, s.name], [body.id, 'Medium', 16, 'Caption']);
  const fixed = await fx.text('Wrap me', { parent: row, w: 120 });
  assert.deepEqual([fixed.width, fixed.textAutoResize], [120, 'HEIGHT']);
  const heavy = await fx.text('700', { parent: row, weight: 700 });
  assert.deepEqual(heavy.fontName, { family: 'Inter', style: 'Bold' }, 'a CSS weight maps to its style name');
  assert.equal((await fx.text('600', { weight: '600' })).fontName.style, 'Semi Bold', "Inter spells it 'Semi Bold'");
  await assert.rejects(fx.text('x', { family: 'Missing' }), /font Missing Regular is not available/);
  await assert.rejects(fx.text('x', { textStyle: 'Nope' }), /no text style Nope/);
});

test('instance: by set id, name or key; variant props pick the variant, short property names map to keys', async () => {
  const fx = fresh();
  await fonts();
  const set = buttonSet(figma.currentPage);
  const screen = await fx.frame({ name: 'Screen', dir: 'V', w: 375 });
  const a = await fx.instance(set.id, { Variant: 'Secondary', Label: 'Go' }, { parent: screen, name: 'Submit', w: 'fill' });
  const main = await a.getMainComponentAsync();
  assert.equal(main.name, 'Variant=Secondary, State=Default');
  assert.equal(a.parent, screen);
  assert.equal(a.name, 'Submit');
  assert.equal(a.layoutSizingHorizontal, 'FILL');
  assert.equal(a.findOne((n) => n.type === 'TEXT').characters, 'Go');
  const b = await fx.instance('Button', { state: 'disabled' });
  assert.equal((await b.getMainComponentAsync()).name, 'Variant=Primary, State=Disabled');
  const key = 'a'.repeat(40);
  figma.importComponentSetByKeyAsync = async (k) => { if (k === key) return set; throw new Error('not published'); };
  figma.importComponentByKeyAsync = async () => { throw new Error('a set key'); };
  const c = await fx.instance(key, {});
  assert.equal((await c.getMainComponentAsync()).parent, set);
  await assert.rejects(fx.instance(set.id, { Colour: 'x' }), /unknown property Colour on Button; has Variant, State, Label/);
  await assert.rejects(fx.instance(set.id, { Variant: 'Ghost' }), /no variant of Button/);
  await assert.rejects(fx.instance('Nope', {}), /no component named Nope/);
  await assert.rejects(fx.instance(screen.id, {}), /not a component/);
});

test('instance: a variant id keeps that variant; props change only the axes they name', async () => {
  const fx = fresh();
  await fonts();
  const set = buttonSet(figma.currentPage);
  const secondaryDisabled = set.children.find((c) => c.name === 'Variant=Secondary, State=Disabled');
  const a = await fx.instance(secondaryDisabled.id, {});
  assert.equal((await a.getMainComponentAsync()).name, 'Variant=Secondary, State=Disabled');
  const b = await fx.instance(secondaryDisabled.id, { State: 'Default' });
  assert.equal((await b.getMainComponentAsync()).name, 'Variant=Secondary, State=Default');
});

test('instance: a TEXT property loads the font of the layers it drives first', async () => {
  const fx = fresh();
  await fonts();
  const set = buttonSet(figma.currentPage);
  figma._unloadFonts();
  const a = await fx.instance(set.id, { Label: 'Go' });
  assert.equal(a.findOne((n) => n.type === 'TEXT').characters, 'Go');
});

test('text: a style id that is not a text style is refused by name', async () => {
  const fx = fresh();
  const paint = figma.createPaintStyle();
  await assert.rejects(fx.text('x', { textStyle: paint.id }), new RegExp('no text style ' + paint.id));
});

test('inventory: an effect with no blur radius prints its type alone', async () => {
  const fx = fresh();
  const grain = figma.createEffectStyle();
  grain.name = 'Grain';
  grain.effects = [{ type: 'NOISE', noiseType: 'MONOTONE', noiseSize: 1, density: 0.5, visible: true, blendMode: 'NORMAL',
    color: { r: 0, g: 0, b: 0, a: 0.25 } }];
  const out = await fx.inventory({ match: 'Grain' });
  assert.equal(out.text, 'EFFECT Grain [' + grain.id + '] NOISE #00000040');
});

test('bindFill: variable when a value matches, else a matching paint style, else raw; ids and names too', async () => {
  const fx = fresh();
  const tk = tokens();
  const red = figma.createPaintStyle();
  red.name = 'Brand/Red';
  red.paints = [solid('#ff0000')];
  const f = figma.createFrame();
  assert.deepEqual(await fx.bindFill(f, '#2563EB'), { bound: 'variable', id: tk.primary.id });
  assert.equal(f.fills[0].boundVariables.color.id, tk.primary.id);
  assert.equal(fx.hex(f.fills[0].color), '#2563eb');
  assert.deepEqual(await fx.bindFill(f, '#f00'), { bound: 'style', id: red.id });
  assert.equal(f.fillStyleId, red.id);
  assert.deepEqual(await fx.bindFill(f, '#123456'), { bound: 'raw', id: null });
  assert.equal(fx.hex(f.fills[0].color), '#123456');
  assert.deepEqual(await fx.bindFill(f, tk.blue), { bound: 'variable', id: tk.blue.id });
  assert.deepEqual(await fx.bindFill(f.id, tk.blue.id, 'strokes'), { bound: 'variable', id: tk.blue.id });
  assert.equal(f.strokes[0].boundVariables.color.id, tk.blue.id);
  assert.deepEqual(await fx.bindFill(f, red.id, 'strokes'), { bound: 'style', id: red.id });
  assert.equal(f.strokeStyleId, red.id);
  assert.deepEqual(await fx.bindFill(f, 'Brand/Red'), { bound: 'style', id: red.id });
  const late = figma.variables.createVariable('color/late', tk.col, 'COLOR');
  late.setValueForMode('m1', { r: 1, g: 1, b: 0, a: 1 });
  assert.deepEqual(await fx.bindFill(f, '#ffff00'), { bound: 'variable', id: late.id }, 'a miss rescans before falling back to raw');
  await assert.rejects(fx.bindFill(f, 'color/nope'), /no color variable or paint style named color\/nope/);
});

// ---- audit

test('frame: a transparent stroke on an opaque fill takes the fill, as CSS paints the background under the border', async () => {
  const fx = fresh();
  const tk = tokens();
  const b = await fx.frame({ name: 'Button', dir: 'H', fill: 'color/primary', stroke: 'transparent', strokeWeight: 1 });
  assert.equal(b.strokes[0].boundVariables.color.id, tk.primary.id);
  assert.equal(b.strokeWeight, 1);
  await fx.bindFill(b, 'transparent');
  assert.deepEqual(b.fills, [], 'a transparent fill is no fill');
});

test('frame: a transparent stroke with no fill keeps its width in the layout and binds nothing', async () => {
  const fx = fresh();
  tokens();
  const tab = await fx.frame({ name: 'Tab', dir: 'H', stroke: 'transparent', strokeWeight: 2 });
  assert.deepEqual([tab.strokes.length, tab.strokes[0].opacity, tab.strokes[0].visible !== false, tab.strokeWeight], [1, 0, true, 2]);
  assert.ok(!(tab.strokes[0].boundVariables || {}).color, 'binding a paint resets its opacity to the variable\'s alpha');
  assert.equal((await fx.audit(tab.id)).text, '');
});

test('frame: gap, pad and radius take a number variable by name; an unknown name says so before it is set', async () => {
  const fx = fresh();
  const c = figma.variables.createVariableCollection('Numbers');
  const make = (name, value, scopes) => { const v = figma.variables.createVariable(name, c, 'FLOAT'); v.setValueForMode(c.modes[0].modeId, value); v.scopes = scopes; return v; };
  const sp = make('space/2', 8, ['GAP']), pill = make('radius/pill', 999, ['CORNER_RADIUS']);
  const f = await fx.frame({ name: 'Chip', dir: 'H', gap: 'space/2', pad: ['space/2', 12], radius: 'radius/pill' });
  assert.deepEqual([f.itemSpacing, f.paddingTop, f.paddingLeft, f.cornerRadius], [8, 8, 12, 999]);
  assert.equal(f.boundVariables.itemSpacing.id, sp.id);
  assert.equal(f.boundVariables.topLeftRadius.id, pill.id);
  await assert.rejects(fx.frame({ name: 'Bad', dir: 'H', gap: 'space/9' }), /no number variable named space\/9/);
});

test('place: abs in a parent without auto layout only positions the layer', async () => {
  const fx = fresh();
  const host = await fx.frame({ name: 'Cart', w: 40, h: 40 });
  const dot = await fx.frame({ parent: host, name: 'Dot', w: 8, h: 8, abs: true, x: 30, y: 2 });
  assert.deepEqual([dot.layoutPositioning, dot.x, dot.y], ['AUTO', 30, 2]);
});

test('audit: counts every structural problem with capped offending ids', async () => {
  const fx = fresh();
  await fonts();
  const tk = tokens();
  const page = figma.currentPage;
  const screen = mkFrame(page, 'Screen', 'VERTICAL', 400, 800);
  screen.layoutSizingHorizontal = 'FIXED';
  screen.fills = [solid('#2563eb')];
  const rows = [row(screen, 'One'), row(screen, 'Two'), row(screen, 'Three')];
  const box = mkFrame(screen, null, null, 50, 50);
  const rect = figma.createRectangle(); rect.name = 'Swatch'; box.appendChild(rect);
  const r2 = figma.createRectangle(); r2.name = 'Dot'; box.appendChild(r2);
  const group = figma.group([r2], box);
  const badge = mkFrame(screen, 'Badge');
  badge.layoutPositioning = 'ABSOLUTE';
  const none = mkText(screen, 'Clipped');
  none.textAutoResize = 'NONE';
  const wide = mkText(screen, 'Too wide');
  wide.resize(500, 20);
  const card = figma.createComponent();
  card.name = 'Card';
  const cardText = mkText(card, 'Card title');
  const chip = figma.createComponent();
  chip.name = 'Chip';
  chip.layoutMode = 'HORIZONTAL';
  mkText(chip, 'Chip label');
  chip.addComponentProperty('Label', 'TEXT', 'Chip');
  screen.appendChild(chip.createInstance());

  const a = await fx.audit(page.id, { limit: 2 });
  assert.equal(a.root, page.id);
  assert.deepEqual(a.counts, {
    rawRepeats: 3, fixedInFlow: 1, absDefaultConstraints: 3, groups: 1,
    defaultNames: 2, unboundPaints: 1, textFixedInAutoLayout: 1, textOverflow: 1, componentsWithoutAutoLayout: 1, unlinkedProps: 1,
    danglingReactions: 0, lostHover: 0, overlayNotFullSize: 0, clippedContent: 0,
  });
  assert.deepEqual(a.shares, { instanceRatio: 0.1, autoLayoutShare: 0.8 });
  assert.deepEqual(a.ids.rawRepeats, [rows[0].id, rows[1].id]);
  assert.deepEqual(a.ids.fixedInFlow, [box.id]);
  assert.deepEqual(a.ids.absDefaultConstraints, [badge.id, group.id]);
  assert.deepEqual(a.ids.groups, [group.id]);
  assert.deepEqual(a.ids.defaultNames, [box.id, group.id]);
  assert.deepEqual(a.ids.unboundPaints, [screen.id]);
  assert.deepEqual(a.ids.textFixedInAutoLayout, [none.id]);
  assert.deepEqual(a.ids.textOverflow, [wide.id]);
  assert.deepEqual(a.ids.componentsWithoutAutoLayout, [card.id]);
  assert.deepEqual(a.ids.unlinkedProps, [chip.id + ':Label']);
  assert.ok(cardText);
  assert.ok(!('instanceRatio' in a.ids));
  const lines = a.text.split('\n');
  assert.equal(lines.length, 10, 'one line per nonzero count');
  assert.equal(lines[0], 'rawRepeats 3 [' + rows[0].id + ',' + rows[1].id + ',...] -> make one component, replace the copies with instances');
  assert.ok(lines.includes('groups 1 [' + group.id + '] -> replace the group with an auto-layout frame'), a.text);
});

test('audit: a clean component-built screen has no problems', async () => {
  const fx = fresh();
  await fonts();
  const tk = tokens();
  const chip = await fx.frame({ component: true, name: 'Chip', dir: 'H', pad: 4 });
  const label = await fx.text('Chip', { parent: chip, name: 'Label' });
  label.componentPropertyReferences = { characters: chip.addComponentProperty('Label', 'TEXT', 'Chip') };
  const screen = await fx.frame({ name: 'Screen', dir: 'V', w: 375, fill: '#2563eb' });
  for (const s of ['One', 'Two', 'Three']) await fx.instance(chip.id, { Label: s }, { parent: screen });
  const a = await fx.audit(screen.id);
  for (const k of Object.keys(a.counts)) assert.equal(a.counts[k], 0, k + ': ' + JSON.stringify(a.ids[k]));
  assert.deepEqual(a.shares, { instanceRatio: 0.75, autoLayoutShare: 1 });
  assert.deepEqual(a.ids, {});
  assert.equal(a.text, '');
  assert.ok(tk);
});

test('audit: a fixed frame with nothing in it is a shape, not a layout that should grow', async () => {
  const fx = fresh();
  const toggle = await fx.frame({ component: true, name: 'Toggle', dir: 'H', pad: 2 });
  await fx.frame({ parent: toggle, name: 'Knob', w: 20, h: 20 });
  assert.equal((await fx.audit(toggle.id)).counts.fixedInFlow, 0);
});

test('audit: a component the helpers made is checked with the screen that uses it, wherever it lives', async () => {
  const fx = fresh();
  await fonts();
  const row = await fx.frame({ component: true, name: 'Row', dir: 'H', pad: 4 });
  const col = await fx.frame({ parent: row, name: 'Text', dir: 'V' });
  const unused = await fx.frame({ component: true, name: 'Unused', dir: 'H' });
  await fx.frame({ parent: unused, name: 'Text', dir: 'V' });
  const theirs = figma.createComponent();
  theirs.name = 'Theirs';
  theirs.layoutMode = 'HORIZONTAL';
  const old = figma.createFrame();
  old.name = 'Frame 1';
  theirs.appendChild(old);
  const screen = await fx.frame({ name: 'Screen', dir: 'V', w: 375 });
  await fx.instance(row.id, {}, { parent: screen });
  await fx.instance(theirs.id, {}, { parent: screen });
  assert.deepEqual((await fx.audit(screen.id)).ids.defaultNames, [col.id], "not a component nothing here uses, nor one that was in the file");
});

test('audit: a broken instance sublayer is skipped and listed', async () => {
  const fx = fresh();
  await fonts();
  const chip = await fx.frame({ component: true, name: 'Chip', dir: 'H', pad: 4 });
  const label = await fx.text('Chip', { parent: chip, name: 'Label' });
  label.componentPropertyReferences = { characters: chip.addComponentProperty('Label', 'TEXT', 'Chip') };
  const screen = await fx.frame({ name: 'Screen', dir: 'V', w: 375 });
  const one = await fx.instance(chip.id, { Label: 'One' }, { parent: screen });
  await fx.instance(chip.id, { Label: 'Two' }, { parent: screen });
  const broken = one.children[0];
  broken._raw._broken = true;
  const a = await fx.audit(screen.id);
  assert.deepEqual(a.unreadable, [broken.id]);
  assert.match(a.text, /skipped 1 instance sublayer Figma lists but cannot read/);
});

test('audit: an auto-layout frame that clips its own content past its edge', async () => {
  const fx = fresh();
  const list = mkFrame(figma.currentPage, 'Covers', 'VERTICAL', 400, 160);
  list.clipsContent = true;
  for (let i = 0; i < 3; i++) { const c = mkFrame(list, 'Section ' + i, 'VERTICAL', 400, 300); c.y = i * 300; }
  const fits = mkFrame(figma.currentPage, 'Fits', 'VERTICAL', 400, 400);
  fits.clipsContent = true;
  mkFrame(fits, 'Card', 'VERTICAL', 400, 300);
  const a = await fx.audit(null);
  assert.deepEqual(a.ids.clippedContent, [list.id]);
  assert.match(a.text, /clippedContent 1 .*resize\(\) sets/);
});

test('recon and audit load a page other than the current one before reading it', async () => {
  const fx = fresh();
  const other = figma.createPage();
  other.name = 'Other';
  await figma.setCurrentPageAsync(other);
  mkFrame(other, 'Screen', 'VERTICAL', 375, 812);
  await figma.setCurrentPageAsync(figma.root.children[0]);
  assert.ok(!other._raw._loaded);
  assert.match((await fx.recon({ nodeId: other.id })).tree, /FRAME "Screen"/);
  assert.ok(other._raw._loaded);
  other._raw._loaded = false;
  assert.equal((await fx.audit(other.id)).nodes, 1);
  assert.ok(other._raw._loaded);
});

test('measure: the counts tests/eval/lib.js quality() is built on', async () => {
  const fx = fresh();
  await fonts();
  const screen = mkFrame(figma.currentPage, 'Screen', 'VERTICAL', 400, 800);
  row(screen, 'One');
  const stack = mkFrame(screen, 'Stack', null, 50, 50);
  mkText(stack, 'a'); mkText(stack, 'b');
  const m = fx.measure(figma.currentPage.findAll());
  assert.deepEqual([m.containers.length, m.auto.length, m.stacks.length, m.flow.length, m.fixedFlow.length,
    m.instances.length, m.rawFrames.length, m.defaultNamed.length], [4, 3, 1, 6, 1, 0, 4, 0]);
});

// ---- prototyping

// A Toggle set, State=Default|Hover, with hover on Default as an interactive component.
async function hoverSet(fx, parent) {
  const def = figma.createComponent(); def.name = 'State=Default';
  const hov = figma.createComponent(); hov.name = 'State=Hover';
  const set = figma.combineAsVariants([def, hov], parent);
  set.name = 'Toggle';
  await fx.react(def, [{ on: 'hover', do: { to: hov, nav: 'change' } }]);
  return { set, def, hov };
}

test('react: triggers and actions map to Plugin API reactions with default transitions', async () => {
  const fx = fresh();
  const page = figma.currentPage;
  const a = mkFrame(page, 'A', null, 400, 300), b = mkFrame(page, 'B', null, 400, 300);
  const btn = mkFrame(a, 'Button', null, 80, 32);
  assert.equal(await fx.react(btn.id, [
    { on: 'click', do: { to: b } },
    { on: 'hover', do: { to: b.id, nav: 'overlay', anim: 'dissolve', ms: 150 } },
    { on: { key: 27 }, do: 'back' },
    { on: { after: 800 }, do: 'close' },
    { on: 'press', do: { to: b, nav: 'swap', anim: 'push-right' } },
  ]), btn);
  const rs = btn.reactions;
  assert.deepEqual(rs.map((r) => r.trigger), [
    { type: 'ON_CLICK' }, { type: 'ON_HOVER' }, { type: 'ON_KEY_DOWN', device: 'KEYBOARD', keyCodes: [27] },
    { type: 'AFTER_TIMEOUT', timeout: 800 }, { type: 'ON_PRESS' },
  ]);
  const act = rs.map((r) => r.actions[0]);
  assert.deepEqual(act[0], { type: 'NODE', destinationId: b.id, navigation: 'NAVIGATE', preserveScrollPosition: false,
    transition: { type: 'SMART_ANIMATE', easing: { type: 'EASE_IN_AND_OUT' }, duration: 0.3 } });
  assert.equal(act[1].navigation, 'OVERLAY');
  assert.deepEqual(act[1].transition, { type: 'DISSOLVE', easing: { type: 'EASE_OUT' }, duration: 0.15 });
  assert.equal(act[1].resetScrollPosition, true);
  assert.deepEqual(act[2], { type: 'BACK' });
  assert.deepEqual(act[3], { type: 'CLOSE' });
  assert.equal(act[4].navigation, 'SWAP');
  assert.equal(act[4].transition.type, 'PUSH');
  assert.equal(act[4].transition.direction, 'RIGHT');
});

test('react: replaces reactions unless append, which swaps only the triggers it names', async () => {
  const fx = fresh();
  const page = figma.currentPage;
  const a = mkFrame(page, 'A'), b = mkFrame(page, 'B'), c = mkFrame(page, 'C');
  await fx.react(a, [{ on: 'click', do: { to: b } }, { on: 'hover', do: { to: b, nav: 'overlay' } }]);
  await fx.react(a, [{ on: 'click', do: { to: c } }], { append: true });
  assert.deepEqual(a.reactions.map((r) => r.trigger.type + '>' + r.actions[0].destinationId), ['ON_HOVER>' + b.id, 'ON_CLICK>' + c.id]);
  await fx.react(a, [{ on: { key: 27 }, do: 'close' }]);
  assert.deepEqual(a.reactions.map((r) => r.trigger.type), ['ON_KEY_DOWN']);
});

test('react: refuses an unknown trigger, a missing destination and CHANGE_TO to a non-variant', async () => {
  const fx = fresh();
  const page = figma.currentPage;
  const a = mkFrame(page, 'A'), b = mkFrame(page, 'B');
  await assert.rejects(fx.react(a, [{ on: 'drag', do: 'back' }]), /unknown trigger/);
  await assert.rejects(fx.react(a, [{ on: 'click', do: { to: '9:999' } }]), /not found/);
  const other = figma.createPage(), far = mkFrame(other, 'Far');
  await assert.rejects(fx.react(a, [{ on: 'click', do: { to: far } }]), /rejected/, 'a destination on another page');
  await assert.rejects(fx.react(a, [{ on: 'click', do: { to: b, nav: 'change' } }]), /CHANGE_TO needs a variant/);
  await assert.rejects(fx.react(a, [{ on: 'click', do: { to: b, nav: 'teleport' } }]), /unknown nav/);
  const { def, hov } = await hoverSet(fx, page);
  assert.deepEqual(def.reactions[0].actions[0], { type: 'NODE', destinationId: hov.id, navigation: 'CHANGE_TO', transition: null,
    preserveScrollPosition: false });
});

test('overlayFrame: base-sized, see-through, items in place over a scrim that closes, Esc closes', async () => {
  const fx = fresh();
  const page = figma.currentPage;
  const base = mkFrame(page, 'Home', null, 1440, 900);
  base.x = 100; base.y = 50;
  const panel = mkFrame(page, 'Menu', null, 240, 320);
  const old = mkFrame(page, 'Menu overlay');
  const f = await fx.overlayFrame({ base: base.id, name: 'Menu overlay', items: [{ node: panel, x: 1180, y: 64 }] });
  assert.ok(old.removed);
  assert.deepEqual([f.name, f.parent, f.width, f.height, f.x, f.y, f.fills.length, f.clipsContent],
    ['Menu overlay', page, 1440, 900, 100, 50 + 900 + 200, 0, false]);
  assert.deepEqual(f.children.map((c) => c.name), ['Scrim', 'Menu']);
  const scrim = f.children[0];
  assert.deepEqual([scrim.width, scrim.height, scrim.fills.length, scrim.constraints.horizontal], [1440, 900, 0, 'STRETCH']);
  assert.deepEqual(scrim.reactions.map((r) => [r.trigger.type, r.actions[0].type]), [['ON_CLICK', 'CLOSE']]);
  assert.deepEqual([panel.x, panel.y], [1180, 64]);
  assert.deepEqual(f.reactions.map((r) => [r.trigger, r.actions[0].type]),
    [[{ type: 'ON_KEY_DOWN', device: 'KEYBOARD', keyCodes: [27] }, 'CLOSE']]);
  const bare = await fx.overlayFrame({ base, name: 'Toast', items: [mkFrame(page, 'T')], scrim: false });
  assert.deepEqual(bare.children.map((c) => c.name), ['T']);
});

test('flow: adds or renames a page flow starting point, one per frame and name', async () => {
  const fx = fresh();
  const page = figma.currentPage;
  const a = mkFrame(page, 'A'), b = mkFrame(page, 'B');
  await fx.flow(page, a, 'Main');
  await fx.flow(page.id, b.id, 'Settings');
  assert.deepEqual(await fx.flow(page, a, 'Onboarding'), [{ nodeId: b.id, name: 'Settings' }, { nodeId: a.id, name: 'Onboarding' }]);
  assert.deepEqual(page.flowStartingPoints, [{ nodeId: b.id, name: 'Settings' }, { nodeId: a.id, name: 'Onboarding' }]);
});

test('audit: dangling destinations, instances whose own reactions dropped the hover, small overlays', async () => {
  const fx = fresh();
  const page = figma.currentPage;
  const { def } = await hoverSet(fx, page);
  const home = mkFrame(page, 'Home', null, 1440, 900), next = mkFrame(page, 'Next', null, 1440, 900);
  const gone = mkFrame(page, 'Gone');
  const link = mkFrame(home, 'Link'), dropped = mkFrame(home, 'Dropped');
  await fx.react(link, [{ on: 'click', do: { to: gone } }]);
  await fx.react(dropped, [{ on: 'click', do: { to: gone } }]);
  page.flowStartingPoints = [{ nodeId: gone.id, name: 'Gone' }];
  gone.remove();
  assert.deepEqual([dropped.reactions, page.flowStartingPoints], [[], []], 'Figma drops links to a removed node');
  // A stale reaction written some other way, which the Plugin API itself never leaves.
  link._raw._reactions = [{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'NODE', destinationId: gone.id, navigation: 'NAVIGATE' }] }];
  const kept = def.createInstance(); home.appendChild(kept);
  const lost = def.createInstance(); home.appendChild(lost);
  await fx.react(lost, [{ on: 'click', do: { to: next } }]);
  const emptied = def.createInstance(); home.appendChild(emptied);
  await emptied.setReactionsAsync([]);
  const fixed = def.createInstance(); home.appendChild(fixed);
  await fx.react(fixed, [{ on: 'click', do: { to: next } }, { on: 'hover', do: { to: def.parent.children[1], nav: 'change' } }]);
  const small = mkFrame(page, 'Small menu', null, 240, 320);
  const full = await fx.overlayFrame({ base: home, name: 'Full menu', items: [] });
  const opener = mkFrame(home, 'Opener');
  await fx.react(opener, [{ on: 'click', do: { to: small, nav: 'overlay' } }, { on: 'hover', do: { to: full, nav: 'overlay' } }]);
  const a = await fx.audit(page.id);
  assert.deepEqual([a.counts.danglingReactions, a.counts.lostHover, a.counts.overlayNotFullSize], [1, 2, 1]);
  assert.deepEqual(a.ids.danglingReactions, [link.id]);
  assert.deepEqual(a.ids.lostHover, [lost.id, emptied.id]);
  assert.deepEqual(a.ids.overlayNotFullSize, [opener.id]);
});

// ---- presence and stale (figma_run.py --ns)

async function run(fx, ns, v) { const refused = fx.stale(ns); return refused || fx.presence(ns, await v); }

test('presence: notes a write under another worker\'s frame and a component it already made', async () => {
  const fx = fresh();
  const a = mkFrame(figma.currentPage, 'A'), b = mkFrame(figma.currentPage, 'B');
  assert.deepEqual(await run(fx, 'a_', { rootId: a.id, createdNodeIds: [] }), { rootId: a.id, createdNodeIds: [] });
  const mine = mkFrame(b, 'Row');
  const ok = await run(fx, 'b_', { rootId: b.id, createdNodeIds: [mine.id] });
  assert.ok(!('fxNote' in ok), 'disjoint writes get no note');
  const stray = mkFrame(a, 'Stray');
  const crossed = await run(fx, 'b_', { rootId: b.id, createdNodeIds: [stray.id] });
  assert.match(crossed.fxNote, new RegExp("another worker's frame: " + stray.id + ' \\(in ' + a.id + ', a_\\)'));
  assert.deepEqual(crossed.createdNodeIds, [stray.id], 'the value is kept');

  const c1 = figma.createComponent(); c1.name = 'Chip'; a.appendChild(c1);
  await run(fx, 'a_', { rootId: a.id, createdNodeIds: [c1.id] });
  const c2 = figma.createComponent(); c2.name = 'Chip'; b.appendChild(c2);
  const dup = await run(fx, 'b_', { rootId: b.id, createdNodeIds: [c2.id] });
  assert.match(dup.fxNote, new RegExp('already made Chip \\(a_ made ' + c1.id + '\\)'));
  assert.equal(await run(fx, 'b_', 'plain'), 'plain', 'a value without ids passes through');
});

test('presence: a lapsed claim no longer counts', async () => {
  const fx = fresh();
  const a = mkFrame(figma.currentPage, 'A');
  await run(fx, 'a_', { rootId: a.id });
  window.__fxPresence.claims[a.id].ts -= 600001;
  const stray = mkFrame(a, 'Stray');
  assert.ok(!('fxNote' in await run(fx, 'b_', { createdNodeIds: [stray.id] })));
});

test('stale: a collaborator\'s edit in a claimed frame refuses the next eval once', async () => {
  const fx = fresh();
  const a = mkFrame(figma.currentPage, 'A'), other = mkFrame(figma.currentPage, 'Other');
  const row = mkFrame(a, 'Row');
  await run(fx, 'a_', { rootId: a.id });
  figma._nodeChange([{ node: other }, { node: row, origin: 'LOCAL' }]);
  assert.equal(fx.stale('a_'), null, 'edits outside the frame, and this client\'s own, pass');
  figma._nodeChange([{ node: row }]);
  const r = fx.stale('a_');
  assert.deepEqual([r.applied, r.reason, r.changed], [false, 'stale', [row.id]]);
  assert.equal(fx.stale('a_'), null, 'the re-read goes through');
  assert.equal(fx.stale('b_'), null, 'a worker without a claim is never refused');
});

test('stale: keeps watching after the current page changes', async () => {
  const fx = fresh();
  const p2 = figma.createPage();
  await figma.setCurrentPageAsync(p2);
  const a = mkFrame(p2, 'A');
  await run(fx, 'a_', { rootId: a.id });
  figma._nodeChange([{ node: a }]);
  assert.equal(fx.stale('a_').reason, 'stale');
});

test('icon: an SVG as one auto-layout layer that keeps where its paths draw, clean in audit', async () => {
  const fx = fresh();
  const host = mkFrame(figma.currentPage, 'Icons', 'HORIZONTAL');
  const bell = await fx.icon('<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="#111" stroke-width="1.5">' +
    '<path d="M5 8a5 5 0 0 1 10 0"/><path d="M8.5 16.5a1.5 1.5 0 0 0 3 0"/></svg>', { parent: host.id, name: 'Icon/Bell', component: true });
  assert.equal(bell.type, 'COMPONENT');
  assert.equal(bell.name, 'Icon/Bell');
  assert.equal(bell.parent.id, host.id);
  assert.deepEqual([bell.width, bell.height, bell.layoutMode], [20, 20, 'HORIZONTAL']);
  assert.equal(bell.children.length, 1, 'paths sharing a paint flatten into one vector');
  const v = bell.children[0];
  assert.deepEqual([v.type, v.strokes.length, v.strokeWeight, v.fills.length], ['VECTOR', 1, 1.5, 0]);
  assert.deepEqual([bell.paddingTop, bell.paddingRight, bell.paddingBottom, bell.paddingLeft], [2, 7, 1, 3]);
  assert.deepEqual(bell.fills, []);
  assert.equal((await fx.audit(bell.id)).text, '');
  const plain = await fx.icon('<svg width="20" height="20" fill="none" stroke="#111"><path d="M10 4v12"/></svg>', { parent: host.id, name: 'Plus' });
  assert.deepEqual([plain.primaryAxisSizingMode, plain.counterAxisSizingMode], ['AUTO', 'AUTO'], 'one vector hugs, so it is not fixed in flow');
  assert.equal((await fx.audit(host.id)).text, '');

  const mixed = await fx.icon('<svg width="20" height="20"><circle fill="#111"/><path stroke="#111" fill="none"/></svg>');
  assert.equal(mixed.type, 'FRAME');
  assert.equal(mixed.layoutMode, 'HORIZONTAL');
  assert.deepEqual(mixed.children.map((c) => [c.layoutPositioning, c.x, c.y, c.constraints.horizontal]),
    [['ABSOLUTE', 3, 2, 'SCALE'], ['ABSOLUTE', 3, 11, 'SCALE']], 'paths with different paints stay apart, pinned where they draw');
  assert.equal((await fx.audit(mixed.id)).text, '');
});

test('frame and autoLayout bind gap, padding and radius to the FLOAT variable holding the value', async () => {
  const fx = fresh();
  const { col, space } = tokens();
  const gap16 = figma.variables.createVariable('gap/md', col, 'FLOAT');
  gap16.setValueForMode('m1', 16);
  gap16.scopes = ['GAP'];
  const radius = figma.variables.createVariable('radius/md', col, 'FLOAT');
  radius.setValueForMode('m1', 10);
  radius.scopes = ['CORNER_RADIUS'];
  const f = await fx.frame({ name: 'Card', dir: 'V', gap: 16, pad: 16, radius: 10 });
  const bound = (k) => (f.boundVariables[k] || {}).id;
  assert.equal(bound('itemSpacing'), gap16.id, 'a GAP-scoped variable wins over an all-scopes one');
  for (const k of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) assert.equal(bound(k), gap16.id, k);
  for (const k of ['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius']) assert.equal(bound(k), radius.id, k);
  assert.equal(f.itemSpacing, 16);
  await fx.autoLayout(f, { gap: 13 });
  assert.equal(f.itemSpacing, 13);
  assert.equal(bound('itemSpacing'), undefined, 'a value no variable holds drops the stale binding');
  assert.equal(bound('paddingTop'), gap16.id, 'fields the call leaves out keep theirs');
  space.scopes = ['CORNER_RADIUS'];
  const g = await fx.frame({ name: 'Plain', dir: 'H', gap: 24, radius: 3 });
  assert.equal(g.boundVariables.itemSpacing, undefined);
  assert.equal(g.boundVariables.topLeftRadius, undefined);
  assert.equal(g.cornerRadius, 3);
});

test('icon: set gathers glyphs as Name variants of one auto-layout set, found again by name', async () => {
  const fx = fresh();
  const svg = (d) => '<svg width="20" height="20" fill="none" stroke="#111"><path d="' + d + '"/></svg>';
  const plus = await fx.icon(svg('M10 4v12'), { set: 'Icon', name: 'plus' });
  const set = plus.parent;
  assert.deepEqual([plus.type, plus.name, set.type, set.name], ['COMPONENT', 'Name=plus', 'COMPONENT_SET', 'Icon']);
  const search = await fx.icon(svg('M4 4h8'), { set: 'Icon', name: 'search' });
  assert.equal(search.parent.id, set.id, 'the second glyph joins the same set');
  assert.deepEqual(set.children.map((c) => c.name), ['Name=plus', 'Name=search']);
  assert.equal(set.layoutMode !== 'NONE' && !!set.layoutMode, true, 'the set has auto layout');
  assert.deepEqual([set.layoutSizingHorizontal || set.primaryAxisSizingMode, set.layoutSizingVertical || set.counterAxisSizingMode].map((m) => m === 'HUG' || m === 'AUTO'), [true, true]);
  const again = await fx.icon(svg('M1 1h1'), { set: 'Icon', name: 'plus' });
  assert.equal(again.id, plus.id, 'an existing name returns that variant');
  assert.equal(set.children.length, 2);
  assert.equal(figma.currentPage.findAll((n) => n.type === 'COMPONENT_SET').length, 1);
});

test('linkCopies: the best copy becomes the master in place, same-shape copies become instances that keep their differences', async () => {
  const fx = fresh();
  await fonts();
  const list = mkFrame(figma.currentPage, 'List', 'VERTICAL');
  const rows = [['Priya Raman', 'Active', '#16a34a'], ['Marco Diaz', 'Trial', '#d97706'], ['Lena Ortiz', 'Invited', '#64748b']].map(([who, st, color]) => {
    const r = mkFrame(list, 'Row', 'HORIZONTAL', 480, 100);
    mkText(r, who, 'Name');
    const s = mkFrame(r, 'Status', 'HORIZONTAL');
    s.fills = [solid(color)];
    mkText(s, st, 'Label');
    return r;
  });
  rows[2].children[1].visible = false;
  const odd = mkFrame(list, 'Row', 'HORIZONTAL', 480, 100);
  mkText(odd, 'Jonah Bell', 'Name');
  const ids = rows.map((r) => r.id).concat([odd.id]);
  const out = await fx.linkCopies(ids, { master: rows[0].id, name: 'List item' });

  const master = await figma.getNodeByIdAsync(out.master);
  assert.equal(master.type, 'COMPONENT');
  assert.equal(master.name, 'List item');
  assert.equal(list.children.indexOf(master), 0, 'the master stays where its copy was');
  assert.deepEqual([master.width, master.height], [480, 100], 'nothing the task did not ask for is fixed');
  assert.deepEqual(Object.keys(out.props), ['Name', 'Label'], 'a TEXT property for each text that differs between copies');

  assert.deepEqual(out.linked.map((l) => l.copy), [rows[1].id, rows[2].id]);
  const insts = await Promise.all(out.linked.map((l) => figma.getNodeByIdAsync(l.instance)));
  assert.deepEqual(insts.map((i) => [i.type, i.name, list.children.indexOf(i), i.width, i.height]),
    [['INSTANCE', 'Row', 1, 480, 100], ['INSTANCE', 'Row', 2, 480, 100]], 'each keeps its copy\'s place, size and name');
  assert.deepEqual(insts.map((i) => i.children[0].characters), ['Marco Diaz', 'Lena Ortiz']);
  assert.deepEqual(insts.map((i) => i.children[1].children[0].characters), ['Trial', 'Invited']);
  assert.notDeepEqual(insts[0].children[1].fills[0].color, master.children[1].fills[0].color, 'a differing fill is an override');
  assert.deepEqual(insts.map((i) => i.children[1].visible), [true, false], 'visibility carries over');
  assert.ok(rows.slice(1).every((r) => r.removed), 'the swapped copies are gone');

  assert.deepEqual(out.raw, [{ id: odd.id, reason: 'shape differs: FRAME:H[TEXT] vs FRAME:H[TEXT,FRAME:H[TEXT]]' }]);
  assert.equal(list.children.indexOf(odd), 3, 'a copy of another shape is left as it is');
});

test('linkCopies: a text inside a nested instance is overridden on the instance, not given a property', async () => {
  const fx = fresh();
  await fonts();
  const badge = figma.createComponent();
  badge.name = 'Badge';
  mkText(badge, 'Badge', 'Label');
  const list = mkFrame(figma.currentPage, 'List', 'VERTICAL');
  const rows = ['Active', 'Trial'].map((st) => {
    const r = mkFrame(list, 'Row', 'HORIZONTAL');
    mkText(r, 'Name ' + st, 'Name');
    const b = badge.createInstance();
    r.appendChild(b);
    b.children[0].characters = st;
    return r;
  });
  const out = await fx.linkCopies(rows.map((r) => r.id));
  assert.deepEqual(Object.keys(out.props), ['Name'], 'only the row\'s own text becomes a property');
  const inst = await figma.getNodeByIdAsync(out.linked[0].instance);
  assert.deepEqual([inst.children[0].characters, inst.children[1].children[0].characters], ['Name Trial', 'Trial']);
});

test('stub: 3D transforms take the shapes the live API validates', () => {
  const figma = global.figma = createFigma();
  const frame = figma.createFrame(), rect = figma.createRectangle();
  frame.appendChild(rect);
  assert.deepEqual([rect.transform3d, frame.scene3d, 'scene3d' in rect], [{ type: 'NONE' }, null, false]);
  assert.deepEqual(rect.transformOrigin, { x: { unit: 'PERCENT', value: 50 }, y: { unit: 'PERCENT', value: 50 } });
  rect.transform3d = { type: 'FIXED_ORDER', translateZ: 0, rotateX: 10, rotateY: 0, rotateZ: 0 };
  assert.deepEqual(rect.transform3d, { type: 'FIXED_ORDER', translateZ: 0, rotateX: 10, rotateY: 0, rotateZ: 0, backfaceVisible: true, visible: true });
  assert.equal(rect.rotation, 0);
  frame.scene3d = { perspective: 500, preserve3d: false };
  assert.deepEqual(frame.scene3d, { perspective: 500, preserve3d: false, visible: true });
  assert.throws(() => { rect.transform3d = { rotateX: 10 }; }, /Expected \.type to be one of the following: NONE, FIXED_ORDER/);
  assert.throws(() => { rect.transform3d = { type: 'FIXED_ORDER', rotateX: 10 }; }, /Required value missing at \.translateZ/);
  assert.throws(() => { rect.transform3d = { type: 'FIXED_ORDER', translateZ: 0, rotateX: 0, rotateY: 0, rotateZ: 0, depth: 1 }; }, /Unrecognized key: "depth"/);
  assert.throws(() => { frame.scene3d = { perspective: 500 }; }, /Required value missing at \.preserve3d/);
  assert.throws(() => { rect.transformOrigin = { x: 0, y: 0 }; }, /Expected object, received number at \.x/);
});

test('code layers and specs: recon tags them, inventory lists them, audit skips them', async () => {
  const fx = fresh();
  const code = figma._createCode('CODE_INSTANCE');
  code.name = 'Checkout';
  Object.assign(code, { width: 1440, height: 900 });
  const spec = figma._createCode('SPEC_BLOCK');
  spec.name = 'Notes';
  const box = mkFrame(figma.currentPage, 'Board', 'VERTICAL');
  const inner = figma._createCode('CODE_INSTANCE');
  inner.name = 'Widget';
  box.appendChild(inner);
  const tree = (await fx.recon()).tree.split('\n');
  assert.ok(tree.includes('  CODE_INSTANCE "Checkout" [' + code.id + '] 1440x900 code layer'), tree.join('\n'));
  assert.ok(tree.includes('  SPEC_BLOCK "Notes" [' + spec.id + '] 100x100 spec'), tree.join('\n'));
  const props = (await fx.recon({ nodeId: code.id, props: true })).tree;
  assert.equal(props, 'CODE_INSTANCE "Checkout" [' + code.id + '] 1440x900 code layer');
  const inv = (await fx.inventory({ fresh: true })).text.split('\n');
  assert.deepEqual(inv.filter((l) => /^(CODE|SPEC) /.test(l)), [
    'CODE Checkout [' + code.id + '] 1440x900',
    'SPEC Notes [' + spec.id + '] 100x100',
    'CODE Widget [' + inner.id + '] 100x100',
  ]);
  assert.equal((await fx.audit(code.id)).text, '');
  assert.throws(() => figma.currentPage.findAllWithCriteria({ types: ['CODE_INSTANCE'] }), /Invalid option/);
});
