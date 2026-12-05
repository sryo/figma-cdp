#!/usr/bin/env python3
"""Offline tests for the capture import: figma_capture.py's componentize pass and
figma_importer.js's sizing, constraints and component output.

No Figma: tests/import_replay.js replays `figma_capture.py import --dry-run` evals against
the stub Plugin API in tests/figma_stub.js and dumps the resulting node tree.
tests/capture_spec.json is a hand-built walker spec mirroring tests/capture_fixture.html.

  python3 tests/importer_test.py
"""
import copy, json, os, subprocess, sys, tempfile, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SPEC = os.path.join(ROOT, 'tests', 'capture_spec.json')
sys.path.insert(0, ROOT)
import figma_capture  # noqa: E402


def load_spec():
    with open(SPEC) as f:
        return json.load(f)


def run_stub(spec_path, *flags):
    with tempfile.TemporaryDirectory() as d:
        dump = os.path.join(d, 'tree.json')
        r = subprocess.run(['node', os.path.join(ROOT, 'tests', 'import_replay.js'), spec_path,
                            '--dump', dump, *flags], capture_output=True, text=True)
        if r.returncode != 0:
            raise AssertionError(f'import_replay exit {r.returncode}\n{r.stdout}\n{r.stderr}')
        with open(dump) as f:
            out = json.load(f)
    byId = {}

    def index(n):
        byId[n['id']] = n
        for c in n.get('children', []):
            index(c)
    for n in out['tree']:
        index(n)
    out['node'] = lambda i: byId[out['ids'][str(i)]]
    out['all'] = list(byId.values())
    return out


def run_edited(edit, *flags):
    """Run the stub on a copy of capture_spec.json changed by edit(nodes)."""
    spec = load_spec()
    edit(spec['nodes'])
    with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as f:
        json.dump(spec, f)
    try:
        return spec, run_stub(f.name, *flags)
    finally:
        os.unlink(f.name)


def lis_of(nodes):
    return [n for n in nodes if n['tag'] == 'li']


def idx(spec, ax):
    return next(n['i'] for n in spec['nodes'] if n['axName'] == ax)


