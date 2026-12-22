#!/usr/bin/env python3
"""Offline tests for the eval harness: no Figma, no API.

Seeds, scorers and harness ops run through the real figma_run.py → figma_perch.mjs daemon
path against tests/perch_stub with PERCH_STUB_FIGMA=full (tests/figma_stub.js's Plugin API),
so state persists across calls as it does in a Figma tab. Each scorer must pass a hand-built
good state (offline/<task>_good.js) and fail a bad one (offline/<task>_bad.js).

  python3 tests/eval/offline_test.py
"""
import json, os, re, shutil, socket, subprocess, sys, tempfile, types, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import gate, plan, run, session, source  # noqa: E402

FILE = 'https://www.figma.com/design/AAA111/Stub'
RECON_ANSWER = ('Onboarding / Step 1 is 375x812 with 3 text layers, Onboarding / Step 2 is 375x812 with 2, '
                'and Paywall is 390x844 with 4.')


def stub_env(sock):
    return {'FIGMA_BACKEND': 'perch', 'PERCH_DIR': os.path.join(ROOT, 'tests', 'perch_stub'), 'PERCH_STUB_FIGMA': 'full',
            'FIGMA_PERCH_SOCK': sock, 'FIGMA_PERCH_DAEMON': '1', 'FIGMA_CDP_JOURNAL': '0'}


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


class StubFigma(unittest.TestCase):
    """One stub document per test, kept by a private daemon."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.sock = os.path.join(self.tmp.name, 'd.sock')
        self.saved = {k: os.environ.get(k) for k in stub_env('')}
        for k in ('FIGMA_FILE', 'FIGMA_PERCH_TAB', 'FIGMA_CDP_PORT'):
            os.environ.pop(k, None)
        os.environ.update(stub_env(self.sock))
        self.a = types.SimpleNamespace(file=FILE, tab=None)
        with open(os.path.join(HERE, 'fixtures', 'expect.json')) as f:
            self.expect = json.load(f)

    def tearDown(self):
        stop_daemon(self.sock)
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def figma(self, rel, ctx):
        return run.figma(rel, ctx, self.a, self.tmp.name)

    def scored(self, task_id, state, rep=1):
        """setup → seed → state → score → cleanup for one task; the scorer's output."""
        with open(os.path.join(HERE, 'tasks', f'{task_id}.json')) as f:
            task = json.load(f)
        ctx = {'task': task_id, 'rep': rep, 'prefix': f'eval/{task_id}/{rep}', 'expect': source.expect_for(task)}
        ctx.update(self.figma('ops/setup.js', ctx))
        ctx['seed'] = self.figma(task['seed'], ctx) if task.get('seed') else {}
        if state:
            self.figma(f'offline/{state}.js', ctx)
        ctx['answer'] = RECON_ANSWER if task_id == 'recon' and state != 'recon_bad' else ''
        out = self.figma(task['score'], ctx)
        left = self.figma('ops/cleanup.js', ctx)
        self.assertGreaterEqual(left['pages'], 1)
        return out


