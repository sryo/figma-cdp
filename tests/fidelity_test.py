#!/usr/bin/env python3
"""Offline tests for figma_fidelity.py: the fixture's login screen built on the stub Plugin API
(tests/fidelity_login.js) checked against the manifest figma_source.py extracts from the
fixture source. Runs through the real figma_run.py → figma_perch.mjs daemon path against
tests/perch_stub with PERCH_STUB_FIGMA=full, so the built tree persists between calls.

  python3 tests/fidelity_test.py
"""
import json, os, socket, subprocess, sys, tempfile, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = os.path.join(ROOT, 'tests', 'eval', 'fixtures', 'app')
FILE = 'https://www.figma.com/design/AAA111/Stub'

sys.path.insert(0, os.path.join(ROOT, 'tests', 'eval'))
from run import compose  # the eval harness's lib.js + figma_lib.js prelude


def stop_daemon(sock):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(5)
        s.connect(sock)
        f = s.makefile('rb')
        f.readline()
        s.sendall(b'{"op":"stop"}\n')
        f.read()
    except OSError:
        pass
    finally:
        s.close()


class Fidelity(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.sock = os.path.join(self.tmp.name, 'd.sock')
        self.env = {k: v for k, v in os.environ.items()
                    if k not in ('FIGMA_FILE', 'FIGMA_PERCH_TAB', 'FIGMA_CDP_PORT', 'PERCH_STUB_ERROR')}
        self.env.update(FIGMA_BACKEND='perch', PERCH_DIR=os.path.join(ROOT, 'tests', 'perch_stub'), PERCH_STUB_FIGMA='full',
                        FIGMA_PERCH_SOCK=self.sock, FIGMA_PERCH_DAEMON='1', FIGMA_CDP_JOURNAL='0')
        self.manifest = os.path.join(self.tmp.name, 'manifest.json')
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_source.py'), '-o', self.manifest,
                            *(os.path.join(APP, f) for f in ('login.html', 'components.css', 'tokens.css'))],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def tearDown(self):
        stop_daemon(self.sock)
        self.tmp.cleanup()

    def build(self, bad):
        with open(os.path.join(ROOT, 'tests', 'eval', 'fixtures', 'expect.json')) as f:
            expect = json.load(f)
        ctx = {'prefix': 'fid', 'expect': expect, 'bad': bad}
        path = os.path.join(self.tmp.name, 'build.js')
        with open(path, 'w') as f:
            f.write(compose(os.path.join('..', 'fidelity_login.js'), ctx))
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), '--file', FILE, path],
                           capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def fidelity(self, root, *args, manifest=None):
        return subprocess.run([sys.executable, os.path.join(ROOT, 'figma_fidelity.py'), manifest or self.manifest, root,
                               '--file', FILE, *args], capture_output=True, text=True, env=self.env)

    def report(self, root):
        r = self.fidelity(root, '--json')
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout), r.returncode

    def test_good_build_has_no_gaps(self):
        ids = self.build(False)
        r = self.fidelity(ids['rootId'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        lines = r.stdout.splitlines()
        self.assertRegex(lines[0], r'^fidelity \S+ "Login": 0 gaps')
        self.assertIn('not checked (no component in the subtree): toggle', r.stdout)
        self.assertLessEqual(len(lines), 3, 'a clean report stays short')

    def test_bad_build_names_every_gap(self):
        ids = self.build(True)
        rep, code = self.report(ids['rootId'])
        self.assertEqual(code, 0)
        g = rep['gaps']
        self.assertEqual(sorted(e['text'] for e in g['missing copy']), ['Forgot your passphrase?', 'Welcome back to Lumen'])
        self.assertTrue(all(e['src'].startswith('login.html:') for e in g['missing copy']))
        self.assertEqual([e['text'] for e in g['invented copy']], ['Remember me'])
        self.assertEqual([e['value'] for e in g['off-manifest colors']], ['#2563eb'])
        self.assertEqual(g['off-manifest colors'][0]['ids'], [ids['primaryId']])
        self.assertEqual([e['value'] for e in g['off-manifest spacing']], [18])
        self.assertEqual(g['off-manifest spacing'][0]['ids'], [ids['formId']])
        self.assertEqual([e['value'] for e in g['off-manifest radii']], [7])
        self.assertEqual([e['value'] for e in g['off-manifest font sizes']], [15])
        self.assertEqual([e['value'] for e in g['off-manifest fonts']], ['Roboto'])
        unbound = {e['value']: e for e in g['unbound']}
        self.assertEqual(sorted(unbound, key=str), ['#6b7280', 24])
        self.assertEqual((unbound['#6b7280']['variable'], unbound['#6b7280']['token']), ('color/text-muted', '--color-text-muted'))
        self.assertEqual(unbound['#6b7280']['ids'], [ids['subId']])
        self.assertEqual((unbound[24]['variable'], unbound[24]['token']), ('space/6', '--space-6'))
        self.assertEqual([(e['component'], e['values']) for e in g['missing variants']], [('button', ['secondary'])])
        self.assertEqual([(e['component'], e['state']) for e in g['missing states']], [('button', 'disabled')])
        self.assertEqual([(e['component'], e['uses']) for e in g['missing components']], [('input', 2)])
        self.assertTrue(g['missing components'][0]['src'].startswith('components.css:'))
        self.assertEqual([(e['component'], e['usage'], e['ids']) for e in g['stretched usages hug']],
                         [('button', 'login.html:20 in form', [ids['primaryId']])], 'the hugging Sign in button; the raw secondary is no instance')
        self.assertEqual(rep['count'], sum(len(v) for v in g.values()))

    def test_a_component_set_frame_radius_is_not_a_source_radius(self):
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), '--file', FILE, '-e',
                            'const a = figma.createComponent(); a.name = "Variant=Primary";'
                            ' const b = figma.createComponent(); b.name = "Variant=Secondary";'
                            ' const s = figma.combineAsVariants([a, b], figma.currentPage); s.name = "Button";'
                            ' s.cornerRadius = 5; return s.id'], capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        rep, _ = self.report(json.loads(r.stdout))
        self.assertEqual(rep['gaps']['off-manifest radii'], [])

    def test_the_inset_of_an_icon_glyph_is_not_a_source_spacing(self):
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), '--file', FILE, '-e',
                            'const f = figma.createFrame(); f.name = "Screen"; const out = [];'
                            ' for (const glyph of [true, false]) {'
                            ' const k = glyph ? figma.createNodeFromSvg("<svg width=\\"20\\" height=\\"20\\"><path d=\\"M10 4v12\\" stroke=\\"#111\\"/></svg>") : figma.createFrame();'
                            ' f.appendChild(k); k.layoutMode = "HORIZONTAL"; k.paddingLeft = glyph ? 3.5 : 7;'
                            ' if (!glyph) k.appendChild(figma.createFrame()); out.push(k.id); }'
                            ' return [f.id, out[1]]'], capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        root, chip = json.loads(r.stdout)
        rep, _ = self.report(root)
        self.assertEqual([(e['value'], e['ids']) for e in rep['gaps']['off-manifest spacing']], [(7, [chip])],
                         'a layer holding only vectors is an icon placed as its SVG draws it')

    def test_a_paint_at_zero_opacity_is_no_color(self):
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), '--file', FILE, '-e',
                            'const f = figma.createFrame(); f.name = "Tab"; f.fills = [];'
                            ' f.strokes = [{type: "SOLID", color: {r: 1, g: 0, b: 1}, opacity: 0}]; return f.id'],
                           capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        rep, _ = self.report(json.loads(r.stdout))
        self.assertEqual(rep['gaps']['off-manifest colors'], [])

    def test_text_report_is_one_line_per_kind(self):
        ids = self.build(True)
        r = self.fidelity(ids['rootId'])
        self.assertEqual(r.returncode, 0, 'gaps are the report, not a failure: a nonzero exit reads as a failed call')
        out = r.stdout
        self.assertRegex(out.splitlines()[0], r'^fidelity \S+ "Login": 14 gaps')
        for line in ('missing copy (2): "Welcome back to Lumen" login.html:',
                     'invented copy (1): "Remember me" ' + ids['rootId'].split(':')[0] + ':',
                     'off-manifest colors (1): #2563eb ×1 (' + ids['primaryId'] + ')',
                     'off-manifest spacing (1): 18 ×1 (' + ids['formId'] + ')',
                     'unbound (2): ', '#6b7280 ×1 → color/text-muted (' + ids['subId'] + ')',
                     'missing variants (1): button: secondary (components.css:',
                     'missing states (1): button: disabled (components.css:',
                     'missing components (1): input ×2 (components.css:'):
            self.assertIn(line, out)
        kinds = [l.split(' (')[0] for l in out.splitlines()[1:]]
        self.assertEqual(len(kinds), len(set(kinds)), out)

    def test_manifest_without_a_category_skips_it(self):
        ids = self.build(True)
        with open(self.manifest) as f:
            m = json.load(f)
        m['copy'] = []
        m['radii'] = []
        path = os.path.join(self.tmp.name, 'partial.json')
        with open(path, 'w') as f:
            json.dump(m, f)
        r = self.fidelity(ids['rootId'], '--json', manifest=path)
        g = json.loads(r.stdout)['gaps']
        for k in ('missing copy', 'invented copy', 'off-manifest radii'):
            self.assertEqual(g[k], [], k)
        self.assertTrue(g['off-manifest spacing'])

    def test_missing_node_and_bad_manifest_exit_2(self):
        self.build(False)
        r = self.fidelity('9:999')
        self.assertEqual(r.returncode, 2)
        self.assertIn('9:999', r.stderr)
        bad = os.path.join(self.tmp.name, 'bad.json')
        with open(bad, 'w') as f:
            f.write('not json')
        r = self.fidelity('1:1', manifest=bad)
        self.assertEqual(r.returncode, 2)
        self.assertIn('bad.json', r.stderr)

    def test_one_eval_per_check(self):
        ids = self.build(True)
        log = os.path.join(self.tmp.name, 'calls.jsonl')
        stop_daemon(self.sock)
        self.env['PERCH_STUB_LOG'] = log
        self.env['FIGMA_PERCH_SOCK'] = os.path.join(self.tmp.name, 'd2.sock')
        self.sock = self.env['FIGMA_PERCH_SOCK']
        self.fidelity(ids['rootId'])
        with open(log) as f:
            # figma_run.py's tab probe is not a check
            evals = [l for l in f if '"eval_js"' in l and '"return typeof figma"' not in l]
        self.assertEqual(len(evals), 1)


