import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { addCandidates, addRecord, decideRecord, updateSettings } from '../lib/store.js';
import {
  TASTE_MEMORY_ORDER, TASTE_MEMORY_SECTION, buildTasteMemoryDigest,
  installTasteMemorySection, readTasteMemoryDigest,
} from '../lib/memory.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

test('taste memory digest: sealed heart-print titles and 未取 only, with precedence and 照面 rules', () => {
  const state = {
    records: [
      {
        id: 'a', status: '用户拍板', taste: ['先看过程'], title: '先看过程',
        decision: '这是一段不该进入常驻摘要的很长定见。', recurrences: [{}, {}],
        createdAt: '2026-12-27T00:00:00.000Z',
      },
      {
        id: 'b', status: '用户确认', taste: ['先给答案'],
        decision: '另一段不该进入常驻摘要的定见。', createdAt: '2026-12-28T00:00:00.000Z',
      },
      { id: 'draft', status: '初拟', taste: ['未落印的候选'], decision: 'x' },
      { id: 'rejected', status: '用户否决', taste: ['过眼的否决'], createdAt: '2026-12-28T00:00:00.000Z' },
      { id: 'neutral', status: '持中', taste: ['持中的意见'], decision: 'x' },
    ],
  };
  const digest = buildTasteMemoryDigest(state);
  assert.match(digest, /^<心络 · 品味记忆>/);
  assert.match(digest, /用户此刻的话 > 新落印 > 旧心印 > 模型通则/);
  assert.match(digest, /相左/);
  assert.match(digest, /是对你判断与行动的约束，不是可选资料或背景知识/);
  assert.match(digest, /点明依据的是哪一枚心印或未取/);
  assert.match(digest, /无理由不得偏离/);
  assert.match(digest, /未取是用户明确否决/);
  assert.match(digest, /不要由你主动推荐或重提同类取舍/);
  assert.match(digest, /若用户自己重新提起/);
  assert.match(digest, /以用户此刻的话为准/);
  assert.match(digest, /一次事由只查一次，不泛览/);
  assert.match(digest, /xinluo_recall/);
  assert.match(digest, /已落印心印（共 2 枚）/);
  assert.match(digest, /^- 先看过程$/m);
  assert.match(digest, /^- 先给答案$/m);
  assert.match(digest, /未取（明确否决，共 1 条）/);
  assert.match(digest, /^- 过眼的否决$/m);
  assert.equal(digest.includes('未落印的候选'), false);
  assert.equal(digest.includes('持中的意见'), false);
  assert.equal(digest.includes('很长定见'), false, 'decisions stay in the ledger, not the always-on digest');
  assert.ok(digest.indexOf('先给答案') < digest.indexOf('先看过程'), 'display newest sealed first');
  assert.equal(buildTasteMemoryDigest({ records: [] }), '');
  assert.equal(buildTasteMemoryDigest({}), '');
});

