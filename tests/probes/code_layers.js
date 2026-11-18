// What the Plugin API does with code layers (type CODE_INSTANCE, which the typings don't list).
// A probe can't make one: only the Code tool can (figma_code.js create), so this checks what holds
// on any file. findAllWithCriteria validates types against its own list, which has SPEC_BLOCK
// but not CODE_INSTANCE, so figma_lib.js finds code layers with findAll.
//
//   python3 tests/probes/figma_probe.py --file <scratch-url> code_layers
try {
  pg.findAllWithCriteria({ types: ['CODE_INSTANCE'] });
  limit('PageNode.findAllWithCriteria(CODE_INSTANCE)', 'works');
} catch (e) {
  limit('PageNode.findAllWithCriteria(CODE_INSTANCE)', /Invalid option/.test(String(e)) ? 'refused' : 'throws', e);
}
try {
  pg.findAllWithCriteria({ types: ['SPEC_BLOCK'] });
  limit('PageNode.findAllWithCriteria(SPEC_BLOCK)', 'works');
} catch (e) { limit('PageNode.findAllWithCriteria(SPEC_BLOCK)', 'throws', e); }
check('findAll sees no code layer on a fresh page', 0, pg.findAll(function (n) { return n.type === 'CODE_INSTANCE'; }).length);