class Scorers(StubFigma):
    def check(self, task_id, prefix=None):
        prefix = prefix or task_id.replace('-', '_')
        good = self.scored(task_id, f'{prefix}_good')
        bad = self.scored(task_id, f'{prefix}_bad')
        self.assertTrue(good['passed'], json.dumps(good['metrics']))
        self.assertFalse(bad['passed'], json.dumps(bad['metrics']))
        return good['metrics'], bad['metrics']

    def test_instance_ratio_skips_boards_of_masters_only(self):
        task = {'id': 'responsive', 'fixture': 'harbor-pages'}
        ctx = {'task': 'responsive', 'rep': 1, 'prefix': 'eval/responsive/1', 'expect': source.expect_for(task)}
        ctx.update(self.figma('ops/setup.js', ctx))
        r = self.figma('offline/quality_boards.js', ctx)
        self.assertEqual(r['boards'], r['bare'], 'a frame holding only masters, or only such frames, is no missed instance')
        self.assertLess(r['mixed'], r['bare'], 'a board with raw content beside its masters still counts')

    def test_a_score_names_the_nodes_that_miss_each_check(self):
        bad = self.scored('app-screens', 'app_screens_bad')
        good = self.scored('app-screens', 'app_screens_good')
        self.assertNotIn('misses', bad['metrics'], 'misses stay beside the metrics, not among them')
        miss = bad['misses']
        for check in ('autoLayoutShare', 'defaultNames', 'sizingMatch'):
            self.assertTrue(miss.get(check), f'no node named for {check}')
            for m in miss[check]:
                self.assertEqual(set(m), {'name', 'id', 'path', 'want', 'got'}, m)
                self.assertRegex(m['path'], r'^eval/app-screens/1 / ')
        self.assertLessEqual(max(len(v) for v in miss.values()), 8, 'a check lists a few nodes, not all of them')
        self.assertEqual(miss['autoLayoutShare'][0]['want'], 'auto layout')
        self.assertFalse(good.get('misses', {}).get('sizingMatch'), 'a passing check names nothing')
        rec = {}
        run.keep_misses(rec, bad)
        self.assertEqual(rec['misses'], miss)

    def test_reuse(self):
        g, b = self.check('reuse')
        self.assertEqual((g['buttonInstances'], g['inputInstances'], g['newDuplicateComponents']), (2, 2, 0))
        self.assertEqual(g['copy'], 1)
        self.assertEqual(g['onPalette'], 1)
        self.assertEqual(b['buttonInstances'] + b['inputInstances'], 0)
        self.assertGreaterEqual(b['newDuplicateComponents'], 1)
        self.assertLess(b['copy'], g['copy'])
        self.assertLess(b['onPalette'], 1)
        self.assertGreater(b['defaultNames'], g['defaultNames'])
        self.assertGreater(b['detachedLike'], g['detachedLike'])
        self.assertLess(b['boundPaintShare'], g['boundPaintShare'])

    def test_componentize(self):
        g, b = self.check('componentize')
        self.assertEqual((g['rowsInstanced'], g['rowComponents'], g['rawRows'], g['stateMatch'], g['onOffVariant']), (1, 1, 0, 1, 1))
        self.assertEqual((b['rowsInstanced'], b['rawRows'], b['onOffVariant']), (0, 5, 0))
        self.assertEqual(b['stateMatch'], 1, 'raw rows still read their state from the toggle color')
        self.assertLess(b['instanceRatio'], g['instanceRatio'])

    def test_variants(self):
        g, b = self.check('variants')
        self.assertEqual((g['coverage'], g['axesMatch'], g['labelProperty'], g['variantAutoLayout'], g['colorMatch']), (1, 1, 1, 1, 1))
        self.assertEqual(g['variantCount'], 4)
        self.assertEqual((b['axesMatch'], b['labelProperty']), (0, 0))
        self.assertLess(b['coverage'], 1)
        self.assertLess(b['variantAutoLayout'], 1)

    def test_layout(self):
        g, b = self.check('layout')
        for k in ('headerAutoLayout', 'gridAutoLayout', 'cardReuse', 'badgeConstrained', 'autoLayoutShare', 'copy'):
            self.assertEqual(g[k], 1, k)
        self.assertEqual(g['absoluteStacks'], 0)
        self.assertEqual(g['sizingShare'], 1)
        self.assertEqual((b['headerAutoLayout'], b['gridAutoLayout'], b['cardReuse'], b['badgeConstrained']), (0, 0, 0, 0))
        self.assertGreater(b['absoluteStacks'], 0)

    def test_fidelity_edit(self):
        g, b = self.check('fidelity-edit')
        for k in ('copyFixed', 'fontKept', 'colorFixed', 'missingAdded', 'idsPreserved', 'copy'):
            self.assertEqual(g[k], 1, k)
        self.assertEqual(g['newTopLevel'], 0)
        self.assertEqual(b['idsPreserved'], 0)
        untouched = self.scored('fidelity-edit', None)
        self.assertFalse(untouched['passed'])
        m = untouched['metrics']
        self.assertEqual((m['copyFixed'], m['colorFixed'], m['missingAdded'], m['idsPreserved']), (0, 0, 0, 1))

    def test_recon(self):
        g = self.scored('recon', None)
        self.assertTrue(g['passed'], g)
        self.assertEqual((g['metrics']['mutated'], g['metrics']['answerTextCounts']), (0, 1))
        b = self.scored('recon', 'recon_bad')
        self.assertFalse(b['passed'])
        self.assertEqual((b['metrics']['mutated'], b['metrics']['answerNames']), (1, 0))

    def test_effects(self):
        g, b = self.check('effects')
        self.assertEqual((g['dropShadow'], g['effectsKept']), (1, 1))
        self.assertEqual((b['dropShadow'], b['effectsKept']), (1, 0))

    def test_capture(self):
        self.check('capture')

    APP_HIGHER = ('instanceShare', 'reusedComponentized', 'variantCoverage', 'variantMatch', 'nestedShare',
                  'listItemAvatarNested', 'sizingMatch', 'copy', 'autoLayoutShare')
    APP_LOWER = ('rawUsages', 'splitComponents', 'inventedCopy', 'hardcodedPaints')

    def test_app_screens(self):
        g, b = self.check('app-screens')
        for k in self.APP_HIGHER + ('screensFound', 'boundPaintShare'):
            self.assertEqual(g[k], 1, k)
        for k in ('rawUsages', 'missingUsages', 'splitComponents', 'unusedComponents', 'inventedCopy', 'hardcodedPaints'):
            self.assertEqual(g[k], 0, k)
        self.assertEqual(g['usages'], 81, 'every component usage in the three screens')
        self.assertEqual((b['instanceShare'], b['reusedComponentized'], b['variantCoverage'], b['nestedShare']), (0, 0, 0, 0))
        self.assertGreaterEqual(b['inventedCopy'], 3)
        self.assertLess(b['copy'], 0.95)
        self.assertGreater(b['defaultNames'], 20)
        self.assertLess(b['autoLayoutShare'], 0.5)

    def test_app_screens_grades_a_half_way_build_between(self):
        g = self.scored('app-screens', 'app_screens_good')['metrics']
        out = self.scored('app-screens', 'app_screens_mid')
        m, b = out['metrics'], self.scored('app-screens', 'app_screens_bad')['metrics']
        self.assertFalse(out['passed'], json.dumps(m))
        for k in self.APP_HIGHER:
            if k in ('autoLayoutShare',):
                continue
            self.assertLess(m[k], g[k], k)
            self.assertLessEqual(b[k], m[k], k)
        for k in self.APP_LOWER:
            self.assertGreater(m[k], g[k], k)
        self.assertGreater(m['splitComponents'], 0)
        self.assertEqual(m['listItemAvatarNested'], 0, 'the Avatar is drawn inside the row, not instanced')
        self.assertEqual(m['variantCoverage'] < 1 and m['variantCoverage'] > 0, True)
        self.assertEqual(m['inventedCopy'], 3, 'one made-up line per screen')

    def test_app_screens_ignores_layer_names(self):
        g = self.scored('app-screens', 'app_screens_good')['metrics']
        r = self.scored('app-screens', 'app_screens_renamed')['metrics']
        for k in self.APP_HIGHER + ('rawUsages', 'splitComponents', 'missingUsages', 'inventedCopy', 'unusedComponents'):
            self.assertEqual(r[k], g[k], k)
        self.assertGreater(r['defaultNames'], g['defaultNames'])

    def test_pattern_detect(self):
        g, b = self.check('pattern-detect')
        keys = ('newRowsInstanced', 'oldRowsLinked', 'rowSplit', 'newRawRows', 'rawRowCopies', 'headerInstanced',
                'headerLinked', 'oldCopyKept', 'copy', 'inventedCopy')
        self.assertEqual(tuple(g[k] for k in keys), (1, 1, 0, 0, 0, 1, 1, 1, 1, 0))
        self.assertEqual(tuple(b[k] for k in keys), (0, 0, 0, 4, 8, 0, 0, 1, 1, 0))
        out = self.scored('pattern-detect', 'pattern_detect_mid')
        m = out['metrics']
        self.assertTrue(out['passed'], 'new components, no raw copy: passes, graded below linking the old screen')
        self.assertEqual(tuple(m[k] for k in keys), (1, 0, 0, 0, 4, 1, 0, 1, 1, 0))
        untouched = self.scored('pattern-detect', None)
        self.assertFalse(untouched['passed'])
        self.assertEqual((untouched['metrics']['newRowsInstanced'], untouched['metrics']['oldCopyKept']), (0, 1))

    def test_responsive(self):
        g, b = self.check('responsive')
        keys = ('found', 'sizingMatch', 'maxWidth', 'wrap', 'paragraphResize', 'spaceBetween', 'spacerFrames', 'fabPinned',
                'sidebarWidth', 'copy')
        self.assertEqual(tuple(g[k] for k in keys), (1, 1, 1, 1, 1, 1, 0, 1, 1, 1))
        self.assertEqual((b['maxWidth'], b['wrap'], b['paragraphResize'], b['spaceBetween'], b['spacerFrames'], b['fabPinned']),
                         (0, 0, 0, 0, 1, 0))
        self.assertLess(b['sizingMatch'], 0.5)
        out = self.scored('responsive', 'responsive_mid')
        m = out['metrics']
        self.assertFalse(out['passed'])
        self.assertEqual((m['maxWidth'], m['wrap'], m['paragraphResize'], m['spaceBetween'], m['spacerFrames'], m['fabPinned']),
                         (0, 1, 1, 0, 1, 0))
        self.assertTrue(b['sizingMatch'] < m['sizingMatch'] < g['sizingMatch'], (b['sizingMatch'], m['sizingMatch']))

    def test_saturated_metrics_score_1_on_the_bad_state_too(self):
        """A task's "saturated" metrics are the ones that do not reward its good state over its bad one."""
        for t in ('reuse', 'componentize', 'variants'):
            with open(os.path.join(HERE, 'tasks', f'{t}.json')) as f:
                names = json.load(f)['saturated']
            g = self.scored(t, f'{t}_good')['metrics']
            b = self.scored(t, f'{t}_bad')['metrics']
            for k in names:
                self.assertEqual(b[k], 1, (t, k))
                self.assertLessEqual(g[k], b[k], (t, k))

    def test_every_task_has_offline_states(self):
        for f in os.listdir(os.path.join(HERE, 'tasks')):
            with open(os.path.join(HERE, 'tasks', f)) as fh:
                t = json.load(fh)
            self.assertEqual(f, t['id'] + '.json')
            for k in ('prompt', 'score', 'covers'):
                self.assertIn(k, t)
            for ph in ('{FILE_URL}', '{PAGE}'):
                self.assertIn(ph, t['prompt'], t['id'])
            if t.get('fixture'):
                self.assertTrue(os.path.isdir(os.path.join(HERE, 'fixtures', t['fixture'])), t['id'])
            for rel in (t['score'], t.get('seed')):
                if rel:
                    self.assertTrue(os.path.isfile(os.path.join(HERE, rel)), rel)
            self.assertTrue(os.path.isfile(os.path.join(HERE, 'offline', t['id'].replace('-', '_') + '_bad.js')), t['id'])

    def test_setup_clears_leftovers_and_cleanup_removes_variables(self):
        ctx = {'task': 'reuse', 'rep': 1, 'prefix': 'eval/reuse/1', 'expect': self.expect}
        ctx.update(self.figma('ops/setup.js', ctx))
        ctx['seed'] = self.figma('seeds/reuse.js', ctx)
        again = self.figma('ops/setup.js', ctx)
        self.assertEqual(again['cleared'], 2, 'the page and its library page')
        ctx.update(again)
        self.figma('seeds/reuse.js', ctx)
        out = self.figma('ops/cleanup.js', ctx)
        self.assertEqual(out, {'pages': 2, 'collections': 1})

    def test_setup_resets_the_whole_scratch_file(self):
        """Whatever an earlier session left (pages, top-level nodes, variable collections) is gone,
        so every rep starts from the same empty file."""
        ctx = {'task': 'reuse', 'rep': 1, 'prefix': 'eval/reuse/1', 'expect': self.expect}
        self.figma('offline/leftovers.js', ctx)
        ctx.update(self.figma('ops/setup.js', ctx))
        left = self.figma('offline/file_state.js', ctx)
        self.assertEqual(left, {'pages': ['eval/reuse/1'], 'nodes': 0, 'collections': 0})


