import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

test('xinluo client wires locale, sidebar tab, dock button and panel', async () => {
  let loaded;
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { loaded = definition; },
    },
  };
  await import(`${pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')).href}?test=${Date.now()}`);
  assert.equal(loaded.id, 'dsh-xinluo');

  const ReactStub = {
    createElement() { return null; },
    useEffect() {},
    useMemo() {},
    useState() {},
  };
  const client = loaded.factory(name => {
    if (name === 'react') return ReactStub;
    throw new Error(`unexpected require: ${name}`);
  });
  assert.deepEqual(client.inject, ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'actionCards']);

  const effects = [];
  const slots = [];
  let locales;
  let tab;
  let opened;
  let cardBody;
  const ctx = {
    effect(fn) { effects.push(fn()); },
    locale: {
      register(namespace, dictionaries) { locales = { namespace, dictionaries }; return () => {}; },
      bind() { return key => key; },
    },
    sidebarRightTabs: { register(def) { tab = def; return () => {}; } },
    slots: {
      inject(name, callback) { callback(); },
      register(options, component) { slots.push({ options, component }); return () => {}; },
    },
    sidebarRight: { openTabIn(sessionId, kind) { opened = { sessionId, kind }; } },
    actionCards: { register(descriptor) { cardBody = descriptor; return () => {}; } },
    uiWorkspace: { startSession() {} },
  };

  client.apply(ctx);
  assert.equal(locales.namespace, 'xinluo');
  assert.ok(locales.dictionaries.zh.title);
  for (const lang of ['zh', 'en']) {
    assert.equal(JSON.stringify(locales.dictionaries[lang]).includes('切磋'), false,
      `${lang} UI must not show the retired term 切磋`);
  }
  assert.equal(tab.id, 'dsh-xinluo');
  assert.equal(tab.kind, 'xinluo');
  assert.equal(tab.guide[0].id, 'xinluo');
  assert.deepEqual(slots.map(slot => slot.options.name), [
    'sidebar.right.pane.tab',
    'conversation.input.dock',
    'plugins.row.config',
  ]);
  const dock = slots.find(slot => slot.options.name === 'conversation.input.dock');
  dock.options.inject('session-1').open();
  assert.deepEqual(opened, { sessionId: 'session-1', kind: 'xinluo' });
  const configSlot = slots.find(slot => slot.options.name === 'plugins.row.config');
  assert.equal(configSlot.options.key, 'dsh-xinluo#xinluo');
  assert.equal(cardBody.action, 'xinluo-decision');
  assert.equal(cardBody.locale, 'xinluo');
  assert.equal(typeof cardBody.Body, 'function');
  assert.equal(effects.every(value => typeof value === 'function' || value === undefined), true);
});

