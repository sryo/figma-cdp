// Offline tests for figma_code.js (window.__fxCode) against a fake of the Figma page it drives:
// the markup it reads (the code editor dialog, its Files tab and tree, the CodeMirror view, the
// Extract designs menu, the Code tool and the canvas) and a figma global with a page, selection
// and viewport. The fake copies the attributes the live page had on 2026-11-18; when Figma changes
// them, the live helpers fail with the control they waited for, and this fake moves with them.
//
//   node --test tests/code_test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'figma_code.js'), 'utf8');
// The version figma_code.js stamps and its hash at that version; bump V with every edit.
const PIN = { v: 9, sha: 'f8795c1fe695bf07' };

class El {
  constructor(tag, attrs, text) {
    this.tagName = tag.toUpperCase();
    this.attrs = Object.assign({}, attrs || {});
    this.text = text || '';
    this.kids = [];
    this.parentElement = null;
    this.onclick = null;
  }
  add(...kids) { kids.forEach((k) => { k.parentElement = this; this.kids.push(k); }); return this; }
  remove() { if (this.parentElement) this.parentElement.kids.splice(this.parentElement.kids.indexOf(this), 1); this.parentElement = null; }
  getAttribute(k) { return k in this.attrs ? String(this.attrs[k]) : null; }
  setAttribute(k, v) { this.attrs[k] = v; }
  get innerText() { return [this.text].concat(this.kids.map((k) => k.innerText)).filter(Boolean).join('\n'); }
  click() { if (this.onclick) this.onclick(); }
  contains(e) { for (let p = e; p; p = p.parentElement) if (p === this) return true; return false; }
  get scrollHeight() { return this._sh || 0; }
  set scrollHeight(v) { this._sh = v; }
  get clientHeight() { return this._ch || 0; }
  set clientHeight(v) { this._ch = v; }
  descendants() { const out = []; const walk = (e) => e.kids.forEach((k) => { out.push(k); walk(k); }); walk(this); return out; }
  matches(sel) { return sel.split(',').some((s) => matchOne(this, s.trim())); }
  closest(sel) { for (let p = this; p; p = p.parentElement) if (p.matches(sel)) return p; return null; }
  querySelectorAll(sel) { return query(this, sel); }
  querySelector(sel) { return query(this, sel)[0] || null; }
  scrollIntoView() {}
  getBoundingClientRect() { return this.rect || { left: 0, top: 0, width: 0, height: 0 }; }
  dispatchEvent(ev) { (this.listeners || []).forEach((fn) => fn(ev)); return true; }
}
// Selectors figma_code.js uses: tag, .class, [attr], [attr=value] and [attr="value"], one
// descendant combinator.
function matchOne(e, s) {
  const m = /^([a-z]*)((?:\.[\w-]+|\[[^\]]+\])*)$/i.exec(s);
  if (!m) throw new Error('fake DOM: unsupported selector ' + s);
  if (m[1] && e.tagName !== m[1].toUpperCase()) return false;
  const parts = m[2].match(/\.[\w-]+|\[[^\]]+\]/g) || [];
  return parts.every((p) => {
    if (p[0] === '.') return (e.getAttribute('class') || '').split(' ').includes(p.slice(1));
    const a = /^\[([\w-]+)(?:=("?)(.*)\2)?\]$/.exec(p);
    return a[3] === undefined ? e.getAttribute(a[1]) !== null : e.getAttribute(a[1]) === a[3];
  });
}
function query(root, sel) {
  return sel.split(',').map((s) => s.trim()).reduce((acc, s) => {
    const steps = s.match(/(?:[^\s\[]|\[[^\]]*\])+/g);
    let found = root.descendants().filter((e) => matchOne(e, steps[steps.length - 1]));
    if (steps.length === 2) found = found.filter((e) => { for (let p = e.parentElement; p && p !== root; p = p.parentElement) if (matchOne(p, steps[0])) return true; return false; });
    return acc.concat(found.filter((e) => !acc.includes(e)));
  }, []);
}

// A Figma page with code layers. files: { '<layer id>': { 'src/App.tsx': '...' } }.
function page(files) {
  const body = new El('body');
  const nodes = {}, children = [];
  let seq = 100;
  const pg = { children, selection: [], findAll(fn) { return children.filter(fn); }, appendChild(n) { if (children.indexOf(n) < 0) children.push(n); n.parent = pg; } };
  const node = (type, props) => { const n = Object.assign({ id: '1:' + seq++, type, name: type, x: 0, y: 0, width: 100, height: 100, parent: pg }, props); nodes[n.id] = n; children.push(n); return n; };
  Object.keys(files).forEach((id) => { nodes[id] = { id, type: 'CODE_INSTANCE', name: 'Code ' + id, x: 0, y: 0, width: 400, height: 300 }; children.push(nodes[id]); });
  const vp = { center: { x: 0, y: 0 }, zoom: 1, scrollAndZoomIntoView() {} };
  Object.defineProperty(vp, 'bounds', { get() { return { x: vp.center.x - 500 / vp.zoom, y: vp.center.y - 400 / vp.zoom, width: 1000 / vp.zoom, height: 800 / vp.zoom }; } });
  global.figma = {
    currentPage: pg,
    viewport: vp,
    async getNodeByIdAsync(id) { return nodes[id] || null; },
  };
  global.location = { href: 'https://www.figma.com/design/KEY/File?node-id=0-1' };
  global.document = body;
  const ui = { body, files, nodes, clicks: [], openTab: 'Browser', filesClosed: false };

  // Canvas toolbar: the Code tool, Open code editor and Extract designs for the selection.
  const canvas = new El('canvas');
  canvas.width = 1000; canvas.height = 800;
  canvas.rect = { left: 0, top: 0, width: 1000, height: 800 };
  const tool = new El('button', { 'data-testid': 'Code-tool', 'aria-label': 'Code', 'aria-pressed': 'false' });
  tool.onclick = () => tool.setAttribute('aria-pressed', 'true');
  let down = null;
  canvas.listeners = [(ev) => {
    if (tool.getAttribute('aria-pressed') !== 'true') return;
    if (ev.type === 'pointerdown') down = ev;
    if (ev.type === 'pointerup' && down) {
      const b = vp.bounds, z = 1000 / b.width;
      const x = b.x + down.clientX / z, y = b.y + down.clientY / z;
      const n = node('CODE_INSTANCE', { name: 'Code 1', x: Math.round(x), y: Math.round(y), width: Math.round((ev.clientX - down.clientX) / z), height: Math.round((ev.clientY - down.clientY) / z) });
      files[n.id] = { 'src/App.tsx': 'export default function App() {}\n' };
      pg.selection = [n];
      tool.setAttribute('aria-pressed', 'false');
      down = null;
    }
  }];
  const openBtn = new El('button', {}, 'Open code editor');
  openBtn.onclick = () => openEditor(figma.currentPage.selection[0].id);
  const extractBtn = new El('button', {}, 'Extract designs');
  extractBtn.onclick = () => {
    const menu = new El('div', { role: 'menu' });
    const item = new El('div', { role: 'menuitem' }, 'Current state');
    item.onclick = () => { const src = figma.currentPage.selection[0]; menu.remove(); setTimeout(() => node('FRAME', { name: src.name + ' - /', width: src.width, height: src.height }), 50); };
    body.add(menu.add(item));
  };
  body.add(canvas, tool, openBtn, extractBtn);

  function openEditor(id) {
    location.href = 'https://www.figma.com/design/KEY/File?node-id=' + id.replace(':', '-') + '&code-node-id=' + id.replace(':', '-');
    const d = new El('div', { role: 'dialog', 'aria-label': 'Code layer' });
    const views = new El('div', { 'aria-label': 'Editor views' });
    const back = new El('button', { 'aria-label': 'Back' });
    back.onclick = () => { d.remove(); location.href = location.href.replace(/&code-node-id=[^&]*/, ''); };
    const add = new El('button', { 'aria-label': 'Add workspace tab' });
    add.onclick = () => {
      const menu = new El('div', { role: 'menu' });
      const item = new El('div', { role: 'menuitem' }, 'Files');
      item.onclick = () => { menu.remove(); ui.filesClosed = false; tabs(); };
      body.add(menu.add(item));
    };
    const review = new El('div', { 'data-testid': 'make-cloud-review-pane' }).add(new El('div', { role: 'treeitem', 'aria-label': 'src/App.tsx', 'aria-level': 1 }));
    // As live: container > zero-size wrapper > scroller (overflow) > inner (rows' full height) >
    // rows absolutely placed at top = index * 32, rendered only near the scroller's view, in an
    // order unlike the screen's.
    const tree = new El('div', { role: 'tree', 'data-testid': 'virtualized-file-tree-container' });
    const scroller = new El('div');
    const inner = new El('div');
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: (v) => { scrollTop = Math.max(0, Math.min(v, Math.max(0, scroller.scrollHeight - scroller.clientHeight))); renderTree(); } });
    scroller.clientHeight = ui.treeHeight || 2000;
    scroller.scrollHeight = 0;
    inner.clientHeight = inner.scrollHeight = 0;
    tree.add(new El('div').add(scroller.add(inner)));
    tree.clientHeight = tree.scrollHeight = scroller.clientHeight;
    const nav = new El('nav', { 'aria-label': 'File path' });
    const editor = new El('div', { class: 'cm-editor' });
    const content = new El('div', { class: 'cm-content' });
    editor.add(content);
    d.add(views, back, add, review, tree, nav, editor);
    body.add(d);
    const open = { src: true };
    let clicked = false;
    function tabs() {
      views.kids.slice().forEach((k) => k.remove());
      if (!ui.filesClosed) {
        const f = new El('button', { 'aria-pressed': String(ui.openTab === 'Files') }, 'Files');
        f.onclick = () => { ui.openTab = 'Files'; tabs(); };
        views.add(f);
      }
      renderTree();
    }
    function renderTree() {
      inner.kids.slice().forEach((k) => k.remove());
      if (ui.openTab !== 'Files' || ui.filesClosed) return;
      const paths = Object.keys(files[id]).sort(), seen = {}, rows = [];
      paths.forEach((p) => {
        const parts = p.split('/');
        for (let i = 0; i < parts.length; i++) {
          const key = parts.slice(0, i + 1).join('/'), dir = i < parts.length - 1;
          if (seen[key]) continue;
          if (i > 0 && !open[parts.slice(0, i).join('/')]) break;
          seen[key] = 1;
          rows.push({ key, name: parts[i], level: i + 1, dir });
        }
      });
      inner.scrollHeight = inner.clientHeight = scroller.scrollHeight = rows.length * 32;
      const shown = rows.map((r, i) => Object.assign(r, { top: i * 32 })).filter((r) => r.top + 32 > scrollTop && r.top < scrollTop + scroller.clientHeight);
      shown.reverse().forEach((r) => {
        const row = new El('div', Object.assign({ role: 'treeitem', 'aria-label': r.name, 'aria-level': r.level, style: 'position: absolute; left: 0px; top: ' + r.top + 'px; height: 32px;' }, r.dir ? { 'aria-expanded': String(!!open[r.key]) } : {}));
        const btn = new El('button', { 'aria-label': (r.dir ? 'Folder' : 'File') + ' "' + r.name + '"' });
        btn.onclick = () => { if (r.dir) { open[r.key] = !open[r.key]; renderTree(); } else { clicked = true; setTimeout(() => show(r.key), 60); } };
        inner.add(row.add(btn));
      });
    }
    // The breadcrumb moves at once; the file's text replaces the last one's a moment later.
    function show(p) {
      nav.text = 'Untitled\n' + p.split('/').join('\n');
      setTimeout(() => {
        let doc = files[id][p];
        const view = {
          state: { doc: { toString: () => doc, get length() { return doc.length; } } },
          dispatch(tr) { const c = tr.changes; doc = doc.slice(0, c.from) + c.insert + doc.slice(c.to); files[id][p] = doc; },
        };
        content.cmView = { view };
      }, 80);
    }
    // The editor opens on README.md, and mounts that view only after a moment.
    if (files[id]['README.md'] != null) setTimeout(() => { if (!clicked) show('README.md'); }, 120);
    tabs();
  }
  return ui;
}
global.PointerEvent = class { constructor(type, o) { Object.assign(this, o, { type }); } };
function load() { global.window = {}; (0, eval)(SRC); return window.__fxCode; }

