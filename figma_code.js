// figma_code.js: code layers through Figma's own UI, installed once per tab as window.__fxCode.
// figma_run.py --lib loads it after figma_svg.js and before figma_lib.js. The Plugin API sees a
// code layer (CODE_INSTANCE) only as a box: no code, no resize, no create. This file reads and
// writes its files in the code editor, extracts it to frames and draws new ones with the Code tool,
// by DOM clicks and synthetic pointer events in the page (no focus, no Mac input). Figma can change
// this markup with any deploy: every step names the control it waited for when it fails.
// A copy with a higher V replaces the installed one. Bump V with every change (tests/code_test.js
// pins the file's hash to V). ASCII, no optional chaining.
(function () {
  var V = 9;
  if (window.__fxCode && window.__fxCode.v >= V) return;

  var CODE = { CODE_INSTANCE: 1, NATIVE_CODE_LAYER_INSTANCE: 1 };
  var history = {};

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function label(e) { return (e.getAttribute('aria-label') || String(e.innerText || '').trim()).replace(/\s+/g, ' '); }
  function shown(e) { return e.getAttribute('aria-hidden') !== 'true' && e.getAttribute('aria-disabled') !== 'true'; }
  function button(name, within) {
    return all('button').filter(function (b) { return shown(b) && label(b) === name && (!within || within.contains(b)); })[0] || null;
  }
  function changes() {
    var b = all('button').filter(function (x) { return /^\d+ changes?\b/.test(label(x)); })[0];
    return b ? label(b).split(' ').slice(0, 2).join(' ') : null;
  }
  function editorView() {
    var c = document.querySelector('.cm-editor .cm-content');
    return c && c.cmView && c.cmView.view || null;
  }
  async function until(fn, what, ms) {
    var end = Date.now() + (ms || 15000), v;
    while (!(v = fn())) {
      if (Date.now() > end) throw new Error('__fxCode: ' + what + ' did not appear; Figma\'s code layer UI may have changed, or the tab is not the one its window shows');
      await sleep(150);
    }
    return v;
  }
  function dashed(id) { return String(id).replace(':', '-'); }
  function openFor() { var m = /[?&]code-node-id=([^&]+)/.exec(location.href); return m ? decodeURIComponent(m[1]).replace('-', ':') : null; }
  function dialog() { return all('[role=dialog]').filter(function (d) { return d.getAttribute('aria-label') === 'Code layer'; })[0] || null; }

  async function layer(id) {
    var n = await figma.getNodeByIdAsync(id);
    if (!n) throw new Error('__fxCode: no node ' + id + ' in this file');
    if (!CODE[n.type]) throw new Error('__fxCode: ' + id + ' is a ' + n.type + ', not a code layer (CODE_INSTANCE)');
    return n;
  }

  // The code editor for layer id, opened (or kept) as the one on screen.
  async function open(id) {
    var n = await layer(id);
    if (dialog() && openFor() === id) return dialog();
    if (dialog()) await close();
    figma.currentPage.selection = [n];
    var b = await until(function () { return button('Open code editor'); }, 'the "Open code editor" button for ' + id);
    b.click();
    await until(function () { return dialog() && openFor() === id; }, 'the code editor of ' + id + ' (code-node-id=' + dashed(id) + ')');
    return dialog();
  }
  async function close() {
    var d = dialog();
    if (!d) return false;
    var b = button('Back', d);
    if (!b) throw new Error('__fxCode: the code editor has no Back button');
    b.click();
    await until(function () { return !dialog(); }, 'the canvas after closing the code editor');
    return true;
  }

  // Rows of the Files tab's tree as rendered, in screen order: the tree is virtualized, each row
  // absolutely placed at its own top offset (not in DOM order). The Review tab lists changed files
  // in a tree of its own.
  function rendered() {
    return all('[role=treeitem]').filter(function (t) { return !t.closest('[data-testid="make-cloud-review-pane"]'); }).map(function (t, i) {
      var m = /top:\s*(-?[\d.]+)px/.exec(t.getAttribute('style') || '');
      return { el: t, name: t.getAttribute('aria-label') || '', level: +t.getAttribute('aria-level') || 1, open: t.getAttribute('aria-expanded'), top: m ? +m[1] : i };
    }).sort(function (a, b) { return a.top - b.top; });
  }
  // The element that scrolls the tree: the first ancestor of a row taller inside than it shows,
  // up to the tree's container.
  function box() {
    var stop = document.querySelector('[data-testid="virtualized-file-tree-container"]'), row = rendered()[0];
    for (var p = row && row.el.parentElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight + 1) return p;
      if (p === stop) break;
    }
    return stop;
  }
  // Every row of the tree with its path (from aria-level), scrolling through a tree taller than
  // its box and merging the rows by their top offset. A row's el is the one last rendered.
  async function tree() {
    var b = box(), rows = rendered();
    if (b && b.scrollHeight > b.clientHeight + 1) {
      var seen = {}, keep = b.scrollTop, step = Math.max(32, Math.floor(b.clientHeight * 0.8));
      for (var y = 0; ; y += step) {
        b.scrollTop = y;
        await sleep(120);
        rendered().forEach(function (r) { seen[r.top] = r; });
        if (y + b.clientHeight >= b.scrollHeight) break;
      }
      b.scrollTop = keep;
      rows = Object.keys(seen).map(function (k) { return seen[k]; }).sort(function (a, c) { return a.top - c.top; });
    }
    var stack = [];
    return rows.map(function (t) {
      stack.length = t.level - 1;
      stack.push(t.name);
      return { el: t.el, top: t.top, path: stack.join('/'), dir: t.open !== null, open: t.open === 'true' };
    });
  }
  // The row's element on screen, scrolling the tree to it when it was rendered away.
  async function onScreen(r) {
    if (document.contains(r.el)) return r.el;
    var b = box();
    if (b) b.scrollTop = Math.max(0, r.top - b.clientHeight / 2);
    return until(function () { var x = rendered().filter(function (q) { return q.top === r.top; })[0]; return x && x.el; }, 'the tree row for ' + r.path);
  }
  function click(t) { (t.querySelector('button') || t).click(); }
  // The Files tab in the editor's views, opened from "Add workspace tab" when it was closed.
  async function filesTab(d) {
    var views = d.querySelector('[aria-label="Editor views"]') || d, tab = button('Files', views);
    if (!tab) {
      (await until(function () { return button('Add workspace tab', d); }, 'the "Add workspace tab" button')).click();
      (await until(function () { return all('[role=menuitem]').filter(function (m) { return label(m) === 'Files'; })[0]; }, 'the Files item of "Add workspace tab"')).click();
      tab = await until(function () { return button('Files', views); }, 'the Files tab');
    }
    if (tab.getAttribute('aria-pressed') !== 'true') tab.click();
    await until(function () { return rendered().length; }, 'the file tree');
  }
  // The tree row for path. A new layer's tree fills in over a few seconds, so this waits for it.
  async function row(path, dir) {
    var end = Date.now() + 20000;
    for (;;) {
      var r = (await tree()).filter(function (x) { return x.path === path && x.dir === dir; })[0];
      if (r || Date.now() > end) return r || null;
      await sleep(500);
    }
  }
  async function expand(r) {
    click(await onScreen(r));
    var end = Date.now() + 15000;
    while (!(await tree()).some(function (x) { return x.path === r.path && x.open; })) {
      if (Date.now() > end) throw new Error('__fxCode: folder ' + r.path + ' did not expand');
      await sleep(150);
    }
  }
  async function reveal(path) {
    var parts = path.split('/');
    for (var i = 1; i < parts.length; i++) {
      var dir = parts.slice(0, i).join('/'), folder = await row(dir, true);
      if (!folder) throw new Error('__fxCode: no folder ' + dir + ' in the code layer (files(id) lists them)');
      if (!folder.open) await expand(folder);
    }
  }

  // Every file path in the layer's project, folders expanded as needed.
  async function files(id) {
    var d = await open(id);
    await filesTab(d);
    for (var guard = 0; guard < 200; guard++) {
      var shut = (await tree()).filter(function (r) { return r.dir && !r.open; })[0];
      if (!shut) break;
      await expand(shut);
    }
    return (await tree()).filter(function (r) { return !r.dir; }).map(function (r) { return r.path; });
  }

  // The editor's "File path" breadcrumb names path: the project, then each part of the path.
  function showing(path) {
    var nav = document.querySelector('nav[aria-label="File path"]');
    if (!nav || !editorView()) return false;
    var lines = String(nav.innerText || '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
    return lines.slice(1).join('/') === path;
  }
  // The editor showing path in layer id; its text is editorView().state.doc.
  async function show(id, path) {
    var d = await open(id);
    await filesTab(d);
    if (!showing(path)) {
      await reveal(path);
      var r = await row(path, false);
      if (!r) throw new Error('__fxCode: no file ' + path + ' in ' + id + ' (files(id) lists them)');
      var v0 = editorView(), prev = v0 && v0.state.doc.toString(), at = Date.now();
      click(await onScreen(r));
      await until(function () { return showing(path); }, 'the editor on ' + path);
      // The breadcrumb can name the file a moment before its text replaces the last file's: wait
      // for the text to change, or 2 s for a file whose text is the same as the last one's.
      await until(function () { var v = editorView(); return v && (v !== v0 || v.state.doc.toString() !== prev || Date.now() - at > 2000); }, 'the text of ' + path);
    }
    return editorView();
  }

  async function read(id, path) {
    var v = await show(id, path);
    return v.state.doc.toString();
  }

  // Replaces path's text (or, with {find, replace}, its first match). The previous text is kept
  // for undo(id, path). The edit saves to the layer's workspace (uncommitted in its Git repo) and
  // reruns the preview; the canvas render follows.
  async function write(id, path, text) {
    var v = await show(id, path), prev = v.state.doc.toString(), next = text;
    if (text && typeof text === 'object') {
      var i = prev.indexOf(text.find);
      if (i < 0) throw new Error('__fxCode: "' + String(text.find).slice(0, 60) + '" not found in ' + path);
      next = prev.slice(0, i) + text.replace + prev.slice(i + text.find.length);
    }
    if (typeof next !== 'string') throw new Error('__fxCode.write(id, path, text): text is a string or {find, replace}');
    history[id + ' ' + path] = prev;
    if (next !== prev) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: next }, userEvent: 'input.type' });
    await until(function () { var w = editorView(); return w && w.state.doc.toString() === next; }, 'the new text in ' + path);
    await sleep(1500);
    return { id: id, path: path, before: prev.length, after: next.length, changed: next !== prev, uncommitted: changes() };
  }
  async function undo(id, path) {
    var k = id + ' ' + path;
    if (!(k in history)) throw new Error('__fxCode.undo: no write to ' + path + ' in ' + id + ' in this tab');
    return write(id, path, history[k]);
  }

  // "Extract designs" > "Current state": the layer as editable frames (auto layout, text, vectors),
  // a new top-level frame next to it. Local, no AI credits. Returns that frame's id and name.
  async function extract(id, o) {
    o = o || {};
    var n = await layer(id), pg = figma.currentPage;
    await close();
    var before = {};
    pg.children.forEach(function (c) { before[c.id] = 1; });
    figma.currentPage.selection = [n];
    (await until(function () { return button('Extract designs'); }, 'the "Extract designs" button')).click();
    var item = await until(function () {
      return all('[role=menuitem]').filter(function (m) { return label(m) === 'Current state'; })[0];
    }, 'the "Current state" menu item');
    item.click();
    var made = await until(function () {
      return pg.children.filter(function (c) { return !before[c.id] && c.type === 'FRAME'; })[0];
    }, 'the extracted frame', o.timeout || 60000);
    return { id: made.id, name: made.name, width: made.width, height: made.height, from: id };
  }

  // A new empty code layer at page coordinates (x, y), width x height, drawn with the Code tool.
  // It starts as a Vite + React template; write() fills it. No prompt, no AI credits. The
  // viewport moves to the spot. Sizes land within a pixel at the zoom it picks.
  async function create(o) {
    o = o || {};
    var w = o.width || 400, h = o.height || 300, x = o.x != null ? o.x : 0, y = o.y != null ? o.y : 0;
    await close();
    var vp = figma.viewport;
    vp.scrollAndZoomIntoView([]);
    var canvas = all('canvas').sort(function (a, b) { return b.width * b.height - a.width * a.height; })[0];
    if (!canvas) throw new Error('__fxCode.create: no canvas in the page');
    var r = canvas.getBoundingClientRect();
    vp.center = { x: x + w / 2, y: y + h / 2 };
    // The drag must start and end on the canvas. The largest power-of-two zoom that fits the box
    // keeps one CSS pixel a whole number of units, so the size lands exact (a box needing zoom 1/2
    // is drawn to the nearest 2 units); x and y are set exactly afterwards.
    var z = 1;
    while (z > 1 / 64 && (w * z > r.width * 0.9 || h * z > r.height * 0.9)) z /= 2;
    vp.zoom = z;
    await sleep(300);
    var b = vp.bounds, zx = r.width / b.width, zy = r.height / b.height;
    function at(px, py) { return [r.left + (px - b.x) * zx, r.top + (py - b.y) * zy]; }
    var tool = await until(function () {
      return all('button[data-testid="Code-tool"]').filter(shown)[0];
    }, 'the Code tool in the toolbar');
    var pg = figma.currentPage, before = {};
    pg.findAll(function (c) { return !!CODE[c.type]; }).forEach(function (c) { before[c.id] = 1; });
    figma.currentPage.selection = [];
    tool.click();
    await until(function () { return tool.getAttribute('aria-pressed') === 'true'; }, 'the Code tool pressed');
    var p0 = at(x, y), p1 = at(x + w, y + h);
    function ev(type, p, buttons) {
      canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: p[0], clientY: p[1], button: 0, buttons: buttons,
        pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    ev('pointerdown', p0, 1);
    for (var i = 1; i <= 8; i++) { ev('pointermove', [p0[0] + (p1[0] - p0[0]) * i / 8, p0[1] + (p1[1] - p0[1]) * i / 8], 1); await sleep(20); }
    ev('pointerup', p1, 0);
    // Figma selects the layer it drew; drawn over a frame, the layer lands inside it.
    var made = await until(function () {
      var sel = figma.currentPage.selection[0];
      return sel && CODE[sel.type] && !before[sel.id] ? sel : null;
    }, 'the new code layer');
    if (made.parent !== pg) pg.appendChild(made);
    made.x = x;
    made.y = y;
    if (o.name) made.name = o.name;
    return { id: made.id, name: made.name, x: made.x, y: made.y, width: made.width, height: made.height };
  }

  window.__fxCode = { v: V, open: open, close: close, files: files, read: read, write: write, undo: undo, extract: extract, create: create,
    changes: changes };
})();