test('xinluo graph derives toggleable collision / object / taste / source edges', async () => {
  let loaded;
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { loaded = definition; },
    },
  };
  await import(`${pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')).href}?edges=${Date.now()}`);
  const client = loaded.factory(name => {
    if (name === 'react') return { createElement() { return null; } };
    throw new Error(`unexpected require: ${name}`);
  });
  const {
    deriveEdges, countEdgeTypes, defaultEdgeTypes, edgeReasonText,
    normalizeRenderTheme, nodeStyleForTheme, collisionsForRecord, recurrenceCount, recurrenceHits, projectView,
    parseXinluoCardDetails, renderThemeOptions, normalizeMemoryStrictness, memoryStrictnessOptions,
    plumSlots, plumLightingOrder, plumPaintingImage,
  } = client.__test;
  const records = [
    { id: 'a', taste: ['留白'], domain: '站', objects: ['首页', '抽屉'] },
    { id: 'b', taste: ['克制'], domain: '站', objects: ['首页'] },
    { id: 'c', taste: ['留白'], domain: '写', objects: ['按钮'] },
    { id: 'd', taste: ['另一种'], domain: '写', objects: ['按钮'], source: { sessionId: 's1', turn: 2 } },
    { id: 'e', taste: ['另一种'], domain: '写', objects: ['别处'], source: { sessionId: 's1', turn: 2 } },
  ];
  const collisions = [{ title: '首页的取舍', recordIds: ['a', 'b'] }];
  const all = deriveEdges(records, collisions, defaultEdgeTypes());
  assert.equal(all.length, 4);
  const byPair = new Map(all.map(edge => [`${edge.from}-${edge.to}`, edge]));
  assert.deepEqual(byPair.get('a-b').types, ['collision', 'object']);
  assert.deepEqual(byPair.get('a-b').sharedObjects, ['首页']);
  assert.deepEqual(byPair.get('a-b').collisionTitles, ['首页的取舍']);
  assert.deepEqual(byPair.get('a-c').types, ['taste']);
  assert.deepEqual(byPair.get('a-c').sharedTastes, ['留白']);
  assert.deepEqual(byPair.get('c-d').types, ['object']);
  assert.deepEqual(byPair.get('d-e').types, ['taste', 'source']);
  assert.deepEqual(countEdgeTypes(all), { collision: 1, object: 2, taste: 2, source: 1 });
  assert.deepEqual(deriveEdges(records, collisions, {
    collision: true, object: false, taste: false, source: false,
  }).map(edge => `${edge.from}-${edge.to}`), ['a-b']);
  assert.deepEqual(deriveEdges(records, collisions, {
    collision: false, object: false, taste: true, source: false,
  }).map(edge => `${edge.from}-${edge.to}`), ['a-c', 'd-e']);
  assert.deepEqual(deriveEdges(records, collisions, {
    collision: false, object: false, taste: false, source: false,
  }), []);
  const withMissing = deriveEdges(records, [{ title: 'x', recordIds: ['a', 'missing'] }], defaultEdgeTypes());
  assert.equal(withMissing.some(edge => edge.types.includes('collision')), false);
  assert.match(edgeReasonText(byPair.get('a-b'), key => key === 'edgeCollision' ? '年轮' : key === 'edgeObject' ? '共物' : key), /年轮：首页的取舍 · 共物：首页/);
  assert.equal(normalizeRenderTheme('plum'), 'plum');
  for (const disabledTheme of ['vivid', 'ink', 'ripple', 'board', 'stars', 'taiji', 'plain', 'willow', 'lotus', 'maple', 'neon']) {
    assert.equal(normalizeRenderTheme(disabledTheme), 'plum', `${disabledTheme} should fall back to plum`);
  }
  const themeOptions = renderThemeOptions();
  assert.deepEqual(themeOptions.map(option => option.id), ['plum', 'willow', 'lotus', 'maple', 'ink', 'ripple', 'board', 'stars', 'taiji']);
  assert.deepEqual(themeOptions.filter(option => option.enabled).map(option => option.id), ['plum']);
  assert.deepEqual(memoryStrictnessOptions(), ['wide', 'standard', 'strict']);
  assert.equal(normalizeMemoryStrictness('strict'), 'strict');
  assert.equal(normalizeMemoryStrictness('wide'), 'wide');
  assert.equal(normalizeMemoryStrictness('standard'), 'standard');
  assert.equal(normalizeMemoryStrictness('bogus'), 'standard', 'unknown seal strictness falls back to 记取');
  assert.equal(nodeStyleForTheme('plum'), 'plum');
  assert.equal(nodeStyleForTheme('ink'), 'plum');
  assert.equal(nodeStyleForTheme('ripple'), 'plum');
  assert.equal(plumSlots.length, 70);
  assert.equal(plumLightingOrder.length, 70);
  assert.deepEqual([...plumLightingOrder].sort((a, b) => a - b), Array.from({ length: 70 }, (_, index) => index));
  assert.equal(new Set(plumLightingOrder).size, 70);
  assert.equal(plumSlots.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1), true);
  assert.match(plumPaintingImage, /^data:image\/webp;base64,/);
  assert.ok(plumPaintingImage.length > 50000, 'the cleaned painting is embedded as a real image');
  assert.equal(collisionsForRecord(collisions, 'a').length, 1);
  assert.equal(collisionsForRecord(collisions, 'c').length, 0);
  assert.equal(recurrenceCount({}), 1);
  assert.equal(recurrenceCount({ recurrences: [] }), 1);
  assert.equal(recurrenceCount({ recurrences: [{ turn: 1 }, { turn: 2 }] }), 3);
  assert.equal(recurrenceHits({ recurrences: [] }), 0);
  assert.equal(recurrenceHits({ recurrences: [{ turn: 1 }, { turn: 2 }] }), 2);

  const tasteView = projectView(records, collisions, defaultEdgeTypes(), 'taste');
  assert.equal(tasteView.nodes.length, records.length);
  assert.equal(tasteView.edges.length, 4);
  const domainView = projectView(records, collisions, defaultEdgeTypes(), 'domain');
  assert.deepEqual(domainView.nodes.map(node => node.label).sort(), ['写', '站'].sort());
  assert.deepEqual(domainView.nodes.map(node => node.count).sort(), [2, 3]);
  assert.equal(domainView.edges.length, 1);
  assert.deepEqual([domainView.edges[0].types, domainView.edges[0].recordIds.sort()], [['taste'], ['a', 'c']]);
  const objectView = projectView(records, collisions, defaultEdgeTypes(), 'object');
  assert.deepEqual(objectView.nodes.map(node => node.label).sort(), ['别处', '抽屉', '按钮', '首页'].sort());
  assert.equal(objectView.nodes.find(node => node.label === '首页').count, 2);
  assert.equal(objectView.edges.length, 1);
  assert.deepEqual(objectView.edges[0].recordIds, ['a']);
  assert.deepEqual(objectView.edges[0].kind, 'co-record');
  assert.deepEqual(
    [objectView.edges[0].from.replace(/^object:/, ''), objectView.edges[0].to.replace(/^object:/, '')].sort(),
    ['抽屉', '首页'].sort(),
  );

});