class Diff(unittest.TestCase):
    """figma_fidelity.diff on collected subtrees written by hand: matching rules with no eval."""

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, ROOT)
        import figma_fidelity
        cls.diff = staticmethod(figma_fidelity.diff)
        cls.render = staticmethod(figma_fidelity.render)

    def collected(self, texts=(), **kw):
        c = {'root': {'id': '1:1', 'name': 'R', 'type': 'FRAME'}, 'colors': {}, 'families': {}, 'comps': [], 'names': [],
             'nums': {'spacing': {}, 'radius': {}, 'fontSize': {}, 'fontWeight': {}}, 'vars': {'color': {}, 'float': {}},
             'texts': [{'id': '1:%d' % (i + 2), 't': t, 'def': False} for i, t in enumerate(texts)]}
        c.update(kw)
        return c

    def test_a_component_used_twice_needs_a_component_whose_name_holds_its_words(self):
        m = {'components': [{'component': 'card', 'uses': 6, 'nests': ['button'], 'src': 'ui.css:1'},
                            {'component': 'tabs', 'uses': 3, 'nests': ['tab'], 'src': 'ui.css:2'},
                            {'component': 'list-item', 'uses': 4, 'nests': [], 'src': 'ui.css:3'},
                            {'component': 'banner', 'uses': 1, 'nests': [], 'src': 'ui.css:4'},
                            {'component': 'StatCard', 'uses': 3, 'nests': [], 'src': 'ui.jsx:5'}]}
        def comp(name):
            return {'id': '2:1', 'name': name, 'words': []}
        rep = self.diff(m, self.collected(comps=[comp('Stat card'), comp('Tab'), comp('Cardholder'), comp('ListItem')]))
        self.assertEqual([e['component'] for e in rep['gaps']['missing components']], ['card', 'tabs'],
                         'Stat card belongs to the StatCard entry, Tab is not Tabs, Cardholder is not a card; '
                         'a component used once is not checked')
        rep = self.diff(m, self.collected(comps=[comp('Card header'), comp('Kit/Tabs'), comp('List item'), comp('Stat card')]))
        self.assertEqual(rep['gaps']['missing components'], [])

    def test_a_product_card_is_the_source_card(self):
        for source in ('card', 'product-card', 'ProductCard'):
            m = {'components': [{'component': source, 'uses': 5, 'nests': ['button'], 'src': 'ui.css:1'}]}
            rep = self.diff(m, self.collected(comps=[{'id': '2:1', 'name': 'Product card', 'words': []}]))
            self.assertEqual(rep['gaps']['missing components'], [], source)

    def test_a_variant_realized_by_instance_overrides_is_present(self):
        m = {'variants': [{'component': 'productcard', 'prop': 'soldOut', 'values': ['true', 'false'], 'src': 'c.jsx:42'}],
             'states': [{'component': 'productcard', 'state': 'disabled', 'src': 'c.jsx:48'}]}
        plain = {'id': '2:1', 'name': 'Product card', 'words': ['Title', 'Price']}
        g = self.diff(m, self.collected(comps=[plain]))['gaps']
        self.assertEqual([e['component'] for e in g['missing variants'] + g['missing states']], ['productcard', 'productcard'])
        over = dict(plain, overrides=['Primary', 'Disabled'])
        g = self.diff(m, self.collected(comps=[over]))['gaps']
        self.assertEqual((g['missing variants'], g['missing states']), ([], []),
                         'a sold-out card is an instance whose nested button is Disabled')

    def test_an_element_class_is_checked_in_the_component_named_for_the_element(self):
        m = {'states': [{'component': 'header__link', 'state': 'active', 'src': 'ui.css:46'},
                        {'component': 'footer__link', 'state': 'hover', 'src': 'ui.css:60'}]}
        def comp(name, *words):
            return {'id': '2:1', 'name': name, 'words': list(words)}
        def missing(*comps):
            rep = self.diff(m, self.collected(comps=list(comps)))
            return [e['component'] for e in rep['gaps']['missing states']], self.render(rep)
        header, nav = comp('Header', 'Brand'), comp('Nav link', 'State=Active')
        self.assertEqual(missing(header, nav, comp('Footer link', 'State=Hover'))[0], [], 'Nav link is the header link, not Header')
        self.assertEqual(missing(header, comp('Nav link'), comp('Footer link', 'State=Active', 'State=Hover'))[0], ['header__link'],
                         "another block's link never stands in for this one")
        self.assertEqual(missing(header, comp('Header link'), nav)[0], ['header__link', 'footer__link'],
                         'the full name wins over the element name')
        got, text = missing(header)
        self.assertEqual(got, ['header__link'])
        self.assertIn('header__link: active (ui.css:46; looked in Header)', text)

    def test_a_line_of_a_multiline_text_layer_shows_short_copy(self):
        m = {'copy': [{'text': 'Sign in', 'src': 'a.html:1'}, {'text': 'Go', 'src': 'a.html:2'}]}
        g = self.diff(m, self.collected(['Sign in\nGo']))['gaps']
        self.assertEqual(g['missing copy'], [])

    def test_short_copy_inside_a_word_does_not_vouch_for_a_layer(self):
        m = {'copy': [{'text': 'Or', 'src': 'a.html:1'}, {'text': 'In', 'src': 'a.html:2'}]}
        g = self.diff(m, self.collected(['Or', 'In', 'Forgot password']))['gaps']
        self.assertEqual([e['text'] for e in g['invented copy']], ['Forgot password'])

    def test_copy_with_an_interpolated_expression_matches_any_filled_value(self):
        m = {'copy': [{'text': 'You have {count} items left', 'src': 'a.jsx:8'}]}
        g = self.diff(m, self.collected(['You have 3 items left']))['gaps']
        self.assertEqual((g['missing copy'], g['invented copy']), ([], []))
        g = self.diff(m, self.collected(['You have items']))['gaps']
        self.assertEqual(len(g['missing copy']), 1)

    def test_unbound_suggests_only_a_variable_scoped_for_the_field(self):
        m = {'spacing': [{'value': 16, 'token': '--space-4', 'src': 't.css:1'}],
             'radii': [{'value': 16, 'token': '--radius-lg', 'src': 't.css:2'}]}
        e = {'n': 2, 'ids': ['1:5', '1:6'], 'unbound': ['1:5', '1:6'], 'u': 2}
        nums = {'spacing': {'16': dict(e)}, 'radius': {'16': dict(e)}, 'fontSize': {}, 'fontWeight': {}}
        floats = {'16': [{'name': 'font/size/16', 'scopes': ['FONT_SIZE']}, {'name': 'space/4', 'scopes': ['GAP']},
                         {'name': 'any/16', 'scopes': ['ALL_SCOPES']}]}
        g = self.diff(m, self.collected(nums=nums, vars={'color': {}, 'float': floats}))['gaps']
        self.assertEqual(sorted(x['variable'] for x in g['unbound']), ['any/16', 'space/4'])
        floats['16'] = [{'name': 'font/size/16', 'scopes': ['FONT_SIZE']}]
        g = self.diff(m, self.collected(nums=nums, vars={'color': {}, 'float': floats}))['gaps']
        self.assertEqual(g['unbound'], [])

    def test_unbound_color_skips_a_variable_scoped_away_from_paints(self):
        m = {'colors': [{'value': '#6b7280', 'token': '--muted', 'src': 't.css:1'}]}
        colors = {'#6b7280': {'n': 1, 'ids': ['1:5'], 'unbound': ['1:5'], 'u': 1}}
        cv = {'#6b7280': [{'name': 'effect/shadow', 'scopes': ['EFFECT_COLOR']}, {'name': 'text/muted', 'scopes': ['TEXT_FILL']}]}
        g = self.diff(m, self.collected(colors=colors, vars={'color': cv, 'float': {}}))['gaps']
        self.assertEqual([x['variable'] for x in g['unbound']], ['text/muted'])


    def test_a_stretched_usage_built_hug_is_flagged_with_its_node_and_fix(self):
        """r15 app-screens rep 3 built the Customer details badge HUG; reps 1 and 2 FILL."""
        m = {'components': [{'component': 'badge', 'uses': 9, 'nests': [], 'src': 'components.css:24',
                             'fillAcross': ['customers.html:69 in .card.grow']}]}
        def col(sizing, ctx=('Content', 'Card', 'Card'), path='Customers / Page / Row / Card / Content / Badge'):
            return {'id': '76:4400', 'comp': 'Badge', 'sizing': sizing, 'path': path, 'ctx': list(ctx)}
        rep = self.diff(m, self.collected(cols=[col('HUG')], comps=[{'id': '2:1', 'name': 'Badge', 'words': []}]))
        self.assertEqual(rep['gaps']['stretched usages hug'], [{
            'component': 'badge', 'usage': 'customers.html:69 in .card.grow', 'ids': ['76:4400'],
            'path': 'Customers / Page / Row / Card / Content / Badge'}])
        self.assertEqual(rep['count'], 1)
        for passing in ([col('FILL')], []):
            self.assertEqual(self.diff(m, self.collected(cols=passing))['gaps']['stretched usages hug'], [])
        self.assertEqual(self.diff(m, self.collected(cols=[col('HUG', ctx=('Sidebar', 'Nav'))]))['gaps']['stretched usages hug'], [],
                         'a hugging badge in a column the source does not stretch is left alone')
        legacy = {'components': [dict(m['components'][0], fill=m['components'][0].pop('fillAcross'))]}
        self.assertEqual(len(self.diff(legacy, self.collected(cols=[col('HUG')]))['gaps']['stretched usages hug']), 1,
                         'a manifest from before the rename still reads')


    def test_scope_keeps_one_screens_copy_components_and_stretched_usages(self):
        """r16: per-screen runs on a whole-app manifest reported 73 other screens' strings as missing copy."""
        sys.path.insert(0, ROOT)
        import figma_fidelity
        m = {'copy': [{'text': 'Customers', 'src': 'harbor/customers.html:12'}, {'text': 'Overview', 'src': 'harbor/dashboard.html:12'},
                      {'text': 'Badge', 'src': 'harbor/components.html:19'}],
             'colors': [{'value': '#2563eb', 'src': 'harbor/tokens.css:3'}],
             'components': [{'component': 'stat-card', 'uses': 4, 'nests': [], 'src': 'harbor/components.css:82', 'files': ['harbor/dashboard.html', 'harbor/components.html']},
                            {'component': 'badge', 'uses': 22, 'nests': [], 'src': 'harbor/components.css:24', 'files': ['harbor/customers.html'],
                             'fillAcross': ['harbor/customers.html:69 in .card.grow', 'harbor/dashboard.html:40 in .card']},
                            {'component': 'legacy', 'uses': 2, 'nests': [], 'src': 'x.css:1'}]}
        s = figma_fidelity.scoped(m, ['customers.html'])
        self.assertEqual([e['text'] for e in s['copy']], ['Customers'])
        self.assertEqual(s['colors'], m['colors'], 'value lists stay whole: they say what is allowed, not what is missing')
        self.assertEqual([e['component'] for e in s['components']], ['badge', 'legacy'], 'a component with no files list stays')
        self.assertEqual(s['components'][0]['fillAcross'], ['harbor/customers.html:69 in .card.grow'])
        self.assertEqual(figma_fidelity.scoped(m, ['harbor/dashboard.html'])['components'][0]['component'], 'stat-card')
        self.assertEqual(len(figma_fidelity.scoped(m, ['customers.html', 'dashboard.html'])['copy']), 2)
        c = self.collected(texts=['Customers', 'Badge'])
        self.assertEqual(self.diff(s, c, vouch=m)['gaps']['invented copy'], [], 'other screens\' copy still vouches for a layer')


