// A stub Figma Plugin API for offline runs: the importer smoke run (tests/import_replay.js),
// the perch stub's `figma` global when PERCH_STUB_FIGMA=full, and the eval seeds/scorers
// (tests/eval/offline_test.py). It records a node tree and enforces the rules of the real
// sandbox that scripts most often break: fonts loaded before fontName/characters, FILL
// sizing only inside an auto-layout parent, HUG only on auto-layout frames and text,
// ABSOLUTE positioning only inside auto layout, component properties added on and read from
// the set rather than a variant, no property references inside an instance, and no removing
// the current page. `figma._stats.variantDefReads` counts reads of componentPropertyDefinitions
// on a variant, which throw as in Figma; `figma._unloadFonts()` forgets loaded fonts, as a new
// session in the tab would. Prototyping follows what probes of the real API showed: reactions are
// set only through setReactionsAsync, an instance without its own reactions reads its main
// component's and its own replace them (an empty list too), a destination must exist on the
// source's page (CHANGE_TO only from an instance or inside a variant), removing a node drops the
// reactions and flow starting points that point at it, SET_VARIABLE / CONDITIONAL and a second variable mode are refused (free plan), the
// overlay settings are read-only and ignore assignments, and a page's flowStartingPoints is set whole.
// figma.on / page.on take handlers (currentpagechange fires on setCurrentPageAsync), and
// `figma._nodeChange([{node, origin}])` fires a nodechange on the current page, as an edit would.
// `figma._createCode(type)` adds a code layer (CODE_INSTANCE) or spec (SPEC_BLOCK) to the current page.
//
//   const { createFigma } = require('./figma_stub');
//   global.figma = createFigma();
'use strict';

const CONTAINERS = { DOCUMENT: 1, PAGE: 1, FRAME: 1, COMPONENT: 1, COMPONENT_SET: 1, INSTANCE: 1, GROUP: 1, SECTION: 1 };
// Types findAllWithCriteria's own validation doesn't list (code layers), though findAll returns them.
const NO_CRITERIA = { CODE_INSTANCE: 1, NATIVE_CODE_LAYER_INSTANCE: 1, CODE_EMBED: 1 };
const CHILD_API = { appendChild: 1, insertChild: 1, findAll: 1, findOne: 1, findChildren: 1, findAllWithCriteria: 1 };
const DEFAULT_NAME = { FRAME: 'Frame', TEXT: 'Text', RECTANGLE: 'Rectangle', ELLIPSE: 'Ellipse', COMPONENT: 'Component',
  COMPONENT_SET: 'Component set', INSTANCE: 'Instance', PAGE: 'Page', GROUP: 'Group', VECTOR: 'Vector', SECTION: 'Section' };