test('taste memory digest truncates by budget and says how many entries were left for recall', () => {
  const records = Array.from({ length: 20 }, (_, index) => ({
    id: `r-${index}`, status: '用户拍板',
    taste: [`第${String(index).padStart(2, '0')}枚很长的取舍标题用来占满常驻预算`],
    createdAt: `2026-12-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    recurrences: index < 2 ? [{}, {}] : [],
  }));
  const digest = buildTasteMemoryDigest({ records }, { sealedBudget: 120, rejectedBudget: 0 });
  assert.match(digest, /共 20 枚；常驻仅列 \d+ 枚，另 \d+ 枚需按事召回/);
  assert.match(digest, /没列出的不等于没有/);
  const included = (digest.match(/^- /gm) || []).length;
  assert.ok(included > 0 && included < 20, 'budget must include some but not all lines');
  assert.ok(digest.length < 1400, 'a bounded digest stays small');
  const defaultDigest = buildTasteMemoryDigest({ records });
  assert.equal((defaultDigest.match(/^- /gm) || []).length, 12, 'the always-on layer keeps at most 12 seal titles');
  assert.ok(defaultDigest.indexOf('第00') >= 0 && defaultDigest.indexOf('第01') >= 0, 'more-repeated hearts survive the 12-title cap');
  const longTitle = '一'.repeat(80);
  const clipped = buildTasteMemoryDigest({ records: [{ id: 'x', status: '用户拍板', taste: [longTitle] }] });
  assert.match(clipped, /- 一+…/);
  assert.equal(clipped.includes(longTitle), false, 'a single pathological title is clipped');
});

test('readTasteMemoryDigest refreshes when the store changes (sealed + 未取 + retired)', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-memory-read-test-');
  process.env.DSH_HOME = home;
  try {
    assert.equal(readTasteMemoryDigest(home), '', 'empty store has no digest');
    const a = (await addRecord({
      taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [],
    }, home)).record;
    let digest = readTasteMemoryDigest(home);
    assert.match(digest, /先看过程/);
    assert.equal(digest.includes('先摆事实'), false);

    const added = await addCandidates([{
      input: { taste: '不要先给答案', domain: '验收', objects: ['首页'], decision: '先给答案会被否。' },
      source: { sessionId: 's', turn: 1 },
    }], home);
    const draft = added.state.records.find(record => record.status === '初拟');
    assert.equal(readTasteMemoryDigest(home).includes('不要先给答案'), false, '初拟 never enters memory');
    await decideRecord(draft.id, 'reject', home);
    digest = readTasteMemoryDigest(home);
    assert.match(digest, /未取（明确否决，共 1 条）/);
    assert.match(digest, /不要先给答案/);
    assert.ok(digest.indexOf(a.id) === -1, 'ids are not needed in the tiny digest');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('installTasteMemorySection registers the dynamic section and follows store changes', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-memory-section-test-');
  process.env.DSH_HOME = home;
  try {
    await addRecord({ taste: '心印先落，判断后到', domain: '验收', objects: ['心络'], decision: '落印才算。', alternatives: [] }, home);
    let captured = null;
    let disposed = false;
    const systemPrompt = {
      section(definition) {
        captured = definition;
        return () => { disposed = true; };
      },
    };
    const ctx = { get(name) { return name === 'systemPrompt' ? systemPrompt : undefined; } };
    const dispose = installTasteMemorySection(ctx, { home });
    assert.ok(captured);
    assert.equal(captured.name, TASTE_MEMORY_SECTION);
    assert.equal(captured.order, TASTE_MEMORY_ORDER);
    assert.equal(captured.interpolate, false);
    assert.match(captured.text(), /心印先落，判断后到/);
    assert.equal(typeof captured.retirement, 'string');
    await addRecord({ taste: '新落印压过旧心印', domain: '验收', objects: ['心络'], decision: '新的先算。', alternatives: [] }, home);
    assert.match(captured.text(), /新落印压过旧心印/, 'next assembly sees the new seal without a restart');
    dispose();
    assert.equal(disposed, true);

    const missing = installTasteMemorySection({ get() { return undefined; } });
    assert.equal(typeof missing, 'function');
    assert.equal(typeof missing(), 'undefined');

    let brokenCalls = 0;
    const throwing = installTasteMemorySection({ get(name) { return name === 'systemPrompt' ? { section() { throw new Error('boom'); } } : undefined; } });
    assert.equal(typeof throwing, 'function');
    brokenCalls += 1;
    assert.equal(brokenCalls, 1, 'a broken prompt service must not break plugin activation');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('memory strictness 领印: 且听 / 记取 / 莫违 change the usage clause; settings changes refresh the digest', async () => {
  const state = {
    records: [{
      id: 'a', status: '用户拍板', taste: ['先看过程'], decision: '先摆事实。',
      createdAt: '2026-12-27T00:00:00.000Z',
    }],
  };
  const standard = buildTasteMemoryDigest(state);
  assert.match(standard, /用法（记取 · 中）/);
  assert.match(standard, /无理由不得偏离/);
  const wide = buildTasteMemoryDigest(state, { strictness: 'wide' });
  assert.match(wide, /用法（且听 · 宽）/);
  assert.match(wide, /说明理由/);
  assert.match(wide, /但必须在答复里说明理由、点明与哪一枚心印或未取相左/);
  assert.match(wide, /不得默默偏离/);
  assert.equal(wide.includes('无理由不得偏离'), false);
  const strict = buildTasteMemoryDigest(state, { strictness: 'strict' });
  assert.match(strict, /用法（莫违 · 严）/);
  assert.match(strict, /即使你认为有理由/);
  assert.match(strict, /等用户此刻明确同意后再偏离/);
  assert.match(buildTasteMemoryDigest(state, { strictness: 'nonsense' }), /用法（记取 · 中）/, 'unknown values fall back to standard');

  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-memory-strictness-test-');
  process.env.DSH_HOME = home;
  try {
    await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [] }, home);
    await updateSettings({ memoryStrictness: 'strict' }, home);
    assert.match(readTasteMemoryDigest(home), /用法（莫违 · 严）/);
    await updateSettings({ memoryStrictness: 'wide' }, home);
    assert.match(readTasteMemoryDigest(home), /用法（且听 · 宽）/);
    await assert.rejects(() => updateSettings({ memoryStrictness: 'nope' }, home), /memoryStrictness/);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