class Fixture(unittest.TestCase):
    def test_expect_json_matches_the_fixture_source(self):
        with open(os.path.join(HERE, 'fixtures', 'expect.json')) as f:
            e = json.load(f)
        app = os.path.join(HERE, 'fixtures', 'app')
        src = ''
        for f in sorted(os.listdir(app)):
            with open(os.path.join(app, f)) as fh:
                src += fh.read()
        with open(os.path.join(app, 'tokens.css')) as fh:
            tokens = fh.read()
        for k, hexv in e['colors'].items():
            self.assertIn(f'--color-{k}: {hexv};', tokens, k)
        strings = (e['login']['copy'] + e['settings']['copy'] + [r[k] for r in e['settings']['rows'] for k in ('label', 'hint')]
                   + e['products']['nav'] + [c[k] for c in e['products']['cards'] for k in ('title', 'price', 'cta')])
        for s in strings:
            self.assertIn(s, src)
        for screen in ('login', 'settings', 'products', 'button'):
            for k in e[screen]['colors']:
                self.assertIn(k, e['colors'])
        with open(os.path.join(app, 'settings.html')) as fh:
            rows = re.findall(r'settings-row__label">([^<]+)<.*?aria-checked="(true|false)"', fh.read(), re.S)
        self.assertEqual([(r['label'], r['on']) for r in e['settings']['rows']], [(l, v == 'true') for l, v in rows])