test('the version is bumped whenever the file changes', () => {
  const v = +/var V = (\d+);/.exec(SRC)[1];
  const sha = crypto.createHash('sha256').update(SRC).digest('hex').slice(0, 16);
  assert.ok(v === PIN.v && sha === PIN.sha,
    `figma_code.js changed (sha ${sha}): bump its V past ${PIN.v} and set PIN in tests/code_test.js to { v: ${v === PIN.v ? PIN.v + 1 : v}, sha: '<new sha>' }`);
});

test('the source is ASCII', () => { assert.ok(/^[\x00-\x7f]*$/.test(SRC)); });

test('files lists every path, folders expanded; read shows a file; close goes back to the canvas', async () => {
  const ui = page({ '1:3': { 'src/App.tsx': 'app', 'src/ui/Card.tsx': 'card', 'package.json': '{}' } });
  const code = load();
  assert.deepEqual((await code.files('1:3')).sort(), ['package.json', 'src/App.tsx', 'src/ui/Card.tsx']);
  assert.equal(await code.read('1:3', 'src/ui/Card.tsx'), 'card');
  assert.equal(await code.read('1:3', 'package.json'), '{}');
  assert.equal(await code.close(), true);
  assert.equal(ui.body.querySelector('[role=dialog]'), null);
  assert.equal(await code.close(), false);
});

