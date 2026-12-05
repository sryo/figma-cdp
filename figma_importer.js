// Capture spec → Figma nodes. Runs in the DEFAULT session on the Figma tab, one eval
// per node chunk, driven by `figma_capture.py import` (references/capture.md → Import
// loop). Reads window.__captureSpec {nodes, flagged, components, meta}; assets arrive
// ahead of the chunks in window.__batchState.captureAssets[key]. Cross-batch state in
// window.__batchState: captureIds (i → Figma id), captureRects (i → layout-space rect),
// captureLayout (i → {mode, alignItems, primaryGap}), captureFonts, captureReport,
// captureProps (master text i → TEXT property key), captureScene (i → the node's `scene`).
//
// Repeats: a node carrying `rep` (set by `figma_capture.py import --componentize`) belongs
// to a group of identical-shape subtrees. The first member is built as a COMPONENT in its
// own slot, its varying texts bound to TEXT properties; every later member is an instance
// of it, and that member's layers resolve to the instance's matching layers (by child-index
// path) instead of being built, with TEXT overrides from their text.
//
// Component-aware: a category→componentId map at window.__captureSpec.components,
// category a normalized role/kind
// (button, input, link, card, nav, checkbox, ...). A node whose role (else tag) maps
// to a present category is built as an instance of that LOCAL component instead of a
// raw frame. Text whose styles carry box paint (bg, border, image, padding, radius,
// shadow) is wrapped in a HORIZONTAL frame that takes the node's identity. Every
// created node is named "[cap:<i>] <axName|role|tag>" (plus a "[capture:<reason>]"
// tag on flagged nodes) for source↔Figma traceability.
//
// Returns {created, flagged:[{nodeId,reason}], fontsFallenBack:[string],
//   instantiated:[{nodeId, category, componentId}], components:[{nodeId, name}],
//   warnings:[string], batchDone}. A repeat instance's category is "repeat".
//   reason ∈ grid | block | transform | image.
(async function () {
  var spec = window.__captureSpec;
  if (!spec || !spec.nodes) return { error: 'window.__captureSpec missing or has no nodes' };

  var bs = window.__batchState = window.__batchState || {};
  var idMap = bs.captureIds = bs.captureIds || {};
  var rectMap = bs.captureRects = bs.captureRects || {};
  var layoutMap = bs.captureLayout = bs.captureLayout || {};
  var assets = bs.captureAssets = bs.captureAssets || {};
  var fontCache = bs.captureFonts = bs.captureFonts || {};
  var propKeys = bs.captureProps = bs.captureProps || {};
  var edgeMap = bs.captureEdge = bs.captureEdge || {};
  var sceneMap = bs.captureScene = bs.captureScene || {};
  var report = bs.captureReport = bs.captureReport ||
    { created: 0, flagged: [], fontsFallenBack: [], instantiated: [], components: [], warnings: [] };
  var components = spec.components || {};
  var meta = spec.meta || {};
  var flaggedIdx = {};
  (spec.flagged || []).forEach(function (f) { flaggedIdx[f.i] = f.reason; });

  function warn(n, what, e) {
    report.warnings.push('[cap:' + n.i + '] ' + what + ': ' + (e && e.message ? e.message : String(e)));
  }
  function rgba(c) { return { r: c.r, g: c.g, b: c.b, a: c.a === undefined ? 1 : c.a }; }
  function paint(c) {
    return c ? [{ type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: c.a === undefined ? 1 : c.a }] : [];
  }
  function size(v) { return Math.max(v || 0, 1); }

  // ---- fonts ----------------------------------------------------------------

  var WEIGHT_STYLE = { 100: 'Thin', 200: 'ExtraLight', 300: 'Light', 400: 'Regular', 500: 'Medium',
    600: 'SemiBold', 700: 'Bold', 800: 'ExtraBold', 900: 'Black' };
  var GENERIC_FAMILY = { 'sans-serif': 1, serif: 1, monospace: 1, 'system-ui': 1, '-apple-system': 1,
    cursive: 1, fantasy: 1, emoji: 1, math: 1 };

  function styleFor(weight, italic) {
    var w = parseInt(weight, 10); if (!isFinite(w)) w = 400;
    w = Math.min(900, Math.max(100, Math.round(w / 100) * 100));
    var base = WEIGHT_STYLE[w];
    if (!italic) return base;
    return base === 'Regular' ? 'Italic' : base + ' Italic';
  }
  function familyFor(f) {
    var fam = (f || '').trim();
    var lower = fam.toLowerCase();
    if (/^(-apple-system|system-ui|blinkmacsystemfont|ui-sans-serif|sans-serif|sf pro( text| display)?|\.sfnstext|helvetica neue|helvetica|arial)$/.test(lower) || !fam) return 'Inter';
    if (/^(ui-rounded|sf pro rounded)$/.test(lower)) return 'Inter';
    if (/^(ui-monospace|monospace|sf mono|sfmono-regular|menlo|monaco|consolas|courier new|courier)$/.test(lower)) return 'IBM Plex Mono';
    if (/^(ui-serif|serif|new york|georgia|times|times new roman|charter|iowan old style)$/.test(lower)) return 'Source Serif 4';
    if (GENERIC_FAMILY[lower] || lower.indexOf('ui-') === 0) return 'Inter';
    return fam;
  }
  function sfStyle(fam, style) {
    if (fam !== 'SF Pro' && fam !== 'SF Pro Rounded') return style;
    return style.replace('Semi Bold', 'Semibold').replace('Extra Bold', 'Heavy').replace('Extra Light', 'Ultralight')
      .replace(/^Italic$/, 'Regular Italic');
  }
  // Ladder: exact → same family Regular → Inter same style → Inter Regular. The first
  // rung that loads is cached per requested (family, style); any rung past the first
  // is a substitution, reported once.
  async function resolveFont(family, weight, italic) {
    var fam = familyFor(family), style = sfStyle(familyFor(family), styleFor(weight, italic));
    var key = fam + '|' + style;
    if (Object.prototype.hasOwnProperty.call(fontCache, key)) return fontCache[key];
    var spaced = style.replace(/^(Semi|Extra)(Bold|Light)/, '$1 $2');
    var ladder = [{ family: fam, style: style }, { family: fam, style: spaced }, { family: fam, style: style.replace(/^(Semi|Extra) ?/, function (m, a) { return a === 'Semi' ? 'Semi' : 'Extra'; }) },
      { family: 'Inter', style: spaced }, { family: fam, style: 'Regular' },
      { family: 'Inter', style: style }, { family: 'Inter', style: 'Regular' }];
    var tried = {};
    for (var i = 0; i < ladder.length; i++) {
      var f = ladder[i], fk = f.family + '|' + f.style;
      if (tried[fk]) continue;
      tried[fk] = true;
      try { await figma.loadFontAsync(f); } catch (e) { continue; }
      fontCache[key] = f;
      if (fk !== key) report.fontsFallenBack.push(fam + '/' + style + ' → ' + f.family + '/' + f.style);
      return f;
    }
    fontCache[key] = null;
    return null;
  }

  // ---- text -----------------------------------------------------------------

  var DECORATION = { underline: 'UNDERLINE', 'line-through': 'STRIKETHROUGH' };
  var TEXT_CASE = { uppercase: 'UPPER', lowercase: 'LOWER', capitalize: 'TITLE' };
  var TEXT_ALIGN = { left: 'LEFT', start: 'LEFT', center: 'CENTER', right: 'RIGHT', end: 'RIGHT', justify: 'JUSTIFIED' };

  function isText(n) { return !!(n.text && n.text.trim()) && n.tag !== 'iframe'; }

  async function applyRuns(node, n, st) {
    var pos = 0, total = node.characters.length;
    for (var i = 0; i < n.runs.length; i++) {
      var run = n.runs[i], len = (run.text || '').length;
      if (!len) continue;
      var end = Math.min(pos + len, total);
      if (end <= pos) break;
      var font = await resolveFont(run.fontFamily || st.fontFamily, run.fontWeight || st.fontWeight,
        (run.fontStyle || st.fontStyle) === 'italic');
      try {
        if (font) node.setRangeFontName(pos, end, font);
        if (run.fontSize) node.setRangeFontSize(pos, end, run.fontSize);
        if (run.color) node.setRangeFills(pos, end, paint(run.color));
        node.setRangeTextDecoration(pos, end, DECORATION[run.textDecoration] || 'NONE');
      } catch (e) { warn(n, 'run ' + i, e); }
      pos = end;
    }
  }

  async function buildText(n, st) {
    var node = figma.createText();
    var font = await resolveFont(st.fontFamily, st.fontWeight, st.fontStyle === 'italic');
    if (!font) { warn(n, 'font', 'nothing loadable for ' + familyFor(st.fontFamily)); return node; }
    node.fontName = font;
    node.characters = n.text;
    node.fontSize = st.fontSize || 16;
    if (st.lineHeight) node.lineHeight = { unit: 'PIXELS', value: st.lineHeight };
    if (st.letterSpacing) node.letterSpacing = { unit: 'PIXELS', value: st.letterSpacing };
    if (TEXT_ALIGN[st.textAlign]) node.textAlignHorizontal = TEXT_ALIGN[st.textAlign];
    if (DECORATION[st.textDecoration]) node.textDecoration = DECORATION[st.textDecoration];
    if (TEXT_CASE[st.textTransform]) node.textCase = TEXT_CASE[st.textTransform];
    if (st.color) node.fills = paint(st.color);
    if (n.runs && n.runs.length > 1) await applyRuns(node, n, st);
    return node;
  }

  // ---- frames ---------------------------------------------------------------

  function layoutFor(n, st) {
    var d = st.display || 'block';
    if (d === 'flex' || d === 'inline-flex') {
      return { mode: (st.flexDirection || 'row').indexOf('column') === 0 ? 'VERTICAL' : 'HORIZONTAL' };
    }
    if (d === 'block' || d === 'flow-root' || d === 'inline-block' || d === 'list-item') return { mode: 'VERTICAL' };
    var grid = d === 'grid' || d === 'inline-grid';
    return { mode: 'NONE', reason: grid ? 'grid' : (n.kids ? 'block' : null) };
  }
  function primaryAlign(j) {
    if (!j) return 'MIN';
    if (j.indexOf('between') !== -1 || j.indexOf('around') !== -1 || j.indexOf('evenly') !== -1) return 'SPACE_BETWEEN';
    if (j.indexOf('center') !== -1) return 'CENTER';
    if (j.indexOf('end') !== -1) return 'MAX';
    return 'MIN';
  }
  function counterAlign(a, mode) {
    if (a === 'center') return 'CENTER';
    if (a === 'flex-end' || a === 'end') return 'MAX';
    if (a === 'baseline' && mode === 'HORIZONTAL') return 'BASELINE';
    return 'MIN';
  }

  // Computed `overflow` is a shorthand: one token, or two when the axes differ (CSS
  // coerces a lone `visible` to `auto`), so every token is non-visible or none is.
  var CLIPPING = { hidden: 1, clip: 1, auto: 1, scroll: 1 };
  function clips(st) {
    var tokens = (st.overflow || '').split(/\s+/).filter(Boolean);
    return tokens.length > 0 && tokens.every(function (t) { return !!CLIPPING[t]; });
  }

  function applyLayout(node, st, mode, w, h) {
    node.layoutMode = mode;
    if (mode !== 'NONE') { node.primaryAxisSizingMode = 'FIXED'; node.counterAxisSizingMode = 'FIXED'; }
    node.resize(w, h);
    var primaryGap = 0;
    if (mode !== 'NONE') {
      var horizontal = mode === 'HORIZONTAL';
      primaryGap = (horizontal ? st.columnGap : st.gap) || 0;
      node.itemSpacing = primaryGap;
      if (st.padding) {
        node.paddingTop = st.padding[0]; node.paddingRight = st.padding[1];
        node.paddingBottom = st.padding[2]; node.paddingLeft = st.padding[3];
      }
      node.primaryAxisAlignItems = primaryAlign(st.justifyContent);
      node.counterAxisAlignItems = counterAlign(st.alignItems, mode);
      if (st.flexWrap === 'wrap' || st.flexWrap === 'wrap-reverse') {
        node.layoutWrap = 'WRAP';
        node.counterAxisSpacing = (horizontal ? st.gap : st.columnGap) || 0;
      }
    }
    node.clipsContent = clips(st);
    return primaryGap;
  }

  // Returns {paint} or {error} for the node's image asset; the decoded hash is cached on
  // the asset so nodes sharing a URL upload once.
  function imageFill(n) {
    var a = assets[n.image.asset];
    if (!a) return { error: 'missing' };
    if (a.error) return { error: a.error };
    if (a.kind !== 'image' || !a.b64) return { error: 'missing' };
    try {
      if (!a.hash) a.hash = figma.createImage(figma.base64Decode(a.b64)).hash;
      return { paint: { type: 'IMAGE', imageHash: a.hash, scaleMode: n.image.mode || 'FILL' } };
    } catch (e) { warn(n, 'createImage', e); return { error: 'decode' }; }
  }

  // A parsable svg asset as a FrameNode scaled to the captured box; null when the
  // node's image is not a vector asset. Throws when Figma rejects the markup.
  function svgNodeFor(n, w, h) {
    var a = n.image && assets[n.image.asset];
    if (!a || a.kind !== 'svg' || a.error || !a.svg) return null;
    var S = window.__fxSvg, node = figma.createNodeFromSvg(S ? S.prepare(a.svg).svg : a.svg);
    if (S) S.finish(node);
    if (node.width > 0 && Math.abs(node.width - w) > 0.5) node.rescale(w / node.width);
    node.resize(w, h);
    return node;
  }

  function gradPaints(gs) {
    var out = [];
    (gs || []).slice().reverse().forEach(function (g) {
      var stops = g.stops.map(function (s, i, arr) {
        var c = s.c;
        if (!c.a) { var nb = arr[i + 1] && arr[i + 1].c.a ? arr[i + 1].c : (arr[i - 1] && arr[i - 1].c.a ? arr[i - 1].c : c); c = { r: nb.r, g: nb.g, b: nb.b, a: 0 }; }
        return { position: s.p, color: { r: c.r, g: c.g, b: c.b, a: c.a } };
      });
      var G;
      if (g.type === 'linear') {
        var a = g.ang * Math.PI / 180, W = g.w || 1, H = g.h || 1;
        var dx = Math.sin(a), dy = -Math.cos(a), L = Math.abs(W * dx) + Math.abs(H * dy);
        var p0 = [0.5 - dx * L / 2 / W, 0.5 - dy * L / 2 / H], p1 = [0.5 + dx * L / 2 / W, 0.5 + dy * L / 2 / H];
        var ux = p1[0] - p0[0], uy = p1[1] - p0[1], vx = -uy * H / W, vy = ux * W / H;
        G = [[ux, vx, p0[0] - 0.5 * vx], [uy, vy, p0[1] - 0.5 * vy]];
      } else {
        G = [[2 * g.rx, 0, g.cx - g.rx], [0, 2 * g.ry, g.cy - g.ry]];
      }
      var det = G[0][0] * G[1][1] - G[0][1] * G[1][0]; if (Math.abs(det) < 1e-9) return;
      var i00 = G[1][1] / det, i01 = -G[0][1] / det, i10 = -G[1][0] / det, i11 = G[0][0] / det;
      var M = [[i00, i01, -(i00 * G[0][2] + i01 * G[1][2])], [i10, i11, -(i10 * G[0][2] + i11 * G[1][2])]];
      out.push({ type: g.type === 'linear' ? 'GRADIENT_LINEAR' : 'GRADIENT_RADIAL', gradientTransform: M, gradientStops: stops });
    });
    return out;
  }
  function fillsFor(n, st, skipImage) {
    var gs = (st.grads || []).map(function (g) { return Object.assign({ w: n.rect.w, h: n.rect.h }, g); });
    var fills = paint(st.bg).concat(gradPaints(gs)), error = null;
    if (n.image && !skipImage) {
      var img = imageFill(n);
      if (img.paint) fills.push(img.paint); else error = img.error;
    }
    return { fills: fills, error: error };
  }
  function hasBoxPaint(n, st) {
    return !!(st.bg || st.grads || st.border || n.image || st.radius || st.radii || (st.shadow && st.shadow.length) ||
      (st.padding && st.padding.some(function (v) { return v > 0; })));
  }

  function effectsFor(st) {
    var fx = [];
    (st.shadow || []).forEach(function (s) {
      if (isRing(s)) return;
      fx.push({ type: s.inset ? 'INNER_SHADOW' : 'DROP_SHADOW', color: rgba(s.color),
        offset: { x: s.x, y: s.y }, radius: s.blur || 0, spread: s.spread || 0, visible: true, blendMode: 'NORMAL' });
    });
    if (st.blur) fx.push({ type: 'LAYER_BLUR', radius: st.blur, visible: true });
    if (st.bgBlur) fx.push({ type: 'BACKGROUND_BLUR', radius: st.bgBlur, visible: true });
    return fx;
  }

  function isRing(s) { return !s.x && !s.y && !s.blur && s.spread > 0; }
  function applyBox(node, n, st) {
    if (st.radii) {
      node.topLeftRadius = st.radii[0]; node.topRightRadius = st.radii[1];
      node.bottomRightRadius = st.radii[2]; node.bottomLeftRadius = st.radii[3];
    } else if (st.radius) {
      node.cornerRadius = st.radius;
    }
    if (st.border) {
      node.strokes = paint(st.border.color);
      node.strokeAlign = 'INSIDE';
      var w = st.border.w;
      if (typeof w === 'number') node.strokeWeight = w;
      else {
        node.strokeTopWeight = w[0]; node.strokeRightWeight = w[1];
        node.strokeBottomWeight = w[2]; node.strokeLeftWeight = w[3];
      }
    }
    var ring = (st.shadow || []).filter(isRing)[0];
    if (ring && !st.border) {
      try { node.strokes = paint(ring.color); node.strokeAlign = ring.inset ? 'INSIDE' : 'OUTSIDE'; node.strokeWeight = ring.spread; } catch (e) { warn(n, 'ring', e); }
    } else if (ring && st.border) {
      var r2x = (st.shadow || []).filter(isRing);
      st.shadow = (st.shadow || []).filter(function (s) { return !isRing(s); }).concat(r2x.map(function (s) { return Object.assign({}, s, { blur: 0.01 }); }));
    }
    applyBlend(node, n, st);
  }
  function applyBlend(node, n, st) {
    var fx = effectsFor(st);
    if (fx.length) try { node.effects = fx; } catch (e) { warn(n, 'effects', e); }
    if (st.opacity !== undefined && st.opacity < 1) node.opacity = st.opacity;
  }

  // ---- naming / components ----------------------------------------------------

  // Normalize a node's role (preferred) else tag to a component-map category key.
  // Conservative: only emit a category we actually understand, so a stray role can
  // never silently divert a node to the wrong component.
  var ROLE_CATEGORY = {
    button: 'button', link: 'link', textbox: 'input', combobox: 'input',
    checkbox: 'checkbox', radio: 'radio', navigation: 'nav', tab: 'tab',
    menuitem: 'menuitem', list: 'list', listitem: 'listitem', img: 'img',
    heading: 'heading', banner: 'banner', contentinfo: 'contentinfo', region: 'card'
  };
  var TAG_CATEGORY = {
    button: 'button', a: 'link', input: 'input', textarea: 'input',
    select: 'input', nav: 'nav', img: 'img'
  };
  // A ".name" key maps the elements whose class list has that class (the page's own
  // components), ahead of role and tag; the first listed class key that matches wins.
  var CLASS_KEYS = Object.keys(components).filter(function (k) { return k.charAt(0) === '.' && k.length > 1; });
  function categoryOf(n) {
    if (n.cls && CLASS_KEYS.length) {
      for (var k = 0; k < CLASS_KEYS.length; k++) if (n.cls.indexOf(CLASS_KEYS[k].slice(1)) !== -1) return CLASS_KEYS[k];
    }
    if (n.role && ROLE_CATEGORY[n.role]) return ROLE_CATEGORY[n.role];
    if (n.tag && TAG_CATEGORY[n.tag]) return TAG_CATEGORY[n.tag];
    return null;
  }

  // [cap:<i>] <readable> [<flag tag>] — readable is axName, else role, else tag; the
  // root takes the page title and a master text its TEXT property's name. `extra`
  // carries a flag tag like "[capture:grid] div".
  function nameFor(n, extra) {
    var readable = (n.i === 0 && meta.title && meta.title.trim()) || (n.rep && n.rep.prop) ||
      (n.axName && n.axName.trim()) || n.role || n.tag || 'node';
    var label = '[cap:' + n.i + '] ' + readable;
    return extra ? label + ' ' + extra : label;
  }

  function textIn(node) {
    return node.type === 'TEXT' ? node : node.findOne(function (c) { return c.type === 'TEXT'; });
  }
  async function loadFontsOf(txt) {
    var names = txt.fontName === figma.mixed
      ? txt.getRangeAllFontNames(0, txt.characters.length) : [txt.fontName];
    for (var j = 0; j < names.length; j++) await figma.loadFontAsync(names[j]);
  }

  async function instantiate(n, st, category, componentId) {
    var comp = await figma.getNodeByIdAsync(componentId);
    if (!comp || typeof comp.createInstance !== 'function') return null;
    var instance = comp.createInstance();
    instance.resize(size(n.rect.w), size(n.rect.h));
    if (n.text && n.text.trim()) {
      var txt = textIn(instance);
      if (txt) {
        try {
          await loadFontsOf(txt);
          txt.characters = n.text;
        } catch (e) { warn(n, 'instance text', e); }
      }
    }
    instance.name = nameFor(n);
    report.instantiated.push({ nodeId: instance.id, category: category, componentId: componentId });
    return instance;
  }

  // ---- repeats ------------------------------------------------------------------

  async function nodeAt(i) { return idMap[i] ? await figma.getNodeByIdAsync(idMap[i]) : null; }

  // A later group member's root: an instance of the master's component, or null when
  // the master is missing (the member is then built as a plain subtree).
  async function repeatInstance(n) {
    var main = await nodeAt(n.rep.m);
    if (!main || main.type !== 'COMPONENT') return null;
    var instance = main.createInstance();
    instance.resize(size(n.rect.w), size(n.rect.h));
    instance.name = nameFor(n);
    report.instantiated.push({ nodeId: instance.id, category: 'repeat', componentId: main.id });
    return instance;
  }

  function isRepeatComponent(node) {
    return !!node && report.components.some(function (c) { return c.nodeId === node.id; });
  }

  // The layer of n's instance (rep.in) that mirrors master layer rep.src: the master
  // layer's child-index path under its component, followed from the instance. Overrides
  // a differing text through its TEXT property, else directly. Null when the member root
  // is not a repeat instance (the node is built normally); false when the instance has no
  // such layer.
  async function instanceLayer(n) {
    var host = await nodeAt(n.rep.in);
    if (!host || host.type !== 'INSTANCE') return null;
    var main = await host.getMainComponentAsync();
    if (!isRepeatComponent(main)) return null;
    var path = [], cur = await nodeAt(n.rep.src);
    while (cur && cur.id !== main.id) {
      var up = cur.parent, at = -1;
      if (up) for (var j = 0; j < up.children.length; j++) if (up.children[j].id === cur.id) at = j;
      path.unshift(at);
      cur = up;
    }
    var twin = cur ? host : null;
    for (var q = 0; twin && q < path.length; q++) twin = (twin.children || [])[path[q]] || null;
    if (!twin) { warn(n, 'instance layer', 'no match for [cap:' + n.rep.src + ']'); return false; }
    var txt = isText(n) ? textIn(twin) : null;
    if (txt && txt.characters !== n.text) {
      try {
        await loadFontsOf(txt);
        var key = propKeys[n.rep.src], values = {};
        if (key) { values[key] = n.text; host.setProperties(values); }
        else txt.characters = n.text;
      } catch (e) { warn(n, 'text override', e); }
    }
    return twin;
  }

  // Bind a master text to a new TEXT property on its component (rep.c). A text inside a
  // nested instance can't hold a reference; members override it directly.
  async function bindTextProperty(n, node) {
    try {
      var comp = await nodeAt(n.rep.c), txt = node.type === 'INSTANCE' ? null : textIn(node);
      if (!isRepeatComponent(comp) || !txt) return;
      var key = comp.addComponentProperty(n.rep.prop, 'TEXT', n.text);
      txt.componentPropertyReferences = { characters: key };
      propKeys[n.i] = key;
    } catch (e) { warn(n, 'text property', e); }
  }

  // ---- sizing -------------------------------------------------------------------

  var SIZING = ['layoutSizingHorizontal', 'layoutSizingVertical'];
  var PIN = { l: 'MIN', t: 'MIN', r: 'MAX', b: 'MAX', lr: 'STRETCH', tb: 'STRETCH', c: 'CENTER' };

  // A parent hugging the axis a child is about to fill goes FIXED at its captured size,
  // so the fill has a definite slot and the parent keeps the size the page gave it.
  function unhug(p, rect, axis) {
    if (p[SIZING[axis]] !== 'HUG') return;
    var other = SIZING[1 - axis], keep = p[other];
    p.resize(axis ? p.width : size(rect.w), axis ? size(rect.h) : p.height);
    p[SIZING[axis]] = 'FIXED';
    if (p[other] !== keep) p[other] = keep;
  }

  // ---- placement --------------------------------------------------------------

  // CSS matrix(a,b,c,d,e,f) maps x' = a·x + c·y + e, y' = b·x + d·y + f; Figma's
  // Transform is row-major [[a,b,tx],[c,d,ty]] with x' = a·x + b·y + tx, so the CSS
  // b/c swap rows.
  function setTransform(node, xf, x, y) {
    if (xf) node.relativeTransform = [[xf[0], xf[2], x + xf[4]], [xf[1], xf[3], y + xf[5]]];
    else { node.x = x; node.y = y; }
  }
  function isPureRotation(xf) {
    return Math.abs(xf[0] - xf[3]) < 1e-3 && Math.abs(xf[1] + xf[2]) < 1e-3 &&
      Math.abs(xf[0] * xf[0] + xf[1] * xf[1] - 1) < 1e-3;
  }
  // CSS rotates clockwise (y-down); Figma's `rotation` is counter-clockwise degrees.
  function rotationOf(xf) { return -Math.atan2(xf[1], xf[0]) * 180 / Math.PI; }

  // The walker's 3D part, in Figma's fixed order, about the CSS transform-origin (px of the
  // node's box; the centre when absent). The parent frame takes the page's perspective once a
  // child tilts: a perspective with nothing tilted under it changes nothing.
  // preserve-3d with no perspective is a viewer infinitely far away; scene3d needs a distance
  // (0 collapses the render), and from this far the picture is the same to the pixel.
  var NO_PERSPECTIVE = 1e6;
  function set3d(node, t, parent, scene) {
    var v = { type: 'FIXED_ORDER', translateZ: t.translateZ, rotateX: t.rotateX, rotateY: t.rotateY, rotateZ: t.rotateZ };
    if (t.backfaceVisible === false) v.backfaceVisible = false;
    node.transform3d = v;
    if (t.origin) node.transformOrigin = { x: { unit: 'PIXELS', value: t.origin[0] }, y: { unit: 'PIXELS', value: t.origin[1] } };
    if (scene && parent && 'scene3d' in parent && !parent.scene3d) {
      parent.scene3d = { perspective: scene.perspective || NO_PERSPECTIVE, preserve3d: !!scene.preserve3d };
    }
  }

  var MIN_MAX = [['minW', 'minWidth'], ['maxW', 'maxWidth'], ['minH', 'minHeight'], ['maxH', 'maxHeight']];

  // A column whose in-flow children all stretch across it, except ones its auto margins centre
  // (margin: 0 auto) or push to the end, aligns its children there.
  var autoAlign = {};
  (function () {
    var side = {}, ok = {};
    spec.nodes.forEach(function (c) {
      var s = c.styles || {};
      if (c.parent < 0 || s.position === 'absolute' || s.position === 'fixed' || ok[c.parent] === false) return;
      var w = (s.sz || ['auto'])[0];
      var stretches = (w === 'auto' || w === 'pct') && (s.display || '').indexOf('inline') !== 0 &&
        ['auto', 'normal', 'stretch'].indexOf(s.alignSelf || 'auto') !== -1;
      if (s.mx) {
        if (side[c.parent] && side[c.parent] !== s.mx) ok[c.parent] = false;
        else side[c.parent] = s.mx;
      } else if (!stretches) ok[c.parent] = false;
    });
    Object.keys(side).forEach(function (p) { if (ok[p] !== false) autoAlign[p] = side[p] === 'c' ? 'CENTER' : 'MAX'; });
  })();

  // ---- main loop --------------------------------------------------------------

  for (var k = 0; k < spec.nodes.length; k++) {
    var n = spec.nodes[k];
    var st = n.styles || {};

    var loose = false;
    if (n.rep && n.rep.src !== undefined) {
      var twin = await instanceLayer(n);
      if (twin) {
        idMap[n.i] = twin.id;
        rectMap[n.i] = n.rect;
        layoutMap[n.i] = { mode: 'NONE' };
        report.created++;
        continue;
      }
      loose = twin === false;
    }

    var parentFigmaId = n.parent >= 0 ? idMap[n.parent] : null;
    var p = parentFigmaId ? await figma.getNodeByIdAsync(parentFigmaId) : null;
    // An instance subtree is structurally frozen — appendChild into it throws. Children
    // of an instantiated node, and an unmatched layer of a repeat instance, stay at
    // their absolute rect instead.
    var canAppend = !!(p && 'appendChild' in p && p.type !== 'INSTANCE') && !loose;
    var pl = (canAppend && layoutMap[n.parent]) || { mode: 'NONE' };
    var pr = (canAppend && rectMap[n.parent]) || { x: 0, y: 0 };
    var autoParent = canAppend && pl.mode !== 'NONE';
    var positioned = st.position === 'absolute' || st.position === 'fixed';
    var inFlow = autoParent && !positioned;
    var pureRotation = n.xf ? isPureRotation(n.xf) : false;

    // fill[axis], axis 0 = width, 1 = height: the node takes its slot's size on that axis.
    var sz = st.sz || ['auto', 'auto'];
    var inlineLevel = (st.display || '').indexOf('inline') === 0;
    var fill = [false, false];
    if (inFlow) {
      var pi = pl.mode === 'HORIZONTAL' ? 0 : 1, ci = 1 - pi;
      var selfStretches = ['auto', 'normal', 'stretch'].indexOf(st.alignSelf || 'auto') !== -1;
      var parentStretches = ['normal', 'stretch'].indexOf(pl.alignItems || 'normal') !== -1;
      fill[pi] = st.flexGrow > 0 || sz[pi] === 'pct';
      fill[ci] = (sz[ci] === 'auto' || sz[ci] === 'pct') && selfStretches && parentStretches && !inlineLevel;
    }

    var node = null, kind = null;
    var layoutReason = null, imageReason = null, imageDetail = null;
    var layout = { mode: 'NONE' };
    var primaryGap = 0;

    // 0. repeat instance
    if (n.rep && n.rep.m !== undefined && n.rep.m !== n.i) {
      try { node = await repeatInstance(n); }
      catch (e) { warn(n, 'repeat instance', e); node = null; }
      if (node) kind = 'repeat';
    }

    // 1. component instance — a mapped group root or master layer stays one, so the
    // group's members follow it
    var category = (n.iframe === 'cross-origin') ? null : categoryOf(n);
    var componentId = category ? components[category] : null;
    if (!node && componentId) {
      try { node = await instantiate(n, st, category, componentId); }
      catch (e) { warn(n, 'instantiate ' + category, e); node = null; }
      if (node) kind = 'instance';
    }

    // 2. cross-origin iframe placeholder
    if (!node && n.iframe === 'cross-origin') {
      node = figma.createFrame();
      kind = 'placeholder';
      applyLayout(node, st, 'NONE', size(n.rect.w), size(n.rect.h));
      node.fills = paint(st.bg);
      node.name = nameFor(n, n.origin ? '[capture:iframe ' + n.origin + ']' : '[capture:iframe]');
    }

    // 3. text — a TextNode's fills are its glyph color, so box paint goes on a
    // HORIZONTAL wrapper frame that owns the node's identity; the text sits inside,
    // over an svg background mounted as an absolute child when the asset is vector.
    if (!node && isText(n)) {
      var text = await buildText(n, st);
      if (hasBoxPaint(n, st)) {
        node = figma.createFrame();
        kind = 'textbox';
        layout = { mode: 'HORIZONTAL' };
        primaryGap = applyLayout(node, st, 'HORIZONTAL', size(n.rect.w), size(n.rect.h));
        var flexBox = /flex/.test(st.display || '');
        node.primaryAxisAlignItems = st.textAlign === 'center' ? 'CENTER' : st.textAlign === 'right' || st.textAlign === 'end' ? 'MAX'
          : flexBox ? primaryAlign(st.justifyContent) : 'MIN';
        node.counterAxisAlignItems = n.tag === 'button' || (n.lines || 1) === 1 && !flexBox && n.rect.h <= (st.lineHeight || (st.fontSize || 16) * 1.3) + (st.padding ? st.padding[0] + st.padding[2] : 0) + 6
          ? 'CENTER' : flexBox ? counterAlign(st.alignItems, 'HORIZONTAL') : 'MIN';
        var svgBg = null;
        try { svgBg = svgNodeFor(n, size(n.rect.w), size(n.rect.h)); }
        catch (e) { warn(n, 'createNodeFromSvg', e); imageReason = 'image'; imageDetail = 'decode'; }
        var boxFills = fillsFor(n, st, !!svgBg || !!imageReason);
        node.fills = boxFills.fills;
        if (boxFills.error) { imageReason = 'image'; imageDetail = boxFills.error; }
        applyBox(node, n, st);
        if (svgBg) {
          node.appendChild(svgBg);
          svgBg.layoutPositioning = 'ABSOLUTE';
          svgBg.x = 0; svgBg.y = 0;
          svgBg.name = '[cap:' + n.i + '] svg';
        }
        node.appendChild(text);
        text.name = '[cap:' + n.i + '] text';
        if (/^(vertical|sideways)/.test(st.writingMode || '')) {
          // Vertical writing in a box: the text turns a quarter and auto layout places its turned bounds.
          text.textAutoResize = 'WIDTH_AND_HEIGHT';
          text.rotation = st.writingMode === 'sideways-lr' ? 90 : -90;
        } else if ((n.lines || 1) > 1) {
          var pad = st.padding || [0, 0, 0, 0];
          text.resize(size(n.rect.w - pad[1] - pad[3]), size(n.rect.h - pad[0] - pad[2]));
          text.textAutoResize = 'HEIGHT';
          try { text.layoutSizingHorizontal = 'FILL'; } catch (e) { warn(n, 'text layoutSizing', e); }
        } else {
          text.textAutoResize = 'WIDTH_AND_HEIGHT';
        }
      } else if (/^(vertical|sideways)/.test(st.writingMode || '')) {
        // Vertical writing: the line runs down the captured box (sideways-lr: up it), so the
        // text turns a quarter inside a frame that keeps the box.
        node = figma.createFrame();
        kind = 'frame';
        node.fills = [];
        node.clipsContent = false;
        node.resize(size(n.rect.w), size(n.rect.h));
        text.textAutoResize = 'WIDTH_AND_HEIGHT';
        node.appendChild(text);
        text.name = '[cap:' + n.i + '] text';
        var up = st.writingMode === 'sideways-lr';
        text.rotation = up ? 90 : -90;
        var along = st.textAlign === 'center' ? (n.rect.h - text.width) / 2 : st.textAlign === 'end' || st.textAlign === 'right' ? n.rect.h - text.width : 0;
        var across = (n.rect.w - text.height) / 2;
        // Turned -90 about its corner, the text spans x - height..x and y..y + width.
        text.x = up ? across : across + text.height;
        text.y = up ? n.rect.h - along : along;
        applyBlend(node, n, st);
      } else {
        node = text;
        kind = 'text';
        applyBlend(node, n, st);
      }
    }

    // 4. inline svg / svg asset; a tiled svg background repeats at its tile size
    var tile = n.image && n.image.mode === 'TILE' && n.image.tile, ta = tile && assets[n.image.asset];
    if (tile && ta && ta.w && ta.h && (!tile.w || !tile.h)) {
      // An auto side of background-size keeps the image's own proportions.
      tile = Object.assign({}, tile, { w: tile.w || (tile.h ? ta.w * tile.h / ta.h : ta.w), h: tile.h || (tile.w ? ta.h * tile.w / ta.w : ta.h) });
    }
    if (!node && tile && tile.w > 0 && tile.h > 0 && ta && ta.kind === 'svg') {
      try {
        var proto = svgNodeFor(n, tile.w, tile.h);
        if (proto) {
          var rxp = tile.repeat !== 'repeat-y' && tile.repeat !== 'no-repeat', ryp = tile.repeat !== 'repeat-x' && tile.repeat !== 'no-repeat';
          var x0 = rxp ? (((tile.x || 0) % tile.w) + tile.w) % tile.w : (tile.x || 0), y0 = ryp ? (((tile.y || 0) % tile.h) + tile.h) % tile.h : (tile.y || 0);
          if (rxp && x0 > 0) x0 -= tile.w;
          if (ryp && y0 > 0) y0 -= tile.h;
          var cols = rxp ? Math.ceil((n.rect.w - x0) / tile.w) : 1, rows = ryp ? Math.ceil((n.rect.h - y0) / tile.h) : 1;
          if (cols * rows <= 400) {
            node = figma.createFrame();
            kind = 'svg';
            node.resize(size(n.rect.w), size(n.rect.h));
            node.fills = st.bg ? paint(st.bg) : [];
            node.clipsContent = true;
            for (var ty = 0; ty < rows; ty++) for (var tx = 0; tx < cols; tx++) {
              var t = tx || ty ? proto.clone() : proto;
              node.appendChild(t);
              t.x = x0 + tx * tile.w; t.y = y0 + ty * tile.h;
              t.name = '[cap:' + n.i + '] tile ' + (ty * cols + tx + 1);
            }
            applyBox(node, n, st);
          } else { proto.remove(); warn(n, 'tile', cols * rows + ' tiles; drawn once, stretched'); }
        }
      } catch (e) { warn(n, 'createNodeFromSvg', e); node = null; imageReason = 'image'; imageDetail = 'decode'; }
    }
    if (!node && n.image) {
      try {
        node = svgNodeFor(n, size(n.rect.w), size(n.rect.h));
        if (node) {
          kind = 'svg';
          if (st.bg) node.fills = paint(st.bg);
          applyBox(node, n, st);
          node.clipsContent = clips(st);
        }
      } catch (e) {
        warn(n, 'createNodeFromSvg', e);
        node = null; imageReason = 'image'; imageDetail = 'decode';
      }
    }

    // 5. frame
    if (!node) {
      var master = !!(n.rep && n.rep.m === n.i);
      node = master ? figma.createComponent() : figma.createFrame();
      kind = 'frame';
      if (master) report.components.push({ nodeId: node.id, name: n.rep.name });
      layout = layoutFor(n, st);
      layoutReason = layout.reason || null;
      primaryGap = applyLayout(node, st, layout.mode, size(n.rect.w), size(n.rect.h));
      if (layout.mode === 'VERTICAL' && autoAlign[n.i] && node.counterAxisAlignItems === 'MIN') node.counterAxisAlignItems = autoAlign[n.i];
      var frameFills = fillsFor(n, st, !!imageReason);
      node.fills = frameFills.fills;
      if (frameFills.error) { imageReason = 'image'; imageDetail = frameFills.error; }
      applyBox(node, n, st);
      if (n.parent === -1) {
        // The page: a browser paints the root's background, else the body's, else white, and
        // shows only what falls inside the viewport's width.
        if (!node.fills.length) {
          var body = spec.nodes.filter(function (b) { return b.parent === n.i && b.tag === 'body'; })[0];
          node.fills = body && body.styles && body.styles.bg ? paint(body.styles.bg) : [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
        }
        node.clipsContent = true;
        // The page and width it shows, so a later import of that page finds this screen
        // and patches it instead (figma_capture.py existing_eval). Shared data: no manifest id needed.
        try { node.setSharedPluginData('figma_cdp', 'capture', JSON.stringify({ url: meta.url || '', width: Math.round((meta.viewport && meta.viewport.w) || n.rect.w) })); } catch (e) {}
      }
    }

    // One reason per node: image error, then layout demotion, then the walker's own
    // flag, then an in-flow transform Auto Layout can't express.
    var xfReason = (inFlow && n.xf && !pureRotation) ? 'transform' : null;
    var reason = imageReason || layoutReason || flaggedIdx[n.i] || xfReason || null;
    if (node.type === 'COMPONENT') node.name = n.rep.name;
    else if (kind !== 'instance' && kind !== 'repeat' && kind !== 'placeholder') {
      node.name = reason
        ? nameFor(n, '[capture:' + reason + (imageDetail ? ' ' + imageDetail : '') + '] ' + (n.tag || kind))
        : nameFor(n);
    }
    if (reason) report.flagged.push({ nodeId: node.id, reason: reason });

    idMap[n.i] = node.id;
    rectMap[n.i] = n.rect;
    var nodeLayout = layoutMap[n.i] = layout.mode !== 'NONE'
      ? { mode: layout.mode, alignItems: kind === 'textbox' ? 'center' : (st.alignItems || 'normal'), primaryGap: primaryGap,
          justify: st.justifyContent || 'normal' }
      : { mode: 'NONE' };
    var pad0 = st.padding || [0, 0, 0, 0];
    var bw0 = st.border ? (typeof st.border.w === 'number' ? st.border.w : st.border.w[0]) : 0;
    edgeMap[n.i] = { y: n.rect.y + pad0[0] + bw0, x: n.rect.x + pad0[3] + bw0, started: false };
    report.created++;

    if (canAppend && inFlow && pl.mode === 'VERTICAL' && /^(normal|flex-start|start)$/.test(pl.justify || 'normal') && edgeMap[n.parent]) {
      var e0 = edgeMap[n.parent];
      var gapY = n.rect.y - e0.y - (e0.started ? 2 : 1) * (pl.primaryGap || 0);
      if (gapY > 0.5) {
        var spacer = figma.createFrame();
        spacer.name = 'spacer'; spacer.fills = []; spacer.resize(1, gapY);
        p.appendChild(spacer);
      }
      e0.y = Math.max(e0.y, n.rect.y + n.rect.h); e0.started = true;
    } else if (canAppend && inFlow && pl.mode === 'HORIZONTAL' && /^(normal|flex-start|start)$/.test(pl.justify || 'normal') && edgeMap[n.parent] && !n.xf) {
      var e1 = edgeMap[n.parent];
      var gapX = n.rect.x - e1.x - (e1.started ? 2 : 1) * (pl.primaryGap || 0);
      if (gapX > 0.5 && gapX < 400) {
        var hsp = figma.createFrame();
        hsp.name = 'spacer'; hsp.fills = []; hsp.resize(gapX, 1);
        p.appendChild(hsp);
      }
      e1.x = Math.max(e1.x, n.rect.x + n.rect.w); e1.started = true;
    }
    if (canAppend) {
      p.appendChild(node);
      if (!node.parent || node.parent.id !== p.id) warn(n, 'appendChild', 'reparent failed');
    }

    // Per-axis sizing, set once the node sits in its parent. A text's auto-resize is its
    // HUG/FIXED: wrapped text keeps its captured width; only its width ever FILLs. Other
    // nodes: FILL from fill[]; HUG where the source size is auto and the node is an
    // auto-layout frame with children (a single-line textbox hugs its width too) — never
    // an auto width a non-auto-layout parent gave a block, an axis pinned at both edges,
    // nor a wrapping row's width; else FIXED at the captured rect. A frame's HUG waits in
    // captureLayout until an in-flow child lands (positioned children alone would collapse
    // it); a repeat instance hugs where its master does.
    var hug = [false, false];
    var repeatMain = kind === 'repeat' ? await nodeAt(n.rep.m) : null;
    if (kind === 'text') {
      fill[1] = false;
      if ((n.lines || 1) > 1 || fill[0]) {
        node.resize(size(n.rect.w), size(n.rect.h));
        node.textAutoResize = 'HEIGHT';
      } else {
        node.textAutoResize = 'WIDTH_AND_HEIGHT';
      }
    } else {
      var pin = st.pin || ['l', 't'];
      var frameHugs = kind === 'frame' && !!n.kids && node.layoutMode !== 'NONE';
      for (var ax = 0; ax < 2; ax++) {
        if (repeatMain) { hug[ax] = !fill[ax] && repeatMain[SIZING[ax]] === 'HUG'; continue; }
        if (fill[ax] || sz[ax] !== 'auto' || (ax === 0 && node.layoutWrap === 'WRAP')) continue;
        if (!(frameHugs || (kind === 'textbox' && (ax === 1 || (n.lines || 1) === 1)))) continue;
        if (kind === 'textbox' && text) {
          var pd = st.padding || [0, 0, 0, 0], bwx = st.border ? (typeof st.border.w === 'number' ? st.border.w : 0) * 2 : 0;
          var natural = ax === 1 ? text.height + pd[0] + pd[2] + bwx : text.width + pd[1] + pd[3] + bwx;
          if ((ax === 1 ? n.rect.h : n.rect.w) > natural + 3) continue;
        }
        hug[ax] = positioned ? pin[ax].length === 1 : (ax === 1 || inFlow || inlineLevel);
      }
    }
    if (kind === 'frame' && (hug[0] || hug[1])) { nodeLayout.hug = hug; hug = [false, false]; }
    for (var a2 = 0; a2 < 2; a2++) {
      if (!fill[a2] && !hug[a2]) continue;
      try {
        if (fill[a2]) unhug(p, rectMap[n.parent], a2);
        node[SIZING[a2]] = fill[a2] ? 'FILL' : 'HUG';
      } catch (e) { warn(n, SIZING[a2], e); }
    }
    var pending = inFlow && pl.hug;
    for (var a3 = 0; pending && a3 < 2; a3++) {
      if (!pending[a3]) continue;
      pending[a3] = false;
      if (!fill[a3]) try { p[SIZING[a3]] = 'HUG'; } catch (e) { warn(n, 'parent ' + SIZING[a3], e); }
    }

    var rx = canAppend ? n.rect.x - pr.x : n.rect.x;
    var ry = canAppend ? n.rect.y - pr.y : n.rect.y;
    if (inFlow) {
      if (n.xf && pureRotation) {
        var deg = rotationOf(n.xf);
        if (Math.abs(deg) > 1e-6) try { node.rotation = deg; } catch (e) { warn(n, 'rotation', e); }
      }
    } else {
      if (autoParent) try { node.layoutPositioning = 'ABSOLUTE'; } catch (e) { warn(n, 'layoutPositioning', e); }
      try { setTransform(node, n.xf, rx, ry); } catch (e) { warn(n, 'transform', e); }
      if (canAppend && st.pin) {
        try { node.constraints = { horizontal: PIN[st.pin[0]], vertical: PIN[st.pin[1]] }; }
        catch (e) { warn(n, 'constraints', e); }
      }
    }

    if (n.scene) sceneMap[n.i] = n.scene;
    if (n.xf3) try { set3d(node, n.xf3, canAppend ? p : null, sceneMap[n.parent]); } catch (e) { warn(n, 'transform3d', e); }

    if (n.rep && n.rep.prop) await bindTextProperty(n, node);

    if (autoParent || layout.mode !== 'NONE') {
      for (var m = 0; m < MIN_MAX.length; m++) {
        var v = st[MIN_MAX[m][0]];
        if (v !== undefined) try { node[MIN_MAX[m][1]] = v; } catch (e) { warn(n, MIN_MAX[m][1], e); }
      }
    }
  }

  return { created: report.created, flagged: report.flagged, fontsFallenBack: report.fontsFallenBack,
    instantiated: report.instantiated, components: report.components, warnings: report.warnings,
    batchDone: spec.nodes.length };
})()