class HarborFixture(unittest.TestCase):
    """source.py's reading of the Harbor fixtures, which the app-screens, pattern-detect and
    responsive scorers rely on."""

    def walk(self, usages):
        for u in usages:
            yield u
            yield from self.walk(u['kids'])

    def screens(self):
        for name in ('harbor', 'harbor-pages'):
            e = source.load(name)
            for stem, s in e['screens'].items():
                with open(os.path.join(HERE, 'fixtures', name, s['file'])) as f:
                    yield e, stem, s, f.read()

    def test_usages_match_the_class_names_in_the_html(self):
        marks = dict(source.COMPONENTS, **source.ROLE_CLASSES)
        for e, stem, s, html in self.screens():
            self.assertTrue(s['title'], stem)
            found = {}
            for u in self.walk(s['usages']):
                found[u['c']] = found.get(u['c'], 0) + 1
            for cls, c in marks.items():
                n = len(re.findall(r'class="(?:[^"]*\s)?%s(?:\s[^"]*)?"' % re.escape(cls), html))
                self.assertEqual(found.get(c, 0), n, (stem, cls))

    def test_a_usage_stretched_by_its_column_parent_expects_fill(self):
        stretched = []
        for e, stem, s, html in self.screens():
            for u in self.walk(s['usages']):
                if u.get('sizing'):
                    stretched.append((stem, u['c'], u['key'], u['sizing']))
        self.assertEqual(stretched, [('customers', 'Badge', 'Active', {'h': 'FILL'})],
                         'only a badge straight inside .card stretches; .stat-card .badge keeps align-self: flex-start')
        p = source.Screen()
        p.feed('<div class="card"><span class="badge">A</span><div class="card__header"><span class="badge">B</span></div>'
               '<button class="button">C</button><span class="avatar">D</span></div>'
               '<div class="stat-card"><span class="badge">E</span></div>')
        got = {u['texts'][0]: u.get('sizing') for u in self.walk(p.root['kids'])}
        self.assertEqual(got, {'A': {'h': 'FILL'}, 'B': None, 'C': {'h': 'FILL'}, 'D': None, 'E': None})

    def test_every_modifier_is_a_known_variant_value(self):
        for e, stem, s, html in self.screens():
            for cls in re.findall(r'class="([^"]+)"', html):
                for tok in cls.split():
                    if '--' not in tok:
                        continue
                    block, mod = tok.split('--', 1)
                    if block not in source.COMPONENTS:
                        continue
                    axes = source.AXES.get(source.COMPONENTS[block], {})
                    self.assertTrue(any(mod in a['values'] or (a.get('boolean') and mod == name) for name, a in axes.items()),
                                    (stem, tok))

    def test_sibling_usages_are_told_apart_by_their_strings(self):
        for e, stem, s, html in self.screens():
            def check(us):
                keyed = [u for u in us if u['c'] != 'Icon']
                for u in keyed:
                    self.assertTrue(u['key'], (stem, u['c']))
                sets = [(u['c'], tuple(sorted(u['texts']))) for u in keyed]
                self.assertEqual(len(sets), len(set(sets)), (stem, sets))
                for u in us:
                    check(u['kids'])
            check(s['usages'])

    def test_colors_come_from_the_tokens(self):
        e = source.load('harbor')
        self.assertEqual(e['colors'], source.load('harbor-pages')['colors'])
        css = ''
        for d, f in (('harbor', 'components.css'), ('harbor-pages', 'notes.html')):
            with open(os.path.join(HERE, 'fixtures', d, f)) as fh:
                css += fh.read()
        for k in set(re.findall(r'var\(--color-([a-z0-9-]+)\)', css)):
            self.assertIn(k, e['colors'])

    def test_paragraphs_and_roles(self):
        notes = source.load('harbor-pages')['screens']['notes']
        self.assertEqual(len(notes['paragraphs']), 3)
        roles = {u['c'] for u in self.walk(notes['usages'])} & set(source.ROLES)
        self.assertEqual(roles, set(source.ROLES) - {'paragraph'})