class Collect(unittest.TestCase):
    """The eval itself, on the stub through the perch daemon path."""

    def setUp(self):
        Fidelity.setUp(self)

    def tearDown(self):
        Fidelity.tearDown(self)

    def seed(self, body):
        path = os.path.join(self.tmp.name, 'seed.js')
        with open(path, 'w') as f:
            f.write('(async function () {\n' + body + '\n})()')
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), '--file', FILE, path],
                           capture_output=True, text=True, env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_unbound_counts_every_node_past_the_listed_ids(self):
        root = self.seed(
            "var c = figma.variables.createVariableCollection('c');\n"
            "var v = figma.variables.createVariable('color/text-muted', c, 'COLOR');\n"
            "v.setValueForMode(c.modes[0].modeId, { r: 0x6b / 255, g: 0x72 / 255, b: 0x80 / 255, a: 1 });\n"
            "v.scopes = ['ALL_SCOPES'];\n"
            "var f = figma.createFrame(); f.name = 'Many';\n"
            "for (var i = 0; i < 7; i++) { var r = figma.createRectangle();"
            " r.fills = [{ type: 'SOLID', color: { r: 0x6b / 255, g: 0x72 / 255, b: 0x80 / 255 } }]; f.appendChild(r); }\n"
            "return f.id;")
        m = os.path.join(self.tmp.name, 'm.json')
        with open(m, 'w') as f:
            json.dump({'colors': [{'value': '#6b7280', 'token': '--color-text-muted', 'src': 't.css:3'}]}, f)
        r = self.fidelity(root, manifest=m)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('unbound (1): #6b7280 ×7 → color/text-muted (', r.stdout)
        self.assertIn(', +4)', r.stdout)

    def test_nested_instance_overrides_are_collected_per_component(self):
        root = self.seed(
            "var lib = figma.createFrame(); lib.name = 'Lib';\n"
            "var on = figma.createComponent(); on.name = 'State=Default';\n"
            "var off = figma.createComponent(); off.name = 'State=Disabled';\n"
            "var set = figma.combineAsVariants([on, off], lib); set.name = 'Button';\n"
            "var card = figma.createComponent(); card.name = 'Product card'; lib.appendChild(card);\n"
            "card.appendChild(on.createInstance());\n"
            "var screen = figma.createFrame(); screen.name = 'Store';\n"
            "var a = card.createInstance(); screen.appendChild(a);\n"
            "var b = card.createInstance(); screen.appendChild(b);\n"
            "b.children[0].setProperties({ State: 'Disabled' });\n"
            "return screen.id;")
        m = os.path.join(self.tmp.name, 'm.json')
        with open(m, 'w') as f:
            json.dump({'variants': [{'component': 'productcard', 'prop': 'soldOut', 'values': ['true', 'false'], 'src': 'c.jsx:42'}],
                       'components': [{'component': 'card', 'uses': 2, 'nests': ['button'], 'src': 'c.css:1'}]}, f)
        rep = json.loads(self.fidelity(root, '--json', manifest=m).stdout)
        self.assertEqual(rep['count'], 0, rep['gaps'])

    def test_a_broken_instance_sublayer_is_skipped_and_listed(self):
        seeded = self.seed(
            "await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });\n"
            "var card = figma.createComponent(); card.name = 'Card';\n"
            "var t = figma.createText(); t.characters = 'Sign in'; card.appendChild(t);\n"
            "var screen = figma.createFrame(); screen.name = 'Store';\n"
            "var a = card.createInstance(); screen.appendChild(a); screen.appendChild(card.createInstance());\n"
            "a.children[0]._raw._broken = true;\n"
            "return { root: screen.id, broken: a.children[0].id };")
        r = self.fidelity(seeded['root'], '--json')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)['unreadable'], [seeded['broken']])
        r = self.fidelity(seeded['root'])
        self.assertIn(f"skipped 1 instance sublayer Figma lists but cannot read ({seeded['broken']})", r.stdout)

    def test_a_card_with_no_override_still_misses_the_variant(self):
        root = self.seed(
            "var card = figma.createComponent(); card.name = 'Product card';\n"
            "var screen = figma.createFrame(); screen.name = 'Store';\n"
            "screen.appendChild(card.createInstance()); screen.appendChild(card.createInstance());\n"
            "return screen.id;")
        m = os.path.join(self.tmp.name, 'm.json')
        with open(m, 'w') as f:
            json.dump({'variants': [{'component': 'productcard', 'prop': 'soldOut', 'values': ['true', 'false'], 'src': 'c.jsx:42'}]}, f)
        rep = json.loads(self.fidelity(root, '--json', manifest=m).stdout)
        self.assertEqual([e['component'] for e in rep['gaps']['missing variants']], ['productcard'])

    def test_column_children_that_are_instances_are_collected_with_their_sizing(self):
        root = self.seed(
            "var badge = figma.createComponent(); badge.name = 'Badge'; badge.layoutMode = 'HORIZONTAL';\n"
            "var row = figma.createComponent(); row.name = 'List item'; row.layoutMode = 'VERTICAL'; row.appendChild(badge.createInstance());\n"
            "var screen = figma.createFrame(); screen.name = 'Customers'; screen.layoutMode = 'VERTICAL';\n"
            "var card = figma.createFrame(); card.name = 'Card'; card.layoutMode = 'VERTICAL'; screen.appendChild(card);\n"
            "var b = badge.createInstance(); card.appendChild(b); b.layoutSizingHorizontal = 'HUG';\n"
            "var line = figma.createFrame(); line.name = 'Line'; line.layoutMode = 'HORIZONTAL'; card.appendChild(line); line.appendChild(badge.createInstance());\n"
            "screen.appendChild(row.createInstance());\n"
            "return screen.id;")
        m = os.path.join(self.tmp.name, 'm.json')
        with open(m, 'w') as f:
            json.dump({'components': [{'component': 'badge', 'uses': 3, 'nests': [], 'src': 'c.css:1',
                                       'fillAcross': ['x.html:3 in .card']}]}, f)
        r = self.fidelity(root, manifest=m)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("stretched usages hug (1): badge x.html:3 in .card: Customers / Card / Badge (", r.stdout)
        self.assertIn("→ layoutSizingHorizontal = 'FILL'", r.stdout)
        rep = json.loads(self.fidelity(root, '--json', manifest=m).stdout)
        self.assertEqual(len(rep['gaps']['stretched usages hug']), 1, 'a row child and a badge inside another instance are not column children of the build')

    def test_scope_flag_reports_only_that_screens_copy(self):
        root = self.seed("var s = figma.createFrame(); s.name = 'Customers'; return s.id;")
        m = os.path.join(self.tmp.name, 'm.json')
        with open(m, 'w') as f:
            json.dump({'copy': [{'text': 'Customers', 'src': 'customers.html:3'}, {'text': 'Overview', 'src': 'dashboard.html:3'}]}, f)
        whole = json.loads(self.fidelity(root, '--json', manifest=m).stdout)
        self.assertEqual(len(whole['gaps']['missing copy']), 2)
        one = self.fidelity(root, '--scope', 'customers.html', manifest=m)
        self.assertEqual(one.returncode, 0, one.stderr)
        self.assertIn('missing copy (1): "Customers" customers.html:3', one.stdout)
        self.assertNotIn('Overview', one.stdout)

    fidelity = Fidelity.fidelity