test('xinluo card details parse both draft and shine decision cards; 悬照 candidates fold after active ones', () => {
  let loaded;
  globalThis.window = {
    __ModuleLoader__: { load(definition) { loaded = definition; } },
  };
  return import(`${pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')).href}?prompt=${Date.now()}`).then(() => {
    const client = loaded.factory(name => {
      if (name === 'react') return { createElement() { return null; } };
      throw new Error(`unexpected require: ${name}`);
    });
    const { parseXinluoCardDetails: parse, splitShineCandidates: split, conclusionNewRecordLines } = client.__test;
    assert.deepEqual(parse({ type: 'shine', id: 's-1' }), { type: 'shine', id: 's-1' });
    assert.deepEqual(parse({ type: 'draft', id: 'r-1' }), { type: 'draft', id: 'r-1' });
    assert.equal(parse({ type: 'shine' }), null);
    assert.equal(parse({ type: 'draft' }), null);
    assert.equal(parse(null), null);
    const { active, deferred } = split([
      { id: 'a' },
      { id: 'b', deferredAt: '2026-12-27T12:00:00.000Z' },
      { id: 'c', deferredAt: '2026-12-27T12:01:00.000Z' },
      { id: 'd', deferredAt: null },
    ]);
    assert.deepEqual(active.map(item => item.id), ['a', 'd']);
    assert.deepEqual(deferred.map(item => item.id), ['b', 'c']);
    assert.deepEqual(split(null), { active: [], deferred: [] });
    const lines = conclusionNewRecordLines({
      kind: 'new',
      newRecord: {
        taste: '先留白', domain: '首页', objects: ['首页', '卷帘'],
        decision: '首页只留一枚安静的灯。', alternatives: ['塞满状态卡'],
      },
    });
    assert.deepEqual(lines, [
      { key: 'conclusionNewTaste', value: '先留白' },
      { key: 'conclusionNewDomain', value: '首页' },
      { key: 'conclusionNewObjects', value: '首页、卷帘' },
      { key: 'conclusionNewDecision', value: '首页只留一枚安静的灯。' },
      { key: 'conclusionNewAlternatives', value: '塞满状态卡' },
    ]);
    assert.deepEqual(conclusionNewRecordLines({ kind: 'pick-a', newRecord: { taste: '不该显示' } }), []);
  });
});