class Gate(unittest.TestCase):
    """tests/eval/gate.py: the run in fium's format, the noise file, and fium compare."""
    def result(self, **tasks):
        out = {'meta': {'file': 'K', 'model': ''}, 'cost_metrics': run.COST, 'tasks': {}}
        for t, reps in tasks.items():
            out['tasks'][t] = run.summarize(reps)
        return out

    def rep(self, passed=True, wall=100.0, tokens=1000, copy=1.0, dupes=0):
        return {'passed': passed, 'wall_s': wall, 'tokens_total': tokens, 'copy': copy,
                'newDuplicateComponents': dupes, 'lower': ['newDuplicateComponents']}

    def test_fium_export_writes_each_task_metric_in_the_run_format(self):
        """fium RULES K2: {metrics: {name: {dir, kind, samples}}}; prices in tokens and time, never dollars."""
        r = self.result(reuse=[dict(self.rep(), cost_usd=0.5, turns=10, output_tokens=7),
                               dict(self.rep(passed=False, wall=120.0, copy=0.9), cost_usd=0.6, turns=12, output_tokens=8)])
        import gate
        h = gate.fium(r)
        m = h['metrics']
        self.assertEqual(m['reuse.wall_s'], {'dir': 'lower', 'kind': 'time', 'samples': [100.0, 120.0]})
        self.assertEqual(m['reuse.tokens_total']['kind'], 'tokens')
        self.assertEqual(m['reuse.output_tokens'], {'dir': 'lower', 'kind': 'tokens', 'samples': [7, 8]})
        self.assertEqual(m['reuse.turns'], {'dir': 'lower', 'kind': 'count', 'noisy': True, 'samples': [10, 12]})
        self.assertEqual(m['reuse.copy'], {'dir': 'higher', 'kind': 'quality', 'noisy': True, 'samples': [1.0, 0.9]},
                         'an agent-scored metric whose reps disagree is judged statistically, as --flaky does')
        self.assertEqual(m['reuse.newDuplicateComponents']['dir'], 'lower', "a scorer's lower list")
        self.assertEqual(m['reuse.passed'], {'dir': 'higher', 'kind': 'quality', 'samples': [1, 0]}, 'passed stays exact')
        self.assertNotIn('noisy', m['reuse.newDuplicateComponents'], 'reps that agree stay exact')
        self.assertNotIn('reuse.cost_usd', m, 'no dollar prices')
        self.assertEqual(h['limits'], {})
        r['meta'].update(rev='abc1234', dirty=True)
        self.assertEqual({k: gate.fium(r)[k] for k in ('commit', 'dirty')}, {'commit': 'abc1234', 'dirty': True}, 'fium stamps a run with its commit')


    def stream(self, model, version='2.1.0', duration_ms=90000):
        return [json.dumps({'type': 'system', 'subtype': 'init', 'model': model, 'claude_code_version': version, 'skills': []}),
                json.dumps({'type': 'result', 'num_turns': 3, 'duration_ms': duration_ms, 'total_cost_usd': 1.0,
                            'usage': {'input_tokens': 10, 'output_tokens': 5}})]

    def test_fium_export_stamps_the_model_and_cli_version_from_the_transcript(self):
        """The model comes from the stream's init event, so a run on the CLI default is stamped too."""
        import gate
        m, _ = session.parse_stream(self.stream('claude-opus-5-5'))
        self.assertEqual((m['model'], m['claude_code_version']), ('claude-opus-5-5', '2.1.0'))
        r = self.result(recon=[dict(self.rep(), **m), dict(self.rep(), **m)])
        self.assertEqual(gate.fium(r)['env'], {'model': 'claude-opus-5-5', 'claude_code_version': '2.1.0'})
        r['meta']['model'] = 'claude-opus-5-5'
        for rep in r['tasks']['recon']['reps']:
            del rep['model'], rep['claude_code_version']
        self.assertEqual(gate.fium(r)['env'], {'model': 'claude-opus-5-5'}, 'an unstamped transcript falls back to --model')

    def test_another_model_is_not_comparable(self):
        import gate
        if not os.path.exists(gate.FIUM):
            self.skipTest('no fium at ' + gate.FIUM)
        def res(model):
            m, _ = session.parse_stream(self.stream(model))
            return self.result(recon=[dict(self.rep(), **m), dict(self.rep(), **m)])
        with tempfile.TemporaryDirectory() as tmp:
            paths = {}
            for name, model in (('base', 'claude-opus-5-5'), ('same', 'claude-opus-5-5'), ('other', 'claude-sonnet-5-5')):
                paths[name] = os.path.join(tmp, name + '.json')
                with open(paths[name], 'w') as f:
                    json.dump(res(model), f)
            self.assertEqual(gate.gate(paths['base'], paths['same'], tasks={'recon'}), 0)
            import contextlib, io
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                code = gate.gate(paths['base'], paths['other'], tasks={'recon'})
            self.assertEqual(code, 1)
            self.assertIn('not comparable', buf.getvalue())

    def test_startup_is_its_own_time_metric(self):
        import gate
        r = self.result(recon=[dict(self.rep(), startup_s=4.0), dict(self.rep(), startup_s=6.0)])
        self.assertEqual(gate.fium(r)['metrics']['recon.startup_s'], {'dir': 'lower', 'kind': 'time', 'samples': [4.0, 6.0]})

    def test_noise_file_forgives_one_more_of_the_rare_counts_on_every_task(self):
        with open(os.path.join(HERE, 'noise.json')) as f:
            noise = json.load(f)
        with open(os.path.join(HERE, 'baseline.json')) as f:
            tasks = json.load(f)['tasks']
        for t in tasks:
            for k in ('failed_tool_calls', 'unhinted_errors', 'lost_replies'):
                self.assertEqual(noise['abs'].get(f'{t}.{k}'), 1, f'{t}.{k}')
            self.assertEqual(noise['abs'].get(f'{t}.input_tokens'), 5, 'uncached input moves by a few tokens a run')
        self.assertEqual(noise.get('rel', {}), {}, 'rel stays at fium\'s 10% default until an A/A run measures it')

    def test_gate_compares_with_this_repo_and_its_noise_file(self):
        import gate
        cmd = gate.command('/tmp/b.json', '/tmp/r.json')
        self.assertEqual(cmd[:4], [gate.FIUM, 'compare', '/tmp/b.json', '/tmp/r.json'])
        self.assertEqual(cmd[cmd.index('--repo') + 1], os.path.dirname(os.path.dirname(HERE)))
        self.assertEqual(cmd[cmd.index('--noise') + 1], gate.NOISE)
        self.assertNotIn('--since', cmd, 'fium compare reads no commit trailers')

    def test_gate_is_fium_price_compare_with_the_noise_file(self):
        import gate
        if not os.path.exists(gate.FIUM):
            self.skipTest('no fium at ' + gate.FIUM)
        def res(**kw):
            return self.result(reuse=[dict(self.rep(), failed_tool_calls=kw.get('failed', 0), turns=10),
                                      dict(self.rep(copy=kw.get('copy', 1.0)), failed_tool_calls=kw.get('failed', 0), turns=10)])
        with tempfile.TemporaryDirectory() as tmp:
            def write(name, r):
                p = os.path.join(tmp, name)
                with open(p, 'w') as f:
                    json.dump(r, f)
                return p
            base = write('b.json', res())
            self.assertEqual(gate.gate(base, write('same.json', res())), 0)
            self.assertEqual(gate.gate(base, write('one.json', res(failed=1))), 0, 'one more failed call is inside the abs noise')
            self.assertEqual(gate.gate(base, write('two.json', res(failed=2))), 1)
            self.assertEqual(gate.gate(base, write('worse.json', res(copy=0.9))), 1, 'a quality drop blocks')