DESIGN = os.path.join(ROOT, 'tests', 'design')
DRIFT = ['missing Lede/light spacing/gap', 'different Lede/light colors/ink', 'unused Lede/light colors/old',
         'missing Lede/dark colors/ink']


class Variables(unittest.TestCase):
    """--variables: Figma's variables (__fx.inventory() VARS) against a DESIGN.md manifest's tokens."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.manifest = os.path.join(self.tmp.name, 'manifest.json')
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_source.py'), '-o', self.manifest,
                            os.path.join(DESIGN, 'DESIGN.md')], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def tearDown(self):
        self.tmp.cleanup()

    def variables(self, *args, env=None):
        return subprocess.run([sys.executable, os.path.join(ROOT, 'figma_fidelity.py'), '--variables', *args],
                              capture_output=True, text=True, env=env)

    def kinds(self, out):
        return [' '.join(l.split()[:3]) for l in out.splitlines()[1:]]

    def test_recorded_inventory_gives_one_line_per_finding(self):
        r = self.variables(self.manifest, '--inventory', os.path.join(DESIGN, 'inventory.txt'))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertEqual(self.kinds(r.stdout), DRIFT)
        self.assertRegex(r.stdout.splitlines()[0], r'^variables: 4 drift \(2 missing, 1 different, 1 unused\) in Lede/light, Lede/dark')
        line = next(l for l in r.stdout.splitlines() if 'colors/ink' in l and 'different' in l)
        self.assertIn('#000000', line)
        self.assertIn('#1a1d2e', line)
        self.assertIn('DESIGN.md:9', line)
        self.assertNotIn('Brand', r.stdout, 'a collection DESIGN.md does not name is not drift')

    def test_json_rows(self):
        r = self.variables(self.manifest, '--inventory', os.path.join(DESIGN, 'inventory.txt'), '--json')
        self.assertEqual(r.returncode, 1, r.stderr)
        rows = json.loads(r.stdout)['findings']
        self.assertEqual([f"{x['kind']} {x['collection']} {x['variable']}" for x in rows], DRIFT)
        ink = rows[1]
        self.assertEqual((ink['figma'], ink['source'], ink['src']), ('#000000', '#1a1d2e', 'DESIGN.md:9'))

    def test_matching_inventory_is_clean(self):
        with open(os.path.join(DESIGN, 'inventory.txt')) as f:
            text = f.read()
        text = (text.replace('colors/ink [VariableID:6] #000000', 'colors/ink [VariableID:6] #1a1d2e')
                .replace('  colors/old [VariableID:12] #ffffff\n', '  spacing/gap [VariableID:12] 16\n')
                .replace('  colors/on-primary [VariableID:16]', '  colors/ink [VariableID:99] #edeef3\n  colors/on-primary [VariableID:16]'))
        path = os.path.join(self.tmp.name, 'inv.txt')
        with open(path, 'w') as f:
            f.write(text)
        r = self.variables(self.manifest, '--inventory', path)
        self.assertEqual((r.returncode, r.stdout.strip()), (0, 'variables: 0 drift in Lede/light, Lede/dark'), r.stderr)

    def test_live_inventory_through_the_backend(self):
        sock = os.path.join(self.tmp.name, 'd.sock')
        env = {k: v for k, v in os.environ.items() if k not in ('FIGMA_FILE', 'FIGMA_PERCH_TAB', 'FIGMA_CDP_PORT', 'PERCH_STUB_ERROR')}
        env.update(FIGMA_BACKEND='perch', PERCH_DIR=os.path.join(ROOT, 'tests', 'perch_stub'), PERCH_STUB_FIGMA='full',
                   FIGMA_PERCH_SOCK=sock, FIGMA_PERCH_DAEMON='1', FIGMA_CDP_JOURNAL='0')
        try:
            r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), '--file', FILE, os.path.join(DESIGN, 'seed_vars.js')],
                               capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            r = self.variables(self.manifest, '--file', FILE, env=env)
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertEqual(self.kinds(r.stdout), DRIFT)
        finally:
            stop_daemon(sock)

    def test_a_manifest_without_design_md_cannot_run(self):
        path = os.path.join(self.tmp.name, 'plain.json')
        with open(path, 'w') as f:
            json.dump({'tokens': []}, f)
        r = self.variables(path, '--inventory', os.path.join(DESIGN, 'inventory.txt'))
        self.assertEqual(r.returncode, 2)
        self.assertIn('DESIGN.md', r.stderr)


    def test_alpha_only_difference_is_drift(self):
        design = os.path.join(self.tmp.name, 'DESIGN.md')
        with open(design, 'w') as f:
            f.write('---\nname: A\ncolors:\n  veil: "#1A1D2E80"\n---\n')
        manifest = os.path.join(self.tmp.name, 'a.json')
        subprocess.run([sys.executable, os.path.join(ROOT, 'figma_source.py'), '-o', manifest, design], check=True, capture_output=True)
        inv = os.path.join(self.tmp.name, 'inv.txt')
        for value, code in (('#1a1d2e', 1), ('#1a1d2e80', 0)):
            with open(inv, 'w') as f:
                f.write(f'VARS A [VariableCollectionId:1] modes: Mode 1\n  colors/veil [VariableID:2] {value}\n')
            r = self.variables(manifest, '--inventory', inv)
            self.assertEqual(r.returncode, code, r.stdout)


if __name__ == '__main__':
    unittest.main()