class Sizing(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_spec()
        cls.out = run_stub(SPEC)

    def sizing(self, i):
        return self.out['node'](i)['sizing']

    def test_no_warnings(self):
        self.assertEqual(self.out['report']['warnings'], [])

    def test_auto_width_in_flow_stretches_and_auto_height_hugs(self):
        self.assertEqual(self.sizing(idx(self.spec, 'card-list')), ['FILL', 'HUG'])
        self.assertEqual(self.sizing(idx(self.spec, 'root')), ['FILL', 'HUG'])

    def test_parent_of_a_filling_child_keeps_its_captured_size(self):
        row = self.out['node'](idx(self.spec, 'flex-row'))
        self.assertEqual(row['sizing'], ['FILL', 'FIXED'])
        self.assertEqual(row['height'], 80)

    def test_root_keeps_its_captured_width(self):
        self.assertEqual(self.sizing(0), ['FIXED', 'HUG'])

    def test_flex_grow_and_pct_fill_px_stays_fixed(self):
        self.assertEqual(self.sizing(idx(self.spec, 'grow-card')), ['FILL', 'FILL'])
        self.assertEqual(self.sizing(idx(self.spec, 'px-card')), ['FIXED', 'FILL'])
        self.assertEqual(self.sizing(idx(self.spec, 'pct-card')), ['FILL', 'FILL'])

    def test_unstretched_single_line_textbox_hugs(self):
        button = next(n for n in self.spec['nodes'] if n['tag'] == 'button')
        self.assertEqual(self.sizing(button['i']), ['HUG', 'HUG'])

    def test_leaf_frames_never_hug(self):
        self.assertEqual(self.sizing(idx(self.spec, 'overlay')), ['FIXED', 'FIXED'])

    def test_wrapping_text_fills_its_stretched_slot(self):
        card = next(n for n in self.spec['nodes'] if n['tag'] == 'li')
        body = next(n for n in self.spec['nodes'] if n['parent'] == card['i'] and n['tag'] == 'p')
        node = self.out['node'](body['i'])
        self.assertEqual(node['type'], 'TEXT')
        self.assertEqual(node['sizing'][0], 'FILL')

    def test_frame_with_only_positioned_children_keeps_its_height(self):
        def all_absolute(nodes):
            nodes[7]['styles']['position'] = 'absolute'
        for flags in [(), ('--chunk-bytes', '1500')]:
            spec, out = run_edited(all_absolute, *flags)
            self.assertEqual(out['node'](idx(spec, 'abs-parent'))['sizing'], ['FILL', 'FIXED'])
            self.assertEqual(out['node'](idx(spec, 'card-list'))['sizing'], ['FILL', 'HUG'])

    def test_wrapping_row_never_hugs_its_width(self):
        def wrap(nodes):
            nodes[44]['styles'].update(flexWrap='wrap', alignSelf='flex-start')
        spec, out = run_edited(wrap)
        self.assertEqual(out['node'](44)['sizing'], ['FIXED', 'HUG'])

    def test_no_legacy_layout_fields(self):
        for n in self.out['all']:
            self.assertEqual(n.get('layoutGrow', 0), 0, n['name'])
            self.assertEqual(n.get('layoutAlign', 'INHERIT'), 'INHERIT', n['name'])


class Constraints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_spec()
        cls.out = run_stub(SPEC)

    def node(self, ax):
        return self.out['node'](idx(self.spec, ax))

    def test_right_top_badge_is_absolute_and_pinned_right(self):
        n = self.node('abs-child')
        self.assertEqual(n['positioning'], 'ABSOLUTE')
        self.assertEqual(n['constraints'], ['MAX', 'MIN'])

    def test_both_edges_stretch(self):
        self.assertEqual(self.node('overlay')['constraints'], ['STRETCH', 'STRETCH'])

    def test_centered_and_bottom(self):
        self.assertEqual(self.node('centered')['constraints'], ['CENTER', 'MAX'])

    def test_absolute_child_of_none_parent(self):
        n = self.node('grid-pin')
        self.assertEqual(n['positioning'], 'AUTO')
        self.assertEqual(n['constraints'], ['MAX', 'MAX'])

    def test_in_flow_children_keep_default_constraints(self):
        self.assertEqual(self.node('px-card')['constraints'], ['MIN', 'MIN'])


class Transform3D(unittest.TestCase):
    """A walker `xf3` becomes the layer's transform3d, and its parent's `scene` that frame's scene3d."""
    TILT = {'translateZ': 12, 'rotateX': 0, 'rotateY': 35, 'rotateZ': 0}
    FIXED = dict(TILT, type='FIXED_ORDER', backfaceVisible=True, visible=True)
    CENTRE = {'x': {'unit': 'PERCENT', 'value': 50}, 'y': {'unit': 'PERCENT', 'value': 50}}

    def build(self, ax, xf3, scene=None, flags=()):
        def edit(ns):
            n = ns[idx({'nodes': ns}, ax)]
            n['xf3'] = xf3
            if scene:
                ns[n['parent']]['scene'] = scene
        spec, out = run_edited(edit, *flags)
        n = out['node'](idx(spec, ax))
        up = out['node'](spec['nodes'][idx(spec, ax)]['parent'])
        return n, up, out['report']

    def test_an_absolute_layer_keeps_its_tilt_and_its_parent_the_perspective(self):
        for flags in [(), ('--chunk-bytes', '1500')]:
            n, up, report = self.build('abs-child', self.TILT, {'perspective': 800}, flags)
            self.assertEqual(n['transform3d'], self.FIXED)
            self.assertEqual(n['transformOrigin'], self.CENTRE)
            self.assertEqual(up['scene3d'], {'perspective': 800, 'preserve3d': False, 'visible': True})
            self.assertEqual(report['warnings'], [])
            self.assertEqual([f for f in report['flagged'] if f['nodeId'] == n['id']], [])
            self.assertNotIn('[capture:', n['name'])

    def test_an_in_flow_layer_keeps_its_slot(self):
        n, up, report = self.build('px-card', self.TILT)
        self.assertEqual(n['transform3d'], self.FIXED)
        self.assertEqual(n['positioning'], 'AUTO')
        self.assertNotIn('scene3d', up)
        self.assertNotIn('[capture:', n['name'])

    def test_origin_and_backface(self):
        n, up, _ = self.build('abs-child', dict(self.TILT, origin=[0, 12], backfaceVisible=False), {'perspective': 500, 'preserve3d': True})
        self.assertEqual(n['transform3d'], dict(self.FIXED, backfaceVisible=False))
        self.assertEqual(n['transformOrigin'], {'x': {'unit': 'PIXELS', 'value': 0}, 'y': {'unit': 'PIXELS', 'value': 12}})
        self.assertEqual(up['scene3d'], {'perspective': 500, 'preserve3d': True, 'visible': True})

    def test_preserve_3d_with_no_perspective_gets_a_far_viewer(self):
        _, up, _ = self.build('abs-child', self.TILT, {'preserve3d': True})
        self.assertEqual(up['scene3d'], {'perspective': 1e6, 'preserve3d': True, 'visible': True})

    def test_a_scene_with_no_tilted_child_is_left_off(self):
        def edit(ns):
            ns[idx({'nodes': ns}, 'abs-parent')]['scene'] = {'perspective': 800}
        spec, out = run_edited(edit)
        self.assertNotIn('scene3d', out['node'](idx(spec, 'abs-parent')))


class Annotate(unittest.TestCase):
    def setUp(self):
        self.spec = load_spec()

    def groups(self, nodes):
        figma_capture.componentize(nodes)
        return sorted(n['i'] for n in nodes if n.get('rep') and 'name' in n['rep'])

    def test_cards_and_cousin_stats_become_components(self):
        nodes = self.spec['nodes']
        masters = self.groups(nodes)
        tags = [nodes[i]['tag'] for i in masters]
        self.assertEqual(sorted(tags), ['div', 'li'])
        li = next(nodes[i] for i in masters if nodes[i]['tag'] == 'li')
        self.assertEqual(li['rep'], {'m': li['i'], 'name': 'listitem'})
        stat = next(nodes[i] for i in masters if nodes[i]['tag'] == 'div')
        self.assertEqual(stat['rep']['name'], 'stat')

    def test_only_varying_text_becomes_a_property(self):
        nodes = self.spec['nodes']
        figma_capture.componentize(nodes)
        li = next(n for n in nodes if n['tag'] == 'li')
        kids = [n for n in nodes if n['parent'] == li['i']]
        self.assertEqual([k['rep'].get('prop') for k in kids], ['heading', 'p', None])
        self.assertTrue(all(k['rep']['c'] == li['i'] for k in kids))

    def test_other_members_point_at_master_layers(self):
        nodes = self.spec['nodes']
        figma_capture.componentize(nodes)
        lis = [n for n in nodes if n['tag'] == 'li']
        self.assertEqual(lis[2]['rep'], {'m': lis[0]['i']})
        kid = next(n for n in nodes if n['parent'] == lis[2]['i'])
        self.assertEqual(kid['rep'], {'src': lis[0]['i'] + 1, 'in': lis[2]['i']})

    def test_style_difference_splits_a_group(self):
        nodes = self.spec['nodes']
        self.groups(nodes)
        chips = [n for n in nodes if n['parent'] == idx(self.spec, 'chips')]
        self.assertTrue(all('rep' not in n for n in chips))

    def test_two_members_are_not_enough(self):
        nodes = self.spec['nodes']
        lis = [n['i'] for n in nodes if n['tag'] == 'li']
        drop = set(range(lis[2], lis[2] + 8))  # the last two cards and their kids
        kept = [copy.deepcopy(n) for n in nodes if n['i'] not in drop]
        for k, n in enumerate(kept):
            n['i'] = k
        remap = {old: k for k, old in enumerate(n0['i'] for n0 in nodes if n0['i'] not in drop)}
        for n, old in zip(kept, [n0 for n0 in nodes if n0['i'] not in drop]):
            n['parent'] = remap.get(old['parent'], -1)
        masters = self.groups(kept)
        self.assertEqual([kept[i]['tag'] for i in masters], ['div'])

    def split_off(self, edit):
        """Mark after edit(nodes); return which li cards stayed in the group."""
        nodes = self.spec['nodes']
        edit(nodes)
        figma_capture.componentize(nodes)
        return ['rep' in li for li in lis_of(nodes)]

    def test_transform_splits_a_member(self):
        def tilt(ns):
            lis_of(ns)[1]['xf'] = [0.98, 0.17, -0.17, 0.98, 0, 0]
        self.assertEqual(self.split_off(tilt), [True, False, True, True])

    def test_a_3d_tilt_splits_a_member(self):
        def tilt(ns):
            lis_of(ns)[1]['xf3'] = {'translateZ': 0, 'rotateX': 0, 'rotateY': 35, 'rotateZ': 0}
        self.assertEqual(self.split_off(tilt), [True, False, True, True])

    def test_a_scene_splits_a_member(self):
        def scene(ns):
            lis_of(ns)[1]['scene'] = {'perspective': 800}
        self.assertEqual(self.split_off(scene), [True, False, True, True])

    def test_wrapping_text_splits_a_member(self):
        def wrap(ns):
            ns[lis_of(ns)[2]['i'] + 2]['lines'] = 2
        self.assertEqual(self.split_off(wrap), [True, True, False, True])

    def test_fixed_size_difference_splits_a_member(self):
        def fixed(ns):
            for li in lis_of(ns):
                ns[li['i'] + 3]['styles']['sz'] = ['px', 'auto']
            ns[lis_of(ns)[3]['i'] + 3]['rect']['w'] = 120
        self.assertEqual(self.split_off(fixed), [True, True, True, False])

    def test_offset_outside_auto_layout_splits_a_member(self):
        def grid(ns):
            for li in lis_of(ns):
                li['styles']['display'] = 'grid'
            ns[lis_of(ns)[1]['i'] + 3]['rect']['x'] += 40
        self.assertEqual(self.split_off(grid), [True, False, True, True])

    def test_image_mode_splits_a_member(self):
        def img(ns):
            for k, li in enumerate(lis_of(ns)):
                ns[li['i'] + 3]['image'] = {'asset': 'a1', 'mode': 'TILE' if k == 0 else 'FILL'}
        self.assertEqual(self.split_off(img), [False, True, True, True])

    def test_outermost_group_wins(self):
        nodes = self.spec['nodes']
        figma_capture.componentize(nodes)
        li = next(n for n in nodes if n['tag'] == 'li')
        button = next(n for n in nodes if n['parent'] == li['i'] and n['tag'] == 'button')
        self.assertNotIn('m', button['rep'])


class Page(unittest.TestCase):
    """What a browser paints that the captured boxes don't carry: the page's own background,
    its viewport's clip, tiled backgrounds and vertical text."""

    def test_a_page_with_no_background_is_white_and_clips_like_a_viewport(self):
        spec, out = run_edited(lambda nodes: None)
        root = out['node'](0)
        self.assertEqual(root['fills'], [{'r': 1, 'g': 1, 'b': 1}])
        self.assertTrue(root['clips'])

    def test_the_body_background_paints_the_page(self):
        def edit(nodes):
            nodes[1]['tag'] = 'body'
            nodes[1]['styles']['bg'] = {'r': 0.1, 'g': 0.2, 'b': 0.3, 'a': 1}
        spec, out = run_edited(edit)
        self.assertEqual(out['node'](0)['fills'], [{'r': 0.1, 'g': 0.2, 'b': 0.3}])

    def test_a_tiled_svg_background_repeats_at_its_size(self):
        svg = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="600" viewBox="0 0 13 600"><path d="M8 0C9 300 7 600 9 600" fill="none" stroke="#131313" stroke-width="3.4"/></svg>'
        spec = load_spec()
        spec['assets'] = {'a9': {'kind': 'svg', 'svg': svg, 'w': 13, 'h': 600}}
        n = spec['nodes'][2]
        n.update({'rect': dict(n['rect'], w=52, h=490), 'text': '', 'runs': None, 'image': {'asset': 'a9', 'mode': 'TILE', 'tile': {'w': 6.24, 'h': 288, 'x': 0, 'y': 0, 'repeat': 'repeat-y'}}})
        n.pop('lines', None)
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as f:
            json.dump(spec, f)
        try:
            out = run_stub(f.name)
        finally:
            os.unlink(f.name)
        node = out['node'](n['i'])
        tiles = [c for c in out['all'] if c['name'].startswith('[cap:%d] tile' % n['i'])]
        self.assertEqual(len(tiles), 2, [c['name'] for c in out['all'] if '[cap:%d]' % n['i'] in c['name']])
        self.assertEqual([(round(t['width'], 2), round(t['height'])) for t in tiles], [(6.24, 288)] * 2)
        self.assertEqual(sorted(round(t['y']) for t in tiles), [0, 288])
        self.assertTrue(node['clips'])

    def test_vertical_text_reads_down_the_box(self):
        def edit(nodes):
            t = next(n for n in nodes if n.get('text') and not n.get('runs'))
            t['rect'] = dict(t['rect'], w=14, h=228)
            t['styles']['writingMode'] = 'vertical-rl'
            t['lines'] = 1
        spec, out = run_edited(edit)
        t = next(n for n in spec['nodes'] if n['styles'].get('writingMode'))
        node = out['node'](t['i'])
        text = node if node['type'] == 'TEXT' else next(c for c in node['children'] if c['type'] == 'TEXT')
        self.assertEqual(text['rotation'], -90)


class AutoMargins(unittest.TestCase):
    """A block centred or pushed right by auto margins (margin: 0 auto) sits where the browser
    put it: its column's children align to the centre (or end) when every other child stretches."""

    def narrow(self, nodes, mx):
        sec = nodes[2]
        sec['styles']['sz'] = ['px', 'auto']
        sec['rect'] = dict(sec['rect'], x=180, w=600)
        if mx:
            sec['styles']['mx'] = mx

    def test_a_centred_child_centres_its_column(self):
        spec, out = run_edited(lambda nodes: self.narrow(nodes, 'c'))
        self.assertEqual(out['node'](1)['counterAlign'], 'CENTER')

    def test_a_child_pushed_right_ends_its_column(self):
        spec, out = run_edited(lambda nodes: self.narrow(nodes, 'r'))
        self.assertEqual(out['node'](1)['counterAlign'], 'MAX')

    def test_without_auto_margins_the_column_stays_at_the_start(self):
        spec, out = run_edited(lambda nodes: self.narrow(nodes, None))
        self.assertEqual(out['node'](1)['counterAlign'], 'MIN')

    def test_a_fixed_child_without_them_keeps_the_column_at_the_start(self):
        def edit(nodes):
            self.narrow(nodes, 'c')
            nodes[6]['styles']['sz'] = ['px', 'auto']
            nodes[6]['rect'] = dict(nodes[6]['rect'], w=300)
        spec, out = run_edited(edit)
        self.assertEqual(out['node'](1)['counterAlign'], 'MIN')


class Componentize(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_spec()
        cls.runs = [run_stub(SPEC, '--componentize'),
                    run_stub(SPEC, '--componentize', '--chunk-bytes', '1500')]

    def test_chunk_bytes_must_be_positive(self):
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'figma_capture.py'), 'import', SPEC,
                            '--chunk-bytes', '0', '--dry-run', tempfile.gettempdir()],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 1)
        self.assertIn('--chunk-bytes must be a positive', r.stderr)

    def test_off_by_default(self):
        out = run_stub(SPEC)
        types = [n['type'] for n in out['all']]
        self.assertNotIn('COMPONENT', types)
        self.assertNotIn('INSTANCE', types)

    def test_components_and_instances(self):
        for out in self.runs:
            comps = [n for n in out['all'] if n['type'] == 'COMPONENT']
            self.assertEqual(sorted(c['name'] for c in comps), ['listitem', 'stat'])
            insts = [n for n in out['all'] if n['type'] == 'INSTANCE']
            self.assertEqual(sorted(i['main'] for i in insts), ['listitem'] * 3 + ['stat'] * 2)
            self.assertEqual(out['report']['warnings'], [])
            self.assertEqual(len(out['report']['components']), 2)

    def test_text_overrides_land_on_instances(self):
        lis = [n for n in self.spec['nodes'] if n['tag'] == 'li']
        for out in self.runs:
            for li in lis:
                title = self.spec['nodes'][li['i'] + 1]
                node = out['node'](title['i'])
                self.assertEqual(node['characters'], title['text'])
            comp = out['node'](lis[0]['i'])
            self.assertEqual(sorted(comp['props']), ['heading', 'p'])
            self.assertEqual(comp['children'][0]['name'], '[cap:%d] heading' % (lis[0]['i'] + 1))

    def test_instances_sit_in_their_slots(self):
        lis = [n for n in self.spec['nodes'] if n['tag'] == 'li']
        for out in self.runs:
            parent = out['node'](lis[0]['parent'])
            kids = [c['type'] for c in parent['children']]
            self.assertEqual(kids, ['COMPONENT', 'INSTANCE', 'INSTANCE', 'INSTANCE'])
            self.assertEqual(out['node'](lis[1]['i'])['sizing'], ['FILL', 'HUG'])

    def test_every_capture_id_resolves(self):
        for out in self.runs:
            self.assertEqual(len(out['ids']), len(self.spec['nodes']))

    def run_marked(self, edit):
        spec = load_spec()
        figma_capture.componentize(spec['nodes'])
        edit(spec['nodes'])
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as f:
            json.dump(spec, f)
        try:
            return spec, run_stub(f.name)
        finally:
            os.unlink(f.name)

    def test_members_of_a_missing_master_build_as_plain_frames(self):
        def drop_master(nodes):
            del next(n for n in nodes if n['tag'] == 'li')['rep']
        spec, out = self.run_marked(drop_master)
        lis = [n for n in spec['nodes'] if n['tag'] == 'li']
        self.assertEqual([out['node'](li['i'])['type'] for li in lis], ['FRAME'] * 4)
        self.assertEqual(out['node'](lis[1]['i'] + 1)['characters'], 'Beta')
        self.assertEqual(out['report']['warnings'], [])

    def test_text_without_a_property_is_overridden_directly(self):
        def drop_prop(nodes):
            del nodes[lis_of(nodes)[0]['i'] + 1]['rep']['prop']
        spec, out = self.run_marked(drop_prop)
        for li in lis_of(spec['nodes']):
            title = spec['nodes'][li['i'] + 1]
            self.assertEqual(out['node'](title['i'])['characters'], title['text'])
        self.assertEqual(out['report']['warnings'], [])

    def test_instances_hug_only_where_their_master_does(self):
        def pinned(ns):
            for li in lis_of(ns):
                for k in (1, 2, 3):
                    ns[li['i'] + k]['styles']['position'] = 'absolute'
        spec, out = run_edited(pinned, '--componentize')
        for li in lis_of(spec['nodes']):
            self.assertEqual(out['node'](li['i'])['sizing'], ['FILL', 'FIXED'])

    def test_mapped_category_root_stays_an_instance_of_that_component(self):
        spec, out = run_edited(lambda ns: None, '--componentize', '--stub-components', 'listitem')
        comps = [c['name'] for c in out['report']['components']]
        self.assertEqual(comps, ['stat'])
        lis = lis_of(spec['nodes'])
        self.assertEqual([out['node'](li['i']).get('main') for li in lis], ['listitem'] * 4)
        self.assertEqual(out['report']['warnings'], [])

    def test_mapped_category_inside_a_master_stays_a_nested_instance(self):
        def labels(ns):
            for li, word in zip(lis_of(ns), ['Open', 'Edit', 'View', 'Share']):
                ns[li['i'] + 3]['text'] = ns[li['i'] + 3]['axName'] = word
        for flags in [(), ('--chunk-bytes', '1500')]:
            spec, out = run_edited(labels, '--componentize', '--stub-components', 'button', *flags)
            for li in lis_of(spec['nodes']):
                button = out['node'](li['i'] + 3)
                self.assertEqual(button['type'], 'INSTANCE')
                self.assertEqual(button['main'], 'button')
                self.assertEqual(button['children'][0]['characters'], spec['nodes'][li['i'] + 3]['text'])
            self.assertEqual(out['report']['warnings'], [])

    def test_a_class_key_maps_the_elements_with_that_class(self):
        # The page's own components: cls is the element's class list as the walker records it.
        def classes(ns):
            for i in (3, 4, 5):
                ns[i]['cls'] = ['card', 'card--wide'] if i == 4 else ['card']
            ns[6]['cls'] = ['card']
        spec, out = run_edited(classes, '--stub-components', '.card,card')
        self.assertEqual([out['node'](i).get('main') for i in (3, 4, 5, 6)], ['.card'] * 4)
        self.assertEqual(out['node'](11).get('main'), 'card', 'an element without the class keeps its role category')
        self.assertEqual(out['report']['warnings'], [])

    def test_the_first_listed_class_key_wins(self):
        def classes(ns):
            ns[4]['cls'] = ['card', 'tile']
        spec, out = run_edited(classes, '--stub-components', '.tile,.card')
        self.assertEqual(out['node'](4).get('main'), '.tile')

    def test_unmatched_instance_layer_is_built_loose(self):
        def break_layer(nodes):
            li = [n for n in nodes if n['tag'] == 'li'][1]
            nodes[li['i'] + 1]['rep']['src'] = 0
        spec, out = self.run_marked(break_layer)
        li = [n for n in spec['nodes'] if n['tag'] == 'li'][1]
        node = out['node'](li['i'] + 1)
        self.assertEqual(node['characters'], 'Beta')
        self.assertIn(node['id'], [n['id'] for n in out['tree']])
        self.assertEqual(len(out['report']['warnings']), 1)