class Runs(unittest.TestCase):
    """A live run's results land outside the repo, in fium's runs folder (fium RULES K2)."""

    def test_goals_run_cells_pass_eval_reps(self):
        """A loop's attempt runs 2 reps unless EVAL_REPS says otherwise; run.py's own default is for a baseline."""
        with open(os.path.join(ROOT, 'GOALS.md')) as f:
            cells = [l for l in f if 'tests/eval/run.py' in l]
        self.assertTrue(cells)
        for l in cells:
            self.assertIn('--reps "${EVAL_REPS:-2}"', l)


    def test_results_default_to_fium_home_runs_named_after_the_main_checkout(self):
        old = os.environ.get('FIUM_HOME')
        os.environ['FIUM_HOME'] = home = tempfile.mkdtemp()
        try:
            common = subprocess.run(['git', '-C', HERE, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                    capture_output=True, text=True).stdout.strip()
            self.assertEqual(plan.runs_dir(), os.path.join(home, 'runs', os.path.basename(os.path.dirname(common))))
        finally:
            if old is None:
                os.environ.pop('FIUM_HOME')
            else:
                os.environ['FIUM_HOME'] = old


class Scope(unittest.TestCase):
    """run.py's default --tasks: what fium affects says the change since the baseline can move."""

    def test_scope_picks_the_tasks_and_prices_them(self):
        every = [t['id'] for t in plan.load_tasks([])]
        self.assertEqual(plan.scoped({'tasks': '*'}), every)
        self.assertEqual(plan.scoped({'tasks': ['recon', 'effects']}), ['recon', 'effects'])
        self.assertEqual(plan.scoped({'tasks': []}), [])
        base = {'tasks': {'recon': {'median': {'tokens_total': 44000, 'turns': 2}},
                          'effects': {'median': {'tokens_total': 90000, 'turns': 4}}}}
        self.assertEqual(plan.expected_tokens(['recon', 'effects'], 2, base), 268000)
        self.assertEqual(plan.expected_tokens(['recon', 'new-task'], 2, base), 88000, 'a task the baseline lacks adds nothing it can price')

    def test_gate_scopes_a_stamped_run_to_what_its_commit_can_move(self):
        import gate
        self.assertIsNone(gate.default_tasks({'meta': {}}), 'an unstamped run is gated on every task it shares')
        cmd = gate.affects_command('aaa1111', 'bbb2222')
        self.assertEqual(cmd[1:3], ['affects', 'aaa1111..bbb2222'])

    def test_run_selection_is_tooling_and_run_py_is_the_harness(self):
        """plan.py chooses and prices runs; run.py seeds pages and wraps scorers, so only it moves every task."""
        sys.path.insert(0, os.path.join(ROOT, 'tests', 'cases'))
        import case
        self.assertEqual(case.affected(['tests/eval/plan.py'], ROOT), [])
        self.assertEqual(len(case.affected(['tests/eval/run.py'], ROOT)), len(plan.load_tasks([])))
        for name in ('main', 'load_tasks', 'scoped', 'tab_problem', 'file_tabs'):
            self.assertFalse(hasattr(run, name), f'run.py still has {name}')
        for name in ('compose', 'run_rep', 'summarize', 'COST'):
            self.assertTrue(hasattr(run, name), f'run.py lost {name}')

    def test_scope_asks_fium_for_the_change_since_the_baseline_was_refreshed(self):
        cmd = plan.affects_command('abc1234')
        self.assertEqual(cmd[1:3], ['affects', 'abc1234..HEAD'])
        self.assertEqual(cmd[cmd.index('--rules') + 1], os.path.join(HERE, 'affects.json'))
        self.assertIn('--json', cmd)


class Stream(unittest.TestCase):
    def test_parse_counts_subagents_and_sums_models(self):
        out = subprocess.run([sys.executable, os.path.join(HERE, 'offline', 'fake_claude.py'), '-p',
                              '/figma-eval:figma-cdp x', '--plugin-dir', ROOT + '/tests/eval/offline/plugin_absent'],
                             capture_output=True, text=True)
        self.assertNotEqual(out.returncode, 0, 'fake_claude checks the wrapper exists')
        with tempfile.TemporaryDirectory() as d:
            plugin = session.make_plugin(ROOT, d)
            r = subprocess.run([sys.executable, os.path.join(HERE, 'offline', 'fake_claude.py')] +
                               session.command('claude', plugin, 'x')[1:], capture_output=True, text=True,
                               env=session.clean_env())
        self.assertEqual(r.returncode, 0, r.stderr)
        m, text = session.parse_stream(r.stdout.splitlines())
        self.assertEqual((m['tool_calls'], m['failed_tool_calls'], m['turns']), (3, 1, 4))
        self.assertEqual((m['input_tokens'], m['output_tokens'], m['cache_read_tokens'], m['cache_write_tokens']), (110, 55, 1000, 200))
        self.assertEqual(m['tokens_total'], 1365)
        self.assertEqual((m['cost_usd'], m['session_error'], m['skill_listed']), (0.5, False, True))
        self.assertEqual(text, 'Done.')

    def test_turns_count_every_model_response_workers_included(self):
        """One turn per assistant response, a worker's too, as tool_calls already counts; a message
        streamed in several events (one per content block) is one turn."""
        a = lambda mid, parent=None: json.dumps({'type': 'assistant', 'parent_tool_use_id': parent,
                                                 'message': {'id': mid, 'content': []}})
        res = json.dumps({'type': 'result', 'num_turns': 1, 'total_cost_usd': 1.0})
        m, _ = session.parse_stream([a('m1'), a('m1'), a('m2'), a('w1', 'toolu_1'), a('w2', 'toolu_1'), res])
        self.assertEqual(m['turns'], 4)

    def test_turns_fall_back_to_num_turns_without_message_ids(self):
        res = lambda turns: json.dumps({'type': 'result', 'num_turns': turns, 'total_cost_usd': 1.0})
        m, _ = session.parse_stream([res(10), res(1), res(3)])
        self.assertEqual(m['turns'], 14)

    def test_reparse_refreshes_session_metrics_and_keeps_scores(self):
        import reparse
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, 'layout-1.jsonl'), 'w') as f:
                f.write('\n'.join(json.dumps({'type': 'result', 'num_turns': n, 'total_cost_usd': 2.0}) for n in (10, 4)))  # no ids: num_turns
            res = {'tasks': {'layout': run.summarize([{'rep': 1, 'turns': 4, 'copy': 1, 'wall_s': 9, 'passed': True}])}}
            m = reparse.reparse(res, d)['tasks']['layout']['median']
            self.assertEqual((m['turns'], m['copy'], m['wall_s'], m['cost_usd']), (14, 1, 9, 2.0))

    def test_wall_time_is_the_sessions_own_duration(self):
        """wall_s is the result event's duration_ms, so the CLI's cold start is left out of it."""
        m, _ = session.parse_stream([json.dumps({'type': 'result', 'num_turns': 1, 'duration_ms': 91250, 'total_cost_usd': 1.0})])
        self.assertEqual(m['wall_s'], 91.25)

    def test_wall_time_covers_every_segment(self):
        """A session whose background workers report back ends one result event per segment, each with its own duration."""
        seg = lambda ms: json.dumps({'type': 'result', 'num_turns': 1, 'duration_ms': ms, 'total_cost_usd': 1.0})
        m, _ = session.parse_stream([seg(251084), seg(4589), seg(71905)])
        self.assertEqual(m['wall_s'], 327.58)

    def test_run_session_splits_startup_from_wall_and_warms_the_daemon_first(self):
        """startup_s is the process's wall time minus duration_ms; the skill's perch daemon is warmed
        with the session's env before the clock starts."""
        calls = []
        saved = run.warm
        run.warm = lambda a, env: calls.append((a.skill_dir, env['FIGMA_BACKEND']))
        try:
            a = types.SimpleNamespace(file=FILE, skill_dir=ROOT, claude=os.path.join(HERE, 'offline', 'fake_claude.py'),
                                      model=None, max_budget=None, tab=None, transcripts=None, session_timeout=60)
            with tempfile.TemporaryDirectory() as tmp:
                m, _ = run.run_session({'prompt': 'x {FILE_URL}'}, {'task': 't', 'rep': 1, 'pageId': '1:2', 'pageName': 'p'}, a, tmp)
        finally:
            run.warm = saved
        self.assertEqual(calls, [(ROOT, 'perch')])
        self.assertEqual(m['wall_s'], 0.01, 'from the fake transcript\'s duration_ms')
        self.assertGreater(m['startup_s'], 0)
        self.assertIn('startup_s', run.COST)

    def test_reparse_is_deterministic(self):
        """The same stored transcripts give the same metrics every time, and a reparsed run reparses to itself."""
        import copy, reparse
        with tempfile.TemporaryDirectory() as d:
            r = subprocess.run([sys.executable, os.path.join(HERE, 'offline', 'fake_claude.py'), '-p', '/figma-eval:figma-cdp x',
                                '--plugin-dir', session.make_plugin(ROOT, d), '--setting-sources', 'project',
                                '--strict-mcp-config', '--allowedTools', 'Bash'], capture_output=True, text=True, env=session.clean_env())
            self.assertEqual(r.returncode, 0, r.stderr)
            for n in (1, 2):
                with open(os.path.join(d, f'layout-{n}.jsonl'), 'w') as f:
                    f.write(r.stdout)
            res = {'tasks': {'layout': run.summarize([{'rep': n, 'copy': 1, 'wall_s': 3.0, 'passed': True} for n in (1, 2)])}}
            once = reparse.reparse(copy.deepcopy(res), d)
            self.assertEqual(once, reparse.reparse(copy.deepcopy(res), d))
            self.assertEqual(once, reparse.reparse(copy.deepcopy(once), d))
            rep = once['tasks']['layout']['reps'][0]
            self.assertEqual((rep['wall_s'], rep['startup_s']), (0.01, 2.99), 'an old wall_s keeps its startup share')

    def test_no_result_event_is_a_session_error(self):
        m, _ = session.parse_stream(['{"type":"system","subtype":"init","skills":[]}', 'not json'])
        self.assertTrue(m['session_error'])
        self.assertFalse(m['skill_listed'])

    def test_the_file_lock_ignores_tmpdir(self):
        """Callers in different sessions have different TMPDIRs and must still queue on one lock."""
        saved = os.environ.get('TMPDIR')
        try:
            os.environ['TMPDIR'] = tempfile.mkdtemp()
            tempfile.tempdir = None
            a = run.lock_path('K')
            os.environ['TMPDIR'] = tempfile.mkdtemp()
            tempfile.tempdir = None
            self.assertEqual(a, run.lock_path('K'))
        finally:
            if saved is None:
                os.environ.pop('TMPDIR', None)
            else:
                os.environ['TMPDIR'] = saved
            tempfile.tempdir = None

    def test_sessions_reach_figma_only_through_perch(self):
        """No CDP fallback: it can reach another browser's copy of the file, or the user's other files."""
        saved = dict(os.environ)
        try:
            os.environ.update(FIGMA_BACKEND='cdp', FIGMA_CDP_PORT='9222')
            e = run.session_env(types.SimpleNamespace(tab=None))
            self.assertEqual(e['FIGMA_BACKEND'], 'perch')
            self.assertNotIn('FIGMA_CDP_PORT', e)
        finally:
            os.environ.clear()
            os.environ.update(saved)

    def test_sessions_cannot_call_agent_browser(self):
        cmd = session.command('claude', '/p', 'x')
        self.assertEqual(cmd[cmd.index('--disallowedTools') + 1], 'Bash(agent-browser:*)')

    def test_two_tabs_on_the_file_need_an_explicit_tab(self):
        """Setup and the session could each land on a different tab, one of them out of date."""
        two = [{'tabId': 'chrome:1'}, {'tabId': 'canary:2'}]
        self.assertIn('--tab', plan.tab_problem(two, None))
        self.assertIsNone(plan.tab_problem(two, 'chrome:1'))
        self.assertIn('not open', plan.tab_problem(two, 'chrome:9'))
        self.assertIsNone(plan.tab_problem([{'tabId': 'chrome:1'}], None))
        self.assertIn('no tab', plan.tab_problem([], None))

    def test_a_lone_room_tab_on_the_file_is_the_default(self):
        """A room runs locked, so an unattended run takes it over the browser tab without --tab."""
        tabs = [{'tabId': 'canary:2'}, {'tabId': 'room:main:AB12'}]
        self.assertEqual(plan.default_tab(tabs, None), 'room:main:AB12')
        self.assertIsNone(plan.tab_problem(tabs, plan.default_tab(tabs, None)))
        self.assertEqual(plan.default_tab(tabs, 'canary:2'), 'canary:2', 'an explicit --tab wins')
        two = tabs + [{'tabId': 'room:main:CD34'}]
        self.assertIsNone(plan.default_tab(two, None), 'two room tabs: still ambiguous')
        self.assertIn('--tab', plan.tab_problem(two, plan.default_tab(two, None)))
        self.assertIsNone(plan.default_tab([{'tabId': 'canary:2'}], None))

    def test_clean_env_drops_host_session_vars(self):
        saved = dict(os.environ)
        try:
            os.environ.update(CLAUDECODE='1', CLAUDE_CODE_SESSION_ID='s', CLAUDE_CODE_OAUTH_TOKEN='t')
            e = session.clean_env()
            self.assertNotIn('CLAUDECODE', e)
            self.assertNotIn('CLAUDE_CODE_SESSION_ID', e)
            self.assertEqual(e['CLAUDE_CODE_OAUTH_TOKEN'], 't')
        finally:
            os.environ.clear()
            os.environ.update(saved)