test('read skips the Review tab\'s tree and reopens a closed Files tab', async () => {
  const ui = page({ '1:3': { 'src/App.tsx': 'app' } });
  ui.filesClosed = true;
  const code = load();
  assert.equal(await code.read('1:3', 'src/App.tsx'), 'app');
});

test('write replaces the text or its first match, keeps the old text for undo, and says what changed', async () => {
  const ui = page({ '1:3': { 'src/App.tsx': 'hello world' } });
  const code = load();
  const w = await code.write('1:3', 'src/App.tsx', { find: 'world', replace: 'there' });
  assert.deepEqual([w.changed, w.before, w.after], [true, 11, 11]);
  assert.equal(ui.files['1:3']['src/App.tsx'], 'hello there');
  await code.write('1:3', 'src/App.tsx', 'new');
  assert.equal(ui.files['1:3']['src/App.tsx'], 'new');
  await code.undo('1:3', 'src/App.tsx');
  assert.equal(ui.files['1:3']['src/App.tsx'], 'hello there');
  await assert.rejects(code.write('1:3', 'src/App.tsx', { find: 'absent', replace: 'x' }), /"absent" not found in src\/App.tsx/);
  await assert.rejects(code.undo('1:3', 'src/other.tsx'), /no write to src\/other.tsx/);
});