const solid = (r, g, b) => [{ type: 'SOLID', visible: true, opacity: 1, blendMode: 'NORMAL', color: { r, g, b } }];
const OVERLAY = { overlayPositionType: 'CENTER', overlayBackground: { type: 'NONE' }, overlayBackgroundInteraction: 'NONE' };
// 3D transforms as the live API validates them (tests/probes/transform3d.js).
const T3D_KEYS = ['translateZ', 'rotateX', 'rotateY', 'rotateZ'];
const invalid = (prop, issues) => new Error('in set_' + prop + ': Property "' + prop + '" failed validation: ' + issues.join('\n'));
function transform3d(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid('transform3d', ['Expected object, received ' + (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)]);
  if (v.type === 'NONE') return { type: 'NONE' };
  if (v.type !== 'FIXED_ORDER') throw invalid('transform3d', ['Expected .type to be one of the following: NONE, FIXED_ORDER']);
  const issues = T3D_KEYS.filter((k) => typeof v[k] !== 'number').map((k) => 'Required value missing at .' + k);
  const extra = Object.keys(v).filter((k) => k !== 'type' && T3D_KEYS.indexOf(k) === -1 && k !== 'backfaceVisible' && k !== 'visible');
  if (extra.length) issues.push('Unrecognized key' + (extra.length > 1 ? 's' : '') + ': ' + extra.map((k) => '"' + k + '"').join(', '));
  if (issues.length) throw invalid('transform3d', issues);
  return Object.assign({ backfaceVisible: true, visible: true }, v);
}
function scene3d(v) {
  if (v === null) return null;
  const issues = [['perspective', 'number'], ['preserve3d', 'boolean']].filter(([k, t]) => typeof v[k] !== t).map(([k]) => 'Required value missing at .' + k);
  if (issues.length) throw invalid('scene3d', issues);
  return Object.assign({ visible: true }, v);
}
function transformOrigin(v) {
  const issues = ['x', 'y'].filter((k) => !v || typeof v[k] !== 'object').map((k) => 'Expected object, received ' + typeof (v && v[k]) + ' at .' + k);
  if (issues.length) throw invalid('transformOrigin', issues);
  return v;
}
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function createFigma() {
  let nextId = 1, propSeq = 1;
  const byId = {};
  const loadedFonts = {};
  const variables = {}, collections = {};
  const styles = [];
  const stats = { variantDefReads: 0 };
  const styleOf = (id, type) => {
    const s = styles.find((x) => x.id === id && !x.removed);
    if (!s || (type && s.type !== type)) throw new Error('no ' + (type || '') + ' style ' + id);
    return s;
  };
  const mixed = Symbol('mixed');
  // Event handlers by target ('figma' or a page id) and event name: figma.on and page.on.
  const handlers = {};
  const on = (target, name, fn) => { (handlers[target + ' ' + name] = handlers[target + ' ' + name] || []).push(fn); };
  const off = (target, name, fn) => { const h = handlers[target + ' ' + name] || []; if (h.indexOf(fn) !== -1) h.splice(h.indexOf(fn), 1); };
  const emit = (target, name, ev) => (handlers[target + ' ' + name] || []).slice().forEach((fn) => fn(ev));
  let currentPage = null;
  const isAL = (n) => n && n.layoutMode && n.layoutMode !== 'NONE';

  function makeNode(type) {
    const id = (type === 'PAGE' || type === 'DOCUMENT' ? '0:' : '1:') + nextId++;
    const t = { id, type, name: DEFAULT_NAME[type] || type, parent: null, removed: false, visible: true,
      x: 0, y: 0, width: 100, height: 100, opacity: 1, rotation: 0,
      constraints: { horizontal: 'MIN', vertical: 'MIN' }, layoutPositioning: 'AUTO', layoutGrow: 0, layoutAlign: 'INHERIT',
      componentPropertyReferences: null, boundVariables: {}, fillStyleId: '', effects: [], strokes: [], strokeWeight: 1,
      _reactions: null };
    if (type !== 'PAGE' && type !== 'DOCUMENT' && type !== 'SECTION') {
      t.transform3d = { type: 'NONE' };
      t.transformOrigin = { x: { unit: 'PERCENT', value: 50 }, y: { unit: 'PERCENT', value: 50 } };
    }
    if (CONTAINERS[type]) t.children = [];
    if (type === 'FRAME' || type === 'COMPONENT' || type === 'COMPONENT_SET' || type === 'INSTANCE') {
      Object.assign(t, { layoutMode: 'NONE', itemSpacing: 0, paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0,
        scene3d: null, primaryAxisSizingMode: 'AUTO', counterAxisSizingMode: 'AUTO', primaryAxisAlignItems: 'MIN', counterAxisAlignItems: 'MIN',
        layoutWrap: 'NO_WRAP', cornerRadius: 0, clipsContent: type !== 'COMPONENT_SET',
        fills: type === 'FRAME' ? solid(1, 1, 1) : [] });
      t._sizing = { h: 'FIXED', v: 'FIXED' };
    }
    if (type === 'TEXT') Object.assign(t, { characters: '', fontName: { family: 'Inter', style: 'Regular' }, fontSize: 12,
      textAutoResize: 'WIDTH_AND_HEIGHT', fills: solid(0, 0, 0), _sizing: { h: 'HUG', v: 'HUG' } });
    if (type === 'RECTANGLE' || type === 'ELLIPSE' || type === 'VECTOR') Object.assign(t, { fills: solid(0.85, 0.85, 0.85), cornerRadius: 0, _sizing: { h: 'FIXED', v: 'FIXED' } });
    if (type === 'COMPONENT' || type === 'COMPONENT_SET') t._props = {};
    if (type === 'PAGE') { delete t.constraints; delete t._reactions; t.flowStartingPoints = []; }

    const api = {
      appendChild(c) { insert(proxy, c, t.children.length); },
      on(name, fn) { on(id, name, fn); },
      off(name, fn) { off(id, name, fn); },
      insertChild(i, c) { insert(proxy, c, i); },
      remove() {
        if (type === 'PAGE' && proxy === currentPage) throw new Error('Cannot remove the current page');
        if (t.parent) t.parent.children.splice(t.parent.children.indexOf(proxy), 1);
        markRemoved(proxy);
        dropLinks();
      },
      // As in Figma, resizing an auto-layout frame fixes both its sizing modes (gotchas #12).
      resize(w, h) { t.width = w; t.height = h; if (t.layoutMode && t.layoutMode !== 'NONE') { t.primaryAxisSizingMode = 'FIXED'; t.counterAxisSizingMode = 'FIXED'; } },
      resizeWithoutConstraints(w, h) { t.width = w; t.height = h; },
      rescale(s) { t.width *= s; t.height *= s; },
      findAll(fn) { const out = []; walk(proxy, (n) => { if (n !== proxy && (!fn || fn(n))) out.push(n); }); return out; },
      findOne(fn) { let hit = null; walk(proxy, (n) => { if (!hit && n !== proxy && fn(n)) hit = n; }); return hit; },
      findChildren(fn) { return t.children.filter((c) => !fn || fn(c)); },
      // Shared plugin data: any plugin, no manifest id needed.
      setSharedPluginData(ns, k, v) { (t._spd = t._spd || {})[ns + '/' + k] = String(v); },
      getSharedPluginData(ns, k) { return (t._spd && t._spd[ns + '/' + k]) || ''; },
      findAllWithCriteria(q) {
        (q.types || []).forEach((ty) => { if (NO_CRITERIA[ty]) throw new Error('in findAllWithCriteria: Property "criteria" failed validation: Invalid option at .types[0]'); });
        return api.findAll((n) => !q.types || q.types.indexOf(n.type) !== -1);
      },
      // The header of an image the size the settings ask for (a PNG's IHDR, a JPEG's SOF0), or an <svg> root.
      async exportAsync(s) {
        const c = (s && s.constraint) || { type: 'SCALE', value: 1 };
        const k = c.type === 'WIDTH' ? c.value / t.width : c.type === 'HEIGHT' ? c.value / t.height : c.value;
        const be = (n, bytes) => Math.round(n).toString(16).padStart(bytes * 2, '0');
        if (s && s.format === 'SVG') return Uint8Array.from(Buffer.from('<svg width="' + t.width + '" height="' + t.height + '" xmlns="http://www.w3.org/2000/svg"/>'));
        return Uint8Array.from(Buffer.from(s && s.format === 'JPG' ? 'ffd8ffc0001108' + be(t.height * k, 2) + be(t.width * k, 2)
          : '89504e470d0a1a0a0000000d49484452' + be(t.width * k, 4) + be(t.height * k, 4) + '0806000000', 'hex'));
      },
      getRangeAllFontNames() { return [t.fontName]; },
      setRangeFontName() {}, setRangeFontSize() {}, setRangeFills() {}, setRangeTextDecoration() {},
      async setFillStyleIdAsync(id) { const s = styleOf(id, 'PAINT'); t.fills = clone(s.paints); t.fillStyleId = id; },
      async setStrokeStyleIdAsync(id) { const s = styleOf(id, 'PAINT'); t.strokes = clone(s.paints); t.strokeStyleId = id; },
      async setTextStyleIdAsync(id) {
        const s = styleOf(id, 'TEXT');
        if (!loadedFonts[s.fontName.family + '/' + s.fontName.style]) throw new Error('setTextStyleIdAsync before loading the style font');
        Object.assign(t, { fontName: clone(s.fontName), fontSize: s.fontSize, lineHeight: clone(s.lineHeight), textStyleId: id });
      },
      setBoundVariable(field, v) { t.boundVariables[field] = v ? { type: 'VARIABLE_ALIAS', id: v.id } : undefined; },
      createInstance() {
        if (type !== 'COMPONENT') throw new Error('createInstance is only on components');
        const inst = makeNode('INSTANCE');
        copyInto(proxy, inst);
        inst._raw.name = t.name.indexOf('=') !== -1 && t.parent && t.parent.type === 'COMPONENT_SET' ? t.parent.name : t.name;
        inst._raw._main = proxy;
        if (currentPage) currentPage.appendChild(inst);
        return inst;
      },
      async getMainComponentAsync() { return t._main && !t._main.removed ? t._main : null; },
      detachInstance() {
        if (type !== 'INSTANCE') throw new Error('detachInstance is only on instances');
        t.type = 'FRAME'; t._main = null;
        return proxy;
      },
      addComponentProperty(name, ptype, def) {
        if (type === 'COMPONENT' && t.parent && t.parent.type === 'COMPONENT_SET') throw new Error('Cannot add properties to a variant; add them to the component set');
        if (!t._props) throw new Error('addComponentProperty is only on components and component sets');
        const key = ptype === 'VARIANT' ? name : name + '#' + (propSeq++) + ':0';
        t._props[key] = { type: ptype, defaultValue: def };
        return key;
      },
      setProperties(values) {
        if (type !== 'INSTANCE') throw new Error('setProperties is only on instances');
        const main = t._main;
        const set = main && main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent : null;
        const variant = Object.assign({}, main ? main.variantProperties || {} : {});
        let swap = false;
        for (const k of Object.keys(values)) {
          if (set && k in variant) { variant[k] = values[k]; swap = true; continue; }
          t._overrides = t._overrides || {};
          t._overrides[k] = values[k];
        }
        if (swap) {
          const next = set.children.find((c) => Object.keys(variant).every((k) => (c.variantProperties || {})[k] === variant[k]));
          if (!next) throw new Error('No variant matches ' + JSON.stringify(variant));
          t._main = next;
        }
        for (const [k, v] of Object.entries(t._overrides || {})) {
          walk(proxy, (n) => {
            const r = n.componentPropertyReferences;
            if (!r || r.characters !== k) return;
            if (!loadedFonts[n.fontName.family + '/' + n.fontName.style]) throw new Error('in setProperties: Cannot write to node with unloaded font');
            n._raw.characters = v;
          });
        }
      },
      clone() { const c = makeNode(type); copyInto(proxy, c); if (t.parent) insert(t.parent, c, t.parent.children.indexOf(proxy) + 1); return c; },
      async loadAsync() { t._loaded = true; },
      async setReactionsAsync(rs) {
        if (type === 'PAGE' || type === 'DOCUMENT') throw new Error('setReactionsAsync is not on ' + type);
        if (!Array.isArray(rs)) throw new Error('reactions must be an array');
        for (const r of rs) {
          if (!r.trigger || !r.trigger.type) throw new Error('a reaction needs a trigger');
          if (r.action && r.actions) throw new Error('a reaction takes action or actions, not both');
          for (const a of r.actions || [r.action]) {
            if (!a || !a.type) throw new Error('an action needs a type');
            if (a.type === 'SET_VARIABLE' || a.type === 'CONDITIONAL') throw new Error('You cannot use ' + (a.type === 'SET_VARIABLE' ? 'Set Variable' : 'Conditional') + ' actions in Reactions with your current plan.');
            if (a.type !== 'NODE' || !a.destinationId) continue;
            const dest = byId[a.destinationId];
            const sourceOk = a.navigation !== 'CHANGE_TO' || type === 'INSTANCE' || inVariant(proxy);
            if (!dest || dest.removed || pageOf(dest) !== pageOf(proxy) || !sourceOk) {
              throw new Error('Reaction at index ' + rs.indexOf(r) + ' was invalid (destination ' + a.destinationId + ' was rejected)');
            }
          }
        }
        t._reactions = rs.map((r) => {
          const actions = clone(r.actions || [r.action]);
          return { trigger: clone(r.trigger), action: actions[0], actions };
        });
      },
    };

    const proxy = new Proxy(t, {
      has(target, k) {
        if (CHILD_API[k]) return !!target.children;
        return k in api || k in target;
      },
      get(target, k) {
        if (k === '_raw') return target;
        // A group Figma deleted when its last child left reads as gone, as in Figma.
        if (target._emptied && k === 'name') throw new Error('in get_name: The node with id "' + target.id + '" does not exist');
        // A broken instance sublayer: walks still list it and its type reads, any other read throws.
        if (target._broken && k !== 'type' && k !== 'id') throw new Error('in get_' + String(k) + ': The node (instance sublayer or table cell) with id "' + target.id + '" does not exist');
        if (k in api) return api[k];
        if (k === 'layoutSizingHorizontal') return target._sizing ? target._sizing.h : undefined;
        if (k === 'layoutSizingVertical') return target._sizing ? target._sizing.v : undefined;
        if (k === 'mainComponent') return target._main || null;
        if (k === 'reactions' && '_reactions' in target) {
          if (target._reactions) return clone(target._reactions);
          return target.type === 'INSTANCE' && target._main && !target._main.removed ? target._main.reactions : [];
        }
        if (OVERLAY[k] && target.type !== 'PAGE') return clone(OVERLAY[k]);
        if (k === 'componentPropertyDefinitions') return defs(target);
        if (k === 'componentProperties' && target.type === 'INSTANCE') return instanceProps(target);
        if (k === 'variantProperties') return variantProps(target);
        if (k === 'isAsset' || k === 'key') return k === 'key' ? 'k' + target.id : false;
        return target[k];
      },
      set(target, k, v) {
        if (target.removed) throw new Error('The node with id "' + target.id + '" does not exist');
        if (OVERLAY[k]) return true;
        if (k === 'reactions') throw new Error('reactions is read-only; use setReactionsAsync');
        if (k === 'flowStartingPoints') { target[k] = clone(v); return true; }
        if (target.type === 'TEXT') {
          if (k === 'fontName' && !loadedFonts[v.family + '/' + v.style]) throw new Error('fontName set before loadFontAsync: ' + JSON.stringify(v));
          if (k === 'characters' && !loadedFonts[target.fontName.family + '/' + target.fontName.style]) throw new Error('characters set before a loaded fontName');
          if ((k === 'fontSize' || k === 'textAutoResize') && !loadedFonts[target.fontName.family + '/' + target.fontName.style]) throw new Error(k + ' set before a loaded fontName');
        }
        if (k === 'layoutSizingHorizontal' || k === 'layoutSizingVertical') {
          if (v === 'FILL' && !isAL(target.parent)) throw new Error('FILL can only be set on children of auto-layout frames');
          if (v === 'HUG' && !(target.type === 'TEXT' || isAL(target))) throw new Error('HUG can only be set on auto-layout frames and text nodes');
          target._sizing = target._sizing || { h: 'FIXED', v: 'FIXED' };
          target._sizing[k === 'layoutSizingHorizontal' ? 'h' : 'v'] = v;
          return true;
        }
        // A text's auto-resize mode is its HUG/FIXED sizing; FILL survives a HEIGHT resize.
        if (target.type === 'TEXT' && k === 'textAutoResize') {
          const s = target._sizing;
          if (v === 'WIDTH_AND_HEIGHT') target._sizing = { h: 'HUG', v: 'HUG' };
          else if (v === 'HEIGHT') target._sizing = { h: s.h === 'FILL' ? 'FILL' : 'FIXED', v: 'HUG' };
          else target._sizing = { h: s.h === 'FILL' ? 'FILL' : 'FIXED', v: s.v === 'FILL' ? 'FILL' : 'FIXED' };
        }
        if (k === 'layoutPositioning' && v === 'ABSOLUTE' && !isAL(target.parent)) throw new Error('ABSOLUTE positioning needs an auto-layout parent');
        if (k === 'layoutMode' && v !== 'NONE' && target._sizing && target.type !== 'TEXT') {
          target._sizing = { h: 'HUG', v: 'HUG' };
        }
        // The legacy sizing fields and layoutSizing* are two views of one state.
        if ((k === 'primaryAxisSizingMode' || k === 'counterAxisSizingMode') && isAL(target)) {
          const primaryIsH = target.layoutMode === 'HORIZONTAL';
          const axis = (k === 'primaryAxisSizingMode') === primaryIsH ? 'h' : 'v';
          target._sizing[axis] = v === 'AUTO' ? 'HUG' : 'FIXED';
        }
        if ((k === 'layoutGrow' || k === 'layoutAlign') && isAL(target.parent) && target._sizing) {
          const primaryIsH = target.parent.layoutMode === 'HORIZONTAL';
          const axis = (k === 'layoutGrow') === primaryIsH ? 'h' : 'v';
          if (k === 'layoutGrow' ? v > 0 : v === 'STRETCH') target._sizing[axis] = 'FILL';
        }
        if (k === 'transform3d') v = transform3d(v);
        if (k === 'scene3d' && 'scene3d' in target) v = scene3d(v);
        if (k === 'transformOrigin') v = transformOrigin(v);
        if (k === 'fills' || k === 'strokes' || k === 'effects' || k === 'transform3d' || k === 'scene3d' || k === 'transformOrigin') v = clone(v);
        if (k === 'componentPropertyReferences') {
          for (let up = target.parent; up && up.type !== 'COMPONENT'; up = up.parent) {
            if (up.type === 'INSTANCE') throw new Error('Cannot set componentPropertyReferences on a node inside an instance');
          }
          v = clone(v);
        }
        target[k] = v;
        return true;
      },
    });
    byId[id] = proxy;
    return proxy;
  }

  function defs(t) {
    if (!t._props) return undefined;
    const out = {};
    if (t.type === 'COMPONENT_SET') {
      const axes = {};
      for (const c of t.children) for (const [k, v] of Object.entries(variantProps(c._raw) || {})) {
        axes[k] = axes[k] || [];
        if (axes[k].indexOf(v) === -1) axes[k].push(v);
      }
      for (const [k, vals] of Object.entries(axes)) out[k] = { type: 'VARIANT', defaultValue: vals[0], variantOptions: vals };
    }
    if (t.type === 'COMPONENT' && t.parent && t.parent.type === 'COMPONENT_SET') {
      stats.variantDefReads++;
      throw new Error('Can only get definitions of a component set or non-variant component');
    }
    return Object.assign(out, clone(t._props));
  }
  function variantProps(t) {
    if (t.type === 'INSTANCE') return t._main ? variantProps(t._main._raw) : null;
    if (t.type !== 'COMPONENT' || !t.parent || t.parent.type !== 'COMPONENT_SET') return null;
    const out = {};
    t.name.split(',').forEach((pair) => {
      const i = pair.indexOf('=');
      if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    });
    return out;
  }
  function instanceProps(t) {
    const out = {};
    const main = t._main;
    if (!main) return out;
    for (const [k, v] of Object.entries(variantProps(main._raw) || {})) out[k] = { type: 'VARIANT', value: v };
    const owner = main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent : main;
    const d = owner.componentPropertyDefinitions || {};
    for (const [k, def] of Object.entries(d)) if (def.type !== 'VARIANT') {
      out[k] = { type: def.type, value: (t._overrides && k in t._overrides) ? t._overrides[k] : def.defaultValue };
    }
    return out;
  }
  function insert(parent, c, i) {
    if (c.removed) throw new Error('The node with id "' + c.id + '" does not exist');
    const raw = c._raw;
    if (raw.parent) raw.parent.children.splice(raw.parent.children.indexOf(c), 1);
    raw.parent = parent;
    parent._raw.children.splice(i, 0, c);
    if (raw._sizing && !isAL(parent) && raw._sizing.h === 'FILL') raw._sizing.h = 'FIXED';
    if (raw._sizing && !isAL(parent) && raw._sizing.v === 'FILL') raw._sizing.v = 'FIXED';
  }
  function pageOf(n) { while (n && n.type !== 'PAGE') n = n.parent; return n; }
  function inVariant(n) {
    for (; n; n = n.parent) if (n.type === 'COMPONENT' && n.parent && n.parent.type === 'COMPONENT_SET') return true;
    return false;
  }
  function dropLinks() {
    const live = (id) => byId[id] && !byId[id].removed;
    for (const n of Object.values(byId)) {
      const t = n._raw;
      if (t.removed) continue;
      if (t.flowStartingPoints) t.flowStartingPoints = t.flowStartingPoints.filter((p) => live(p.nodeId));
      if (t._reactions) t._reactions = t._reactions.filter((r) => r.actions.every((a) => a.type !== 'NODE' || !a.destinationId || live(a.destinationId)));
    }
  }
  function markRemoved(n) { n._raw.removed = true; (n._raw.children || []).forEach(markRemoved); }
  function walk(n, fn) { fn(n); (n._raw.children || []).forEach((c) => walk(c, fn)); }
  function copyInto(src, dst) {
    const s = src._raw, d = dst._raw;
    for (const k of ['name', 'width', 'height', 'x', 'y', 'fills', 'strokes', 'strokeWeight', 'effects', 'cornerRadius', 'layoutMode', 'itemSpacing',
      'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'characters', 'fontName', 'fontSize', 'textAutoResize',
      'constraints', 'layoutPositioning', 'boundVariables', 'componentPropertyReferences', 'primaryAxisAlignItems',
      'counterAxisAlignItems', 'opacity', 'visible']) if (k in s) d[k] = clone(s[k]);
    if (s._sizing) d._sizing = clone(s._sizing);
    for (const c of s.children || []) {
      const cc = makeNode(c.type === 'COMPONENT' ? 'FRAME' : c.type);
      copyInto(c, cc);
      if (c._raw._main) cc._raw._main = c._raw._main;
      cc._raw.parent = dst;
      d.children.push(cc);
    }
  }

  const root = makeNode('DOCUMENT');
  root._raw.name = 'Stub file';
  const firstPage = makeNode('PAGE');
  firstPage._raw.name = 'Page 1';
  insert(root, firstPage, 0);
  currentPage = firstPage;

  function newStyle(type, extra) {
    const s = Object.assign({ id: 'S:' + (nextId++) + ',', type, name: type.toLowerCase() + ' style', removed: false,
      remove() { this.removed = true; } }, extra);
    styles.push(s);
    return s;
  }

  function create(type) {
    const n = makeNode(type);
    insert(currentPage, n, currentPage._raw.children.length);
    return n;
  }

  // flatten / union / subtract: one node over the nodes' bounds, the first node's paints; the
  // nodes are consumed, and a group or frame left empty goes with them, as in Figma.
  function combine(kind, nodes, parent, index, op) {
    nodes = nodes.slice();
    const v = makeNode(kind), first = nodes[0];
    const x = Math.min(...nodes.map((n) => n.x)), y = Math.min(...nodes.map((n) => n.y));
    Object.assign(v, { x, y, width: Math.max(...nodes.map((n) => n.x + n.width)) - x, height: Math.max(...nodes.map((n) => n.y + n.height)) - y,
      fills: clone(first.fills), strokes: clone(first.strokes), strokeWeight: first.strokeWeight });
    if (op) v.booleanOperation = op;
    const at = parent || first.parent;
    const olds = nodes.map((n) => n.parent);
    nodes.forEach((n) => n.remove());
    insert(at, v, index == null ? at._raw.children.length : Math.min(index, at._raw.children.length));
    olds.forEach((p) => { if (p && p !== at && !p.removed && (p.type === 'GROUP') && !p.children.length) { p._raw._emptied = true; p.remove(); } });
    return v;
  }
  const figma = {
    mixed,
    root,
    editorType: 'figma',
    get currentPage() { return currentPage; },
    set currentPage(p) { throw new Error('Setting figma.currentPage is not supported; use setCurrentPageAsync'); },
    async setCurrentPageAsync(p) { if (p.type !== 'PAGE' || p.removed) throw new Error('not a page'); currentPage = p; emit('figma', 'currentpagechange', undefined); },
    on(name, fn) { on('figma', name, fn); },
    off(name, fn) { off('figma', name, fn); },
    // Test hook: a nodechange event on the current page, as a collaborator's (REMOTE) or this
    // client's (LOCAL) edits fire it. changes: [{node, origin}].
    _nodeChange(changes) {
      emit(currentPage.id, 'nodechange', { nodeChanges: changes.map((c) => ({ id: c.node.id, node: c.node, origin: c.origin || 'REMOTE', type: 'PROPERTY_CHANGE' })) });
    },
    async loadAllPagesAsync() {},
    async saveVersionHistoryAsync(title) { return { id: 'v' + nextId++, title }; },
    createPage() { const p = makeNode('PAGE'); insert(root, p, root._raw.children.length); return p; },
    createFrame: () => create('FRAME'),
    createComponent: () => create('COMPONENT'),
    createText: () => create('TEXT'),
    createRectangle: () => create('RECTANGLE'),
    createEllipse: () => create('ELLIPSE'),
    createComponentFromNode(n) {
      const c = makeNode('COMPONENT');
      copyInto(n, c);
      insert(n.parent, c, n.parent._raw.children.indexOf(n));
      n.remove();
      return c;
    },
    combineAsVariants(nodes, parent) {
      if (!nodes.length || nodes.some((n) => n.type !== 'COMPONENT')) throw new Error('combineAsVariants takes components');
      const set = makeNode('COMPONENT_SET');
      insert(parent, set, parent._raw.children.length);
      nodes.forEach((n) => insert(set, n, set._raw.children.length));
      return set;
    },
    createImage: (bytes) => { if (!(bytes instanceof Uint8Array)) throw new Error('createImage takes Uint8Array'); return { hash: 'h' + bytes.length }; },
    base64Decode: (s) => Uint8Array.from(Buffer.from(s, 'base64')),
    base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
    // A frame the svg's width/height with one VECTOR per shape element, each 10x8 and placed one
    // below the other (the real call places them where the path data draws them); a stroke /
    // fill attribute on the element or the <svg> becomes its paint. A <g> becomes a GROUP, and an
    // element's id its layer name, as the real call does; <defs>, <clipPath>, <mask>, <pattern>,
    // <filter> and <style> content draws nothing.
    createNodeFromSvg: (svg) => {
      if (!/^\s*<svg/.test(svg)) throw new Error('bad svg');
      const attr = (s, k) => { const m = new RegExp('\\s' + k + '="([^"]*)"').exec(s); return m && m[1]; };
      const root = /^\s*<svg[^>]*>/.exec(svg)[0];
      const f = create('FRAME');
      f.resize(+attr(root, 'width') || 24, +attr(root, 'height') || 24);
      const stack = [f], hidden = [];
      let i = 0;
      const re = /<(\/?)([\w:-]+)\b([^>]*?)(\/?)>/g;
      let m;
      re.lastIndex = root.length;
      while ((m = re.exec(svg))) {
        const [, close, tag, attrs, self] = m;
        if (/^(defs|clipPath|mask|pattern|filter|style|linearGradient|radialGradient|symbol)$/.test(tag)) {
          if (close) hidden.pop(); else if (!self) hidden.push(tag);
          continue;
        }
        if (hidden.length) continue;
        if (tag === 'g') {
          if (close) { if (stack.length > 1) stack.pop(); continue; }
          const g = makeNode('GROUP');
          g.name = attr(m[0], 'id') || 'Group';
          const top = stack[stack.length - 1];
          insert(top, g, top._raw.children.length);
          if (!self) stack.push(g);
          continue;
        }
        if (close || !/^(path|circle|rect|line|polyline|polygon|ellipse)$/.test(tag)) continue;
        const v = makeNode('VECTOR');
        const top = stack[stack.length - 1];
        insert(top, v, top._raw.children.length);
        Object.assign(v, { x: 3, y: 2 + i * 9, width: 10, height: 8 });
        i++;
        if (attr(m[0], 'id')) v.name = attr(m[0], 'id');
        const stroke = attr(m[0], 'stroke') || attr(root, 'stroke'), fill = attr(m[0], 'fill') || attr(root, 'fill');
        v.strokes = stroke && stroke !== 'none' ? solid(0, 0, 0) : [];
        v.strokeWeight = +(attr(m[0], 'stroke-width') || attr(root, 'stroke-width') || 1);
        v.fills = fill === 'none' ? [] : solid(0, 0, 0);
      }
      return f;
    },
    // One VECTOR over the nodes' bounds in parent (at index, else last), with the first node's paints.
    flatten(nodes, parent, index) { return combine('VECTOR', nodes, parent, index); },
    union(nodes, parent, index) { return combine('BOOLEAN_OPERATION', nodes, parent, index, 'UNION'); },
    subtract(nodes, parent, index) { return combine('BOOLEAN_OPERATION', nodes, parent, index, 'SUBTRACT'); },
    getNodeById() { throw new Error('getNodeById is not supported with documentAccess: dynamic-page; use getNodeByIdAsync'); },
    getNodeByIdAsync: async (id) => (byId[id] && !byId[id].removed ? byId[id] : null),
    // Every family loads except "Missing", so font fallback paths are exercised.
    loadFontAsync: async (f) => { if (f.family === 'Missing') throw new Error('font not found'); loadedFonts[f.family + '/' + f.style] = true; },
    async listAvailableFontsAsync() { return [{ fontName: { family: 'Inter', style: 'Regular' } }]; },
    _stats: stats,
    // A code layer or spec as the Plugin API shows one: a box with a name, no children or fills.
    // Only Figma's Code tool makes one; tests make them here.
    _createCode(type) { return create(type || 'CODE_INSTANCE'); },
    _unloadFonts() { for (const k of Object.keys(loadedFonts)) delete loadedFonts[k]; },
    group(nodes, parent) {
      const g = makeNode('GROUP');
      insert(parent, g, parent._raw.children.length);
      nodes.forEach((n) => insert(g, n, g._raw.children.length));
      return g;
    },
    createPaintStyle: () => newStyle('PAINT', { paints: [] }),
    createTextStyle: () => newStyle('TEXT', { fontName: { family: 'Inter', style: 'Regular' }, fontSize: 12, lineHeight: { unit: 'AUTO' } }),
    createEffectStyle: () => newStyle('EFFECT', { effects: [] }),
    getLocalPaintStylesAsync: async () => styles.filter((s) => s.type === 'PAINT' && !s.removed),
    getLocalTextStylesAsync: async () => styles.filter((s) => s.type === 'TEXT' && !s.removed),
    getLocalEffectStylesAsync: async () => styles.filter((s) => s.type === 'EFFECT' && !s.removed),
    getStyleByIdAsync: async (id) => styles.find((s) => s.id === id && !s.removed) || null,
    variables: {
      createVariableCollection(name) {
        const c = { id: 'VariableCollectionId:' + nextId++, name, modes: [{ modeId: 'm1', name: 'Mode 1' }], defaultModeId: 'm1', variableIds: [],
          addMode() { throw new Error('in addMode: Limited to 1 modes only'); },
          remove() { this.variableIds.forEach((id) => delete variables[id]); delete collections[this.id]; } };
        collections[c.id] = c;
        return c;
      },
      createVariable(name, collection, type) {
        const c = typeof collection === 'string' ? collections[collection] : collection;
        const v = { id: 'VariableID:' + nextId++, name, resolvedType: type, variableCollectionId: c.id, valuesByMode: {},
          setValueForMode(m, val) { this.valuesByMode[m] = val; }, remove() { delete variables[this.id]; } };
        variables[v.id] = v;
        c.variableIds.push(v.id);
        return v;
      },
      getLocalVariablesAsync: async (type) => Object.values(variables).filter((v) => !type || v.resolvedType === type),
      getLocalVariableCollectionsAsync: async () => Object.values(collections),
      getVariableByIdAsync: async (id) => variables[id] || null,
      getVariableCollectionByIdAsync: async (id) => collections[id] || null,
      setBoundVariableForPaint(paint, field, v) {
        const p = clone(paint);
        p.boundVariables = Object.assign({}, p.boundVariables, { [field]: { type: 'VARIABLE_ALIAS', id: v.id } });
        const c = v.valuesByMode.m1;
        if (c && 'r' in c) p.color = { r: c.r, g: c.g, b: c.b };
        return p;
      },
    },
  };
  return figma;
}

module.exports = { createFigma };