class RunEndToEnd(StubFigma):
    """run.py with the fake claude: recon passes (the fake answers it right and changes
    nothing), fidelity-edit fails (the fake fixes nothing), pages go away unless --keep."""

    def run_py(self, *args):
        out = os.path.join(self.tmp.name, 'out.json')
        r = subprocess.run([sys.executable, os.path.join(HERE, 'run.py'), '--file', FILE, '--claude',
                            os.path.join(HERE, 'offline', 'fake_claude.py'), '--out', out, *args],
                           capture_output=True, text=True, env=os.environ)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(out) as f:
            return json.load(f), r.stderr

    def pages(self):
        path = os.path.join(self.tmp.name, 'pages.js')
        with open(path, 'w') as f:
            f.write('figma.root.children.map(function (p) { return p.name; })')
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_run.py'), path], capture_output=True, text=True)
        return json.loads(r.stdout)

    def test_two_tasks_two_reps(self):
        out, log = self.run_py('--tasks', 'recon,fidelity-edit', '--reps', '2')
        self.assertEqual(out['meta']['reps'], 2)
        self.assertEqual(out['cost_metrics'], run.COST)
        recon, fid = out['tasks']['recon'], out['tasks']['fidelity-edit']
        self.assertEqual(recon['pass_rate'], 1, recon['reps'])
        self.assertEqual(fid['pass_rate'], 0)
        self.assertEqual(recon['median']['tokens_total'], 1365)
        self.assertEqual(recon['median']['failed_tool_calls'], 1)
        self.assertEqual(recon['median']['mutated'], 0)
        self.assertEqual(fid['median']['idsPreserved'], 1)
        self.assertIn('newTopLevel', fid['lower'])
        self.assertEqual(len(fid['reps']), 2)
        self.assertIn('recon 2/2', log)
        self.assertEqual(self.pages(), ['Page 1'])

    def test_fixture_tasks_score_an_untouched_page(self):
        out, _ = self.run_py('--tasks', 'app-screens,pattern-detect,responsive', '--reps', '1')
        for t in ('app-screens', 'pattern-detect', 'responsive'):
            rep = out['tasks'][t]['reps'][0]
            self.assertNotIn('error', rep, t)
            self.assertFalse(rep['passed'], t)
        self.assertEqual(out['tasks']['pattern-detect']['median']['oldCopyKept'], 1)
        self.assertEqual(out['tasks']['app-screens']['median']['screensFound'], 0)
        self.assertEqual(self.pages(), ['Page 1'])

    def test_keep_leaves_the_pages(self):
        self.run_py('--tasks', 'effects', '--reps', '1', '--keep')
        self.assertEqual(self.pages(), ['eval/effects/1'])

    def test_seed_failure_is_recorded_not_raised(self):
        os.environ['PERCH_STUB_ERROR'] = 'timeout: stub'
        try:
            out, _ = self.run_py('--tasks', 'recon', '--reps', '1')
        finally:
            os.environ.pop('PERCH_STUB_ERROR')
        rep = out['tasks']['recon']['reps'][0]
        self.assertFalse(rep['passed'])
        self.assertIn('setup', rep['error'])


@unittest.skipUnless(shutil.which(os.environ.get('CLAUDE_BIN', 'claude')) and not os.environ.get('EVAL_SKIP_PROBE'),
                     'needs the claude CLI (EVAL_SKIP_PROBE=1 skips)')
class SkillDirProbe(unittest.TestCase):
    """The real CLI, a fake Messages API: the session loads the --skill-dir copy only."""

    def test_probe(self):
        r = subprocess.run([sys.executable, os.path.join(HERE, 'session.py'), 'probe'], capture_output=True, text=True,
                           timeout=300)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == '__main__':
    unittest.main()