class ExistingScreenTest(unittest.TestCase):
    """A page already in the file is brought up to date in place, never imported again:
    import finds its screen by the stamp an import leaves on the root, or, for a screen
    made before stamps, by most of the capture's texts at the same width, and refuses
    with the cheapest path first. Live (2026-12-05) a brief said "replace the screens"
    and a worker re-captured whole pages that only needed copy edits."""

    def then(self, *js):
        """Import capture_spec.json into the stub, run js evals after it, return their results."""
        files = []
        try:
            for src in js:
                with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False) as f:
                    f.write(src)
                files.append(f.name)
            flags = [x for f in files for x in ('--then', f)]
            return run_stub(SPEC, *flags)
        finally:
            for f in files:
                os.unlink(f)

    def test_import_stamps_the_root_with_its_page_and_width(self):
        out = run_stub(SPEC)
        self.assertEqual(out['tree'][-1].get('capture'), {'url': 'file://tests/capture_fixture.html', 'width': 960})

    def test_a_stamped_screen_is_found_after_a_rename(self):
        rename = "(async () => { figma.currentPage.children[0].name = 'Escritorio / 02 Quadra'; return 1; })()"
        out = self.then(rename, figma_capture.existing_eval(load_spec()))
        found = out['then'][1]['found']
        self.assertEqual((found['name'], found['by']), ('Escritorio / 02 Quadra', 'stamp'))

    def test_an_unstamped_screen_is_found_by_its_texts_at_that_width(self):
        unstamp = "(async () => { const f = figma.currentPage.children[0]; f.setSharedPluginData('figma_cdp', 'capture', ''); f.name = 'Viejo'; return 1; })()"
        out = self.then(unstamp, figma_capture.existing_eval(load_spec()))
        found = out['then'][1]['found']
        self.assertEqual((found['name'], found['by']), ('Viejo', 'text'))
        self.assertGreaterEqual(found['share'], 0.6)

    def test_another_width_or_page_is_not_the_same_screen(self):
        spec = load_spec()
        spec['meta']['viewport']['w'] = 390
        spec['meta']['url'] = 'file://tests/other.html'
        self.assertIsNone(self.then(figma_capture.existing_eval(spec))['then'][0]['found'])

    def run_import(self, found, *extra):
        calls = []
        def fake(evals, file, timeout):
            calls.append([k for k, _ in evals])
            return [({'found': found}, None)] if calls[-1] == ['existing'] else [({'created': 1}, None)] * len(evals)
        a = figma_capture.main_parser().parse_args(['import', SPEC, '--file', 'KEY', *extra])
        real, figma_capture.run_perch = figma_capture.run_perch, fake
        try:
            try:
                figma_capture.import_spec(a)
                return calls, None
            except SystemExit as e:
                return calls, str(e.code)
        finally:
            figma_capture.run_perch = real

    def test_import_refuses_an_existing_screen_naming_the_cheapest_path_first(self):
        calls, err = self.run_import({'id': '12:34', 'name': 'Escritorio / 02 Quadra', 'by': 'stamp'})
        self.assertEqual(calls, [['existing']], 'nothing is imported')
        self.assertTrue(err.startswith('screen_exists: "Escritorio / 02 Quadra" (12:34) already shows file://tests/capture_fixture.html at 960'), err)
        cheap, mid, dear = (err.index('figma_fidelity.py /tmp/figma_source_'), err.index('figma_fidelity.py --elements'), err.index('--new'))
        self.assertLess(cheap, mid)
        self.assertLess(mid, dear)
        self.assertIn(SPEC + ' 12:34 --file KEY', err)

    def test_import_goes_on_when_no_screen_shows_the_page_and_new_skips_the_check(self):
        calls, err = self.run_import(None)
        self.assertIsNone(err)
        self.assertEqual(calls[0], ['existing'])
        self.assertEqual(calls[1][0], 'reset')
        calls, err = self.run_import({'id': '1:2', 'name': 'x', 'by': 'stamp'}, '--new')
        self.assertIsNone(err)
        self.assertEqual(calls[0][0], 'reset', '--new runs no check')


if __name__ == '__main__':
    unittest.main()