test('refusals name what to do: no node, not a code layer, no such file', async () => {
  const ui = page({ '1:3': { 'src/App.tsx': 'app' } });
  ui.nodes['1:9'] = { id: '1:9', type: 'FRAME', name: 'F' };
  const code = load();
  await assert.rejects(code.read('9:9', 'a'), /no node 9:9/);
  await assert.rejects(code.read('1:9', 'a'), /1:9 is a FRAME, not a code layer/);
  await assert.rejects(code.read('1:3', 'src/Nope.tsx'), /no file src\/Nope.tsx in 1:3 \(files\(id\) lists them\)/);
}, { timeout: 60000 });

test('read waits for the file it asked for, not the README the editor mounts first', async () => {
  page({ '1:3': { 'README.md': 'readme', 'src/App.tsx': 'app' } });
  const code = load();
  assert.equal(await code.read('1:3', 'src/App.tsx'), 'app');
  await code.write('1:3', 'src/App.tsx', 'edited');
  assert.equal(await code.read('1:3', 'README.md'), 'readme');
  assert.equal(await code.read('1:3', 'src/App.tsx'), 'edited');
});

test('a tree taller than its box: files scrolls and merges rows by offset; read reaches a row scrolled away', async () => {
  const many = {};
  for (let i = 0; i < 30; i++) many['src/c' + String(i).padStart(2, '0') + '.tsx'] = 'c' + i;
  many['zz.json'] = 'last';
  const ui = page({ '1:3': many });
  ui.treeHeight = 128;
  const code = load();
  const got = await code.files('1:3');
  assert.deepEqual(got, Object.keys(many).sort());
  assert.equal(await code.read('1:3', 'zz.json'), 'last');
  assert.equal(await code.read('1:3', 'src/c03.tsx'), 'c3');
});

test('switching layers closes one editor and opens the other', async () => {
  page({ '1:3': { 'a.ts': 'A' }, '1:4': { 'b.ts': 'B' } });
  const code = load();
  assert.equal(await code.read('1:3', 'a.ts'), 'A');
  assert.equal(await code.read('1:4', 'b.ts'), 'B');
  assert.match(location.href, /code-node-id=1-4/);
});

test('extract: Current state makes a new frame and returns it', async () => {
  page({ '1:3': { 'src/App.tsx': 'app' } });
  const code = load();
  const e = await code.extract('1:3');
  assert.deepEqual([e.name, e.from, e.width, e.height], ['Code 1:3 - /', '1:3', 400, 300]);
});

test('create: the Code tool drawn at page coordinates gives a layer of that box, named', async () => {
  page({});
  const code = load();
  const c = await code.create({ x: 4000, y: 120, width: 480, height: 320, name: 'Checkout' });
  assert.deepEqual([c.name, c.x, c.y, c.width, c.height], ['Checkout', 4000, 120, 480, 320]);
  assert.equal(figma.viewport.zoom <= 1, true);
});

test('create: a box larger than the canvas is drawn at a power-of-two zoom that fits it', async () => {
  page({});
  const code = load();
  const c = await code.create({ x: -200, y: 40, width: 1440, height: 900 });
  assert.deepEqual([c.x, c.y, c.width, c.height], [-200, 40, 1440, 900]);
  assert.equal(figma.viewport.zoom, 0.5);
});
