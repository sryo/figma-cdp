// The __fx calls the runtime docs show (references/*.md, figma-worker.md, SKILL.md) name helpers
// figma_lib.js exports and pass only the option keys its tables (__fx.OPTS) take; references/execution.md's
// helper table lists exactly those keys.
//
//   node --test tests/fx_docs_test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createFigma } = require('./figma_stub');

const ROOT = path.join(__dirname, '..');

function lib() {
  global.figma = createFigma();
  global.window = {};
  (0, eval)(fs.readFileSync(path.join(ROOT, 'figma_lib.js'), 'utf8'));
  return window.__fx;
}

// The text from open (just past a '(') to its matching ')', split into top-level arguments; null
// when a backtick or the end of the text comes first (an unclosed call).
function args(text, open) {
  const out = [];
  let depth = 0, quote = null, start = open;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '`') return null;
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (depth === 0) { if (c !== ')') return null; out.push(text.slice(start, i).trim()); return { args: out.filter((a, k) => a || k), end: i }; }
      depth--;
    } else if (c === ',' && depth === 0) { out.push(text.slice(start, i).trim()); start = i + 1; }
  }
  return null;
}

// The keys an object literal's text names ('{a: 1, b, ...rest}' -> [a, b]), or null when the text is not one.
function keys(arg) {
  if (!arg || arg[0] !== '{' || arg[arg.length - 1] !== '}') return null;
  const inner = args(arg.slice(1, -1) + ')', 0);
  if (!inner) return null;
  const out = [];
  for (const seg of inner.args) {
    if (!seg || seg.startsWith('...')) continue;
    const m = /^(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*))\s*(:|$)/.exec(seg);
    if (!m) return null;
    out.push(m[2] || m[3]);
  }
  return out;
}

// Each call in text: {line, name, args} or {line, name, unparsed}. bare: names without the __fx. prefix
// (the worker cheat sheet's spans).
function calls(text, bare) {
  const re = bare ? /`([A-Za-z_]\w*)\(/g : /__fx\.([A-Za-z_]\w*)\(/g, out = [];
  let m;
  while ((m = re.exec(text))) {
    const line = text.slice(0, m.index).split('\n').length, a = args(text, m.index + m[0].length);
    out.push(a ? { line, name: m[1], args: a.args } : { line, name: m[1], unparsed: true });
  }
  return out;
}

// What is wrong with each call against fx: unknown helpers and unknown option keys, as 'file:line ...' lines.
function problems(fx, file, list) {
  const out = [];
  for (const c of list) {
    const at = `${file}:${c.line}`;
    if (typeof fx[c.name] !== 'function') { out.push(`${at} __fx.${c.name} is not an __fx helper`); continue; }
    if (c.unparsed) { out.push(`${at} __fx.${c.name}( has no closing ) in the same code span`); continue; }
    const o = fx.OPTS[c.name];
    if (!o) continue;
    const ks = keys(c.args[o.at]);
    for (const k of ks || []) if (!o.keys.includes(k)) out.push(`${at} __fx.${c.name} has no option ${k} (takes ${o.keys.join(', ')})`);
  }
  return out;
}

// The doc files and the calls in each: every __fx.<name>(, a code span opening with a helper's bare
// name, and every span of the worker cheat sheet.
function docCalls(fx) {
  const files = fs.readdirSync(path.join(ROOT, 'references')).filter((f) => f.endsWith('.md')).map((f) => 'references/' + f)
    .concat(['figma-worker.md', 'SKILL.md']);
  return files.map((file) => {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    let list = calls(text, false);
    if (file !== 'figma-worker.md') list = list.concat(calls(text, true).filter((c) => fx.OPTS[c.name]));
    else {
      const sheet = /\n`__fx` \(all async[^\n]*\n((?:- [^\n]*\n)+)/.exec(text);
      assert.ok(sheet, 'figma-worker.md has its __fx cheat sheet');
      const offset = text.slice(0, sheet.index + 1).split('\n').length;
      list = list.concat(calls(sheet[1], true).map((c) => Object.assign(c, { line: c.line + offset })));
    }
    return { file, list };
  });
}

test('the scanner finds a misspelled helper, an unknown key and an unclosed call', () => {
  const fx = lib();
  const text = '`__fx.frmae({w: 1})` `__fx.frame({width: 1, name})` `__fx.text(t, {parent, fontSize: 2})` `__fx.audit(id`';
  assert.deepEqual(problems(fx, 'x.md', calls(text, false)), [
    'x.md:1 __fx.frmae is not an __fx helper',
    `x.md:1 __fx.frame has no option width (takes ${fx.OPTS.frame.keys.join(', ')})`,
    `x.md:1 __fx.text has no option fontSize (takes ${fx.OPTS.text.keys.join(', ')})`,
    'x.md:1 __fx.audit( has no closing ) in the same code span',
  ]);
  assert.deepEqual(keys("{dir: 'V'|'H', pad: n|[v,h]|[t,r,b,l], 'Show Icon': false, parent, ...rest}"), ['dir', 'pad', 'Show Icon', 'parent']);
  assert.equal(keys('opts'), null, 'a placeholder is not checked');
});

test('every __fx call in the docs names a helper and only options it takes', () => {
  const fx = lib(), all = docCalls(fx);
  const n = all.reduce((s, d) => s + d.list.length, 0);
  assert.ok(n >= 60, `the scan found only ${n} calls`);
  const bad = [].concat(...all.map((d) => problems(fx, d.file, d.list)));
  assert.deepEqual(bad, [], 'fix the doc (or the table in figma_lib.js) so they agree');
});

test("execution.md's helper table lists every option each helper takes", () => {
  const fx = lib(), text = fs.readFileSync(path.join(ROOT, 'references/execution.md'), 'utf8');
  const rows = calls(text.split('\n').filter((l) => l.startsWith('| `__fx.')).join('\n'), false);
  const seen = {};
  for (const c of rows) {
    const o = fx.OPTS[c.name];
    if (!o) continue;
    seen[c.name] = 1;
    const ks = keys(c.args[o.at]);
    if (!ks) continue;
    assert.deepEqual([...ks].sort(), [...o.keys].sort(), `execution.md's __fx.${c.name} row lists its options`);
  }
  assert.deepEqual(Object.keys(fx.OPTS).filter((k) => !seen[k]), [], 'every helper with options has a row');
});
