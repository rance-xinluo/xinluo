import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  addCollision, addRecord, addShineCandidate, decideConclusionCandidate, decideShineCandidate,
  proposeConclusion, proposeNewShine, readSettings, readStore, updateSettings, writeStore,
} from '../lib/store.js';
import {
  SHINE_PURPOSE, buildShineScanPrompt, installShineScanner, parseShineScan,
  requestShineScan, runShineScan, shineSignature,
} from '../lib/shine.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  const home = await fs.mkdtemp(path.join(scratch, prefix));
  // The scan follows the auto-draft master switch; these tests exercise scanning, so turn it on explicitly.
  await updateSettings({ autoCandidates: true }, home);
  return home;
}

async function waitFor(predicate, message, attempts = 150) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

test('shine prompt and parser: only sealed hearts, 0-2 strict proposals, no invented ids', () => {
  const records = [
    { id: 'a', status: '用户拍板', taste: ['先看过程'], domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: ['先下结论'] },
    { id: 'b', status: '用户确认', taste: ['先给答案'], domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [] },
    { id: 'draft', status: '初拟', taste: ['未落印'], domain: '验收', objects: [], decision: '不该出现。' },
    { id: 'rejected', status: '用户否决', taste: ['未取'], domain: '验收', objects: [], decision: '不该出现。' },
  ];
  const prompt = buildShineScanPrompt(records, [{ title: '已有照见', recordIds: ['a', 'b'] }]);
  assert.match(prompt, /先看过程/);
  assert.match(prompt, /先给答案/);
  assert.equal(prompt.includes('未落印'), false);
  assert.equal(prompt.includes('不该出现'), false);
  assert.match(prompt, /不能同真/);
  assert.match(prompt, /宁缺毋滥/);
  assert.match(prompt, /已有照见/);

  const parsed = parseShineScan('```json\n{"items":['
    + '{"title":"题一","recordIds":["a","b"],"note":"判词一"},'
    + '{"title":"重复 id","recordIds":["a","a"]},'
    + '{"title":"题二","recordIds":["a","b"],"note":"判词二"},'
    + '{"title":"题三","recordIds":["a","b"],"note":"判词三"}]}\n```');
  assert.equal(parsed.items.length, 3, 'parser keeps every structurally valid proposal before id validation');
  assert.equal(parsed.items[0].title, '题一');
  assert.equal(parsed.items[1].title, '题二');
  assert.equal(parsed.invalid, 1);
  assert.equal(parseShineScan('不是 JSON').items.length, 0);
});

test('shine scan creates candidates from sealed hearts only, never a collision, and skips unchanged archives', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-scan-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: ['先下结论'] }, home)).record;
    const b = (await addRecord({ taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [] }, home)).record;
    let payload = JSON.stringify({
      items: [
        { title: '先看过程还是先给答案', recordIds: [a.id, b.id], note: 'AI 判词：两种做法不能同真。' },
        { title: '不存在的组合', recordIds: [a.id, 'r-missing'], note: '应被丢弃。' },
      ],
    });
    const calls = [];
    const fakeLlm = {
      async *stream(request) {
        calls.push(request);
        yield { type: 'text-delta', index: 0, text: payload };
        yield { type: 'finish', reason: { kind: 'completed' } };
      },
    };
    const ctx = {
      get(name) {
        if (name === 'llm') return fakeLlm;
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'demo-provider', model: 'demo-model' }) };
        }
        return undefined;
      },
    };

    const first = await runShineScan(ctx);
    assert.equal(first.scanned, true);
    assert.equal(first.created, 1);
    assert.equal(first.skipped, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].purpose, SHINE_PURPOSE);
    assert.equal(calls[0].provider, 'demo-provider');
    assert.equal(calls[0].model, 'demo-model');
    assert.equal(calls[0].maxTokens, 1200);
    assert.equal(calls[0].sessionId, undefined, 'a scan is not tied to a conversation turn');
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.deepEqual(state.shineCandidates[0].recordIds, [a.id, b.id]);
    assert.equal(state.shineCandidates[0].note, 'AI 判词：两种做法不能同真。');
    assert.equal(state.shineCandidates[0].source, 'ai');
    assert.equal(state.collisions.length, 0, 'a scan only proposes; it never grows a yearring');
    const settings = await readSettings(home);
    assert.equal(settings.shineScanSignature, shineSignature(state.records));

    const second = await runShineScan(ctx);
    assert.equal(second.scanned, false);
    assert.equal(second.skipped, 'unchanged');
    assert.equal(calls.length, 1, 'unchanged archive must not trigger another model call');
    assert.equal((await readStore(home)).shineCandidates.length, 1);

    await addRecord({ taste: '先问语境', domain: '验收', objects: ['首页'], decision: '先分清语境。', alternatives: [] }, home);
    payload = JSON.stringify({ items: [] });
    const third = await runShineScan(ctx);
    assert.equal(third.scanned, true);
    assert.equal(third.created, 0);
    assert.equal(calls.length, 2);
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1, 'a valid empty result proposes nothing');
    assert.equal((await readSettings(home)).shineScanSignature, shineSignature(state.records));

    await updateSettings({ autoCandidates: false }, home);
    await addRecord({ taste: '关掉之后不该再扫', domain: '验收', objects: ['首页'], decision: '不调用模型。', alternatives: [] }, home);
    const off = await runShineScan(ctx);
    assert.equal(off.scanned, false);
    assert.equal(off.skipped, 'auto-off');
    assert.equal(calls.length, 2, 'the master switch also stops automatic shine scans');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a pair settled through qualify or new is not proposed again by a later shine scan', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-concluded-dedupe-test-');
  process.env.DSH_HOME = home;
  try {
    let payload = JSON.stringify({ items: [] });
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'demo-provider', model: 'demo-model' }) };
        }
        return undefined;
      },
    };
    for (const kind of ['qualify', 'new']) {
      const a = (await addRecord({
        taste: `先看过程-${kind}`, domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: ['先下结论'],
      }, home)).record;
      const b = (await addRecord({
        taste: `先给答案-${kind}`, domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [],
      }, home)).record;
      const shine = await addShineCandidate({ title: `相左-${kind}`, recordIds: [a.id, b.id] }, home);
      const proposed = await proposeConclusion({
        shineId: shine.candidate.id,
        kind,
        summary: '已落定。',
        ...(kind === 'new' ? {
          newRecord: {
            taste: '先分清场景', domain: '验收', objects: ['首页'],
            decision: '验收先给答案，探索先看过程。', alternatives: [],
          },
        } : {}),
      }, home);
      await decideConclusionCandidate(proposed.conclusion.id, 'confirm', home);
      payload = JSON.stringify({
        items: [{ title: `重提-${kind}`, recordIds: [a.id, b.id], note: '不应重提。' }],
      });
      const scan = await runShineScan(ctx, { force: true });
      assert.equal(scan.created, 0, `${kind} settled pair must not come back as a new shine`);
      const state = await readStore(home);
      assert.equal(state.shineCandidates.some(candidate =>
        candidate.recordIds.includes(a.id) && candidate.recordIds.includes(b.id)), false);
    }
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('an unconfirmed conclusion candidate also keeps its pair out of a later shine scan', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-pending-conclusion-dedupe-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({
      taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: ['先下结论'],
    }, home)).record;
    const b = (await addRecord({
      taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [],
    }, home)).record;
    const shine = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.id, b.id] }, home);
    const proposed = await proposeConclusion({
      shineId: shine.candidate.id,
      kind: 'qualify',
      summary: '合论待落定。',
    }, home);
    assert.equal(proposed.conclusion.status, '待落定');
    const payload = JSON.stringify({
      items: [{ title: '待落定期间重提', recordIds: [a.id, b.id], note: '不应重提。' }],
    });
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'demo-provider', model: 'demo-model' }) };
        }
        return undefined;
      },
    };
    const scan = await runShineScan(ctx, { force: true });
    assert.equal(scan.created, 0, 'a pending conclusion candidate must block the same pair');
    const state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 1);
    assert.equal(state.shineCandidates.length, 0);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('pending and settled conclusion pairs cannot re-enter through addShineCandidate or proposeNewShine', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-conclusion-bypass-test-');
  process.env.DSH_HOME = home;
  try {
    const mk = async taste => (await addRecord({
      taste, domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [],
    }, home)).record;
    const a = await mk('甲'); const b = await mk('乙'); const c = await mk('丙'); const d = await mk('丁');
    const shine = await addShineCandidate({ title: '甲乙相左', recordIds: [a.id, b.id] }, home);
    const parent = await addShineCandidate({ title: '丙丁相左', recordIds: [c.id, d.id] }, home);
    const proposed = await proposeConclusion({
      shineId: shine.candidate.id, kind: 'qualify', summary: '待落定。',
    }, home);
    for (const stage of ['pending', 'settled']) {
      if (stage === 'settled') await decideConclusionCandidate(proposed.conclusion.id, 'confirm', home);
      const added = await addShineCandidate({ title: '重提', recordIds: [a.id, b.id] }, home);
      assert.equal(added.created, false, `${stage}: addShineCandidate must reject the pair`);
      assert.equal(added.skipped, 'existing-conclusion');
      const replacement = await proposeNewShine({
        parentId: parent.candidate.id, title: '重提新照见', recordIds: [a.id, b.id],
      }, home);
      assert.equal(replacement.created, false, `${stage}: proposeNewShine must reject the pair`);
      assert.equal(replacement.skipped, 'existing-conclusion');
    }
    const state = await readStore(home);
    assert.equal(state.shineCandidates.some(item => item.id === parent.candidate.id), true,
      'a blocked replacement must not close the active parent');
    assert.equal(state.shineCandidates.some(item =>
      item.recordIds.includes(a.id) && item.recordIds.includes(b.id)), false);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a dissolved conclusion cools off through dismissedShines and can return after 30 days', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-dissolve-cooldown-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({
      taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [],
    }, home)).record;
    const b = (await addRecord({
      taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [],
    }, home)).record;
    const shine = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.id, b.id] }, home);
    const proposed = await proposeConclusion({
      shineId: shine.candidate.id, kind: 'dissolve', summary: '两者并不互斥。',
    }, home);
    await decideConclusionCandidate(proposed.conclusion.id, 'confirm', home);
    let state = await readStore(home);
    assert.ok(state.dismissedShines.length >= 1);
    state.dismissedShines = state.dismissedShines.map(item => ({
      ...item, dismissedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(),
    }));
    await writeStore(state, home);
    const payload = JSON.stringify({
      items: [{ title: '冷却后再提', recordIds: [a.id, b.id], note: '冷却已过。' }],
    });
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'demo-provider', model: 'demo-model' }) };
        }
        return undefined;
      },
    };
    const scan = await runShineScan(ctx, { force: true });
    assert.equal(scan.created, 1, 'dissolve must follow the 30-day cooldown rather than block forever');
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.equal(state.shineCandidates[0].title, '冷却后再提');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('shine scanner debounces requests and runs after a heart is sealed', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-trigger-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [] }, home)).record;
    const b = (await addRecord({ taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [] }, home)).record;
    let calls = 0;
    const payload = JSON.stringify({ items: [{ title: '先看过程还是先给答案', recordIds: [a.id, b.id], note: '同题互斥。' }] });
    const ctx = {
      get(name) {
        if (name === 'auxiliaryModel') return undefined;
        if (name === 'llm') {
          return {
            async *stream() {
              calls += 1;
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
        return undefined;
      },
    };
    const dispose = installShineScanner(ctx, { home, debounceMs: 10, startupDelayMs: 100000 });
    assert.equal(requestShineScan(ctx, 5), true);
    await waitFor(async () => (await readStore(home)).shineCandidates.length === 1, 'scheduled scan should add a candidate');
    assert.equal(calls, 1);
    // A duplicate request for the same archive is debounced and then finds the signature unchanged.
    requestShineScan(ctx, 5);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(calls, 1);
    dispose();
    assert.equal(requestShineScan(ctx, 0), false, 'disposed scanner should be detached');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('shine candidates from a scan still wait for the human to pick a side', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-human-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [] }, home)).record;
    const b = (await addRecord({ taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [] }, home)).record;
    const created = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.id, b.id], note: '判词' }, home);
    assert.equal(created.created, true);
    assert.equal((await readStore(home)).collisions.length, 0);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('照见取边 / 散双撤：败方或两边移入退场记录，保留旧说与原因，取边写结论进年轮', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-pick-test-');
  process.env.DSH_HOME = home;
  try {
    const add = async taste => (await addRecord({
      taste, domain: '验收', objects: ['首页'], decision: `${taste}的定见。`, alternatives: ['旧法'],
    }, home)).record;

    const a = await add('甲说');
    const b = await add('乙说');
    const first = await addShineCandidate({ title: '甲说还是乙说', recordIds: [a.id, b.id], note: '甲与乙相左。' }, home);
    const pickedA = await decideShineCandidate(first.candidate.id, 'pick-a', home);
    assert.equal(pickedA.decision, 'pick-a');
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0);
    assert.equal(state.collisions.length, 1);
    assert.equal(state.conclusions.length, 1);
    assert.equal(state.conclusions[0].kind, 'pick-a');
    assert.equal(state.conclusions[0].winnerId, a.id);
    assert.equal(state.conclusions[0].loserId, b.id);
    assert.equal(state.conclusions[0].decidedBy, 'user');
    assert.deepEqual(state.conclusions[0].recordIds, [a.id, b.id]);
    assert.equal(state.collisions[0].conclusionId, state.conclusions[0].id);
    assert.equal(state.collisions[0].winnerId, a.id);
    assert.equal(state.collisions[0].loserId, b.id);
    const winnerA = state.records.find(record => record.id === a.id);
    assert.ok(winnerA, '取正论：正论留下');
    assert.equal(winnerA.status, '用户拍板');
    assert.ok(winnerA.collisionIds.includes(state.collisions[0].id));
    assert.ok(winnerA.conclusionIds.includes(state.conclusions[0].id));
    assert.equal(state.records.some(record => record.id === b.id), false, '取正论：反论离开现行心络');
    const retiredB = state.retiredRecords.find(record => record.id === b.id);
    assert.ok(retiredB, '败方进入退场记录，不物理删');
    assert.equal(retiredB.status, '退场');
    assert.equal(retiredB.taste[0], '乙说');
    assert.equal(retiredB.decision, '乙说的定见。');
    assert.match(retiredB.retiredReason, /甲说还是乙说/);
    assert.match(retiredB.retiredReason, /取正论/);
    assert.equal(retiredB.retiredByShineId, first.candidate.id);
    assert.equal(retiredB.retiredByConclusionId, state.conclusions[0].id);
    assert.ok(retiredB.conclusionIds.includes(state.conclusions[0].id));
    assert.equal(state.retiredRecords.length, 1);

    const c = await add('丙说');
    const d = await add('丁说');
    const second = await addShineCandidate({ title: '丙说还是丁说', recordIds: [c.id, d.id], note: '丙与丁相左。' }, home);
    await decideShineCandidate(second.candidate.id, 'pick-b', home);
    state = await readStore(home);
    const pickedB = state.conclusions.find(item => item.shineId === second.candidate.id);
    assert.equal(pickedB.kind, 'pick-b');
    assert.equal(pickedB.winnerId, d.id);
    assert.equal(pickedB.loserId, c.id);
    assert.ok(state.records.some(record => record.id === d.id), '取反论：反论留下');
    assert.equal(state.records.some(record => record.id === c.id), false, '取反论：正论退场');
    const retiredC = state.retiredRecords.find(record => record.id === c.id);
    assert.match(retiredC.retiredReason, /取反论/);
    assert.equal(retiredC.decision, '丙说的定见。');

    const e = await add('戊说');
    const f = await add('己说');
    const g = await add('庚说');
    const rejected = await addShineCandidate({ title: '戊己皆不立', recordIds: [e.id, f.id], note: '两边都留不下。' }, home);
    const sideCandidate = await addShineCandidate({ title: '戊庚之争', recordIds: [e.id, g.id], note: '另一场。' }, home);
    assert.equal(sideCandidate.created, true);
    const conclusionsBefore = state.conclusions.length;
    const collisionsBefore = state.collisions.length;
    const thrown = await decideShineCandidate(rejected.candidate.id, 'reject', home);
    assert.deepEqual(thrown.retiredIds.sort(), [e.id, f.id].sort());
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0, '散：候选撤下，引用被撤心印的其他照见也撤下');
    assert.equal(state.records.some(record => record.id === e.id), false);
    assert.equal(state.records.some(record => record.id === f.id), false);
    assert.equal(state.records.some(record => record.id === g.id), true, '散只撤参与两枚，不连坐别的心印');
    assert.ok(state.retiredRecords.some(record => record.id === e.id));
    assert.ok(state.retiredRecords.some(record => record.id === f.id));
    assert.equal(state.retiredRecords.find(record => record.id === e.id).decision, '戊说的定见。');
    assert.match(state.retiredRecords.find(record => record.id === e.id).retiredReason, /散/);
    assert.equal(state.conclusions.length, conclusionsBefore, '散不写取边结论');
    assert.equal(state.collisions.length, collisionsBefore, '散不立年轮');
    assert.equal(state.dismissedShines.length, 1);

    const legacy = await add('旧说甲');
    const legacyB = await add('旧说乙');
    const legacyCandidate = await addShineCandidate({ title: '旧 confirm 已废', recordIds: [legacy.id, legacyB.id], note: '旧接口。' }, home);
    await assert.rejects(
      () => decideShineCandidate(legacyCandidate.candidate.id, 'confirm', home),
      /decision 只接受 pick-a、pick-b、reject 或 defer/,
    );
    state = await readStore(home);
    assert.equal(state.shineCandidates.some(item => item.id === legacyCandidate.candidate.id), true, '旧 confirm 不再能立照见');

    const h = await add('辛说');
    const i = await add('壬说');
    const j = await add('癸说');
    const triple = await addShineCandidate({ title: '三枚并照', recordIds: [h.id, i.id, j.id], note: '三枚。' }, home);
    await assert.rejects(
      () => decideShineCandidate(triple.candidate.id, 'pick-a', home),
      /只有正好两枚心印/,
    );
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('shine dedupe: one pair one active candidate, existing collisions and dismissed pairs never resurface', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-dedupe-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [] }, home)).record;
    const b = (await addRecord({ taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [] }, home)).record;
    const c = (await addRecord({ taste: '先问语境', domain: '验收', objects: ['首页'], decision: '先分清语境。', alternatives: [] }, home)).record;
    await addCollision({ title: '已经立过的年轮', recordIds: [a.id, b.id] }, home);
    let payload = JSON.stringify({ items: [{ title: '给旧组合换个题', recordIds: [b.id, a.id], note: '不该再立' }] });
    const calls = [];
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              calls.push(1);
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
        return undefined;
      },
    };

    const existingCollision = await runShineScan(ctx, { force: true });
    assert.equal(existingCollision.created, 0);
    let state = await readStore(home);
    assert.equal(state.collisions.length, 1, 'an existing collision pair must not be re-proposed');
    assert.equal(state.shineCandidates.length, 0);

    payload = JSON.stringify({ items: [{ title: '甲乙之争', recordIds: [a.id, c.id], note: '新组合' }] });
    const first = await runShineScan(ctx, { force: true });
    assert.equal(first.created, 1);
    payload = JSON.stringify({ items: [{ title: '给甲乙之争换个题', recordIds: [c.id, a.id], note: '同组换皮' }] });
    const dup = await runShineScan(ctx, { force: true });
    assert.equal(dup.created, 0);
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1, 'only one active candidate per unordered pair');

    await decideShineCandidate(state.shineCandidates[0].id, 'reject', home);
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0);
    assert.equal(state.dismissedShines.length, 1);
    payload = JSON.stringify({ items: [{ title: '散了也会复活？', recordIds: [a.id, c.id], note: '不该复活' }] });
    const resurrected = await runShineScan(ctx, { force: true });
    assert.equal(resurrected.created, 0);
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0, 'a dismissed pair must not be re-proposed by the scanner');
    assert.equal(calls.length, 3, '散 retires both hearts, so a later scan has too few hearts to reach the model');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('shine parser validates real sealed ids before taking two; unparseable or all-invalid responses do not burn the signature', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-parser-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({ taste: '甲', domain: '验收', objects: ['首页'], decision: '甲的定见。', alternatives: [] }, home)).record;
    const b = (await addRecord({ taste: '乙', domain: '验收', objects: ['首页'], decision: '乙的定见。', alternatives: [] }, home)).record;
    const c = (await addRecord({ taste: '丙', domain: '验收', objects: ['首页'], decision: '丙的定见。', alternatives: [] }, home)).record;
    const d = (await addRecord({ taste: '丁', domain: '验收', objects: ['页面'], decision: '丁的定见。', alternatives: [] }, home)).record;
    const before = (await readSettings(home)).shineScanSignature;
    let payload = '这不是 JSON，模型胡言乱语';
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
        return undefined;
      },
    };
    const garbage = await runShineScan(ctx, { force: true });
    assert.equal(garbage.scanned, false);
    assert.equal(garbage.skipped, 'unparseable');
    assert.equal((await readSettings(home)).shineScanSignature, before, 'bad JSON must not be recorded as a successful scan');

    payload = JSON.stringify({
      items: [
        { title: '无效一', recordIds: ['r-missing-1', 'r-missing-2'], note: 'x' },
        { title: '无效二', recordIds: ['r-missing-3', 'r-missing-4'], note: 'x' },
        { title: '有效一', recordIds: [a.id, b.id], note: 'ok' },
        { title: '有效二', recordIds: [c.id, d.id], note: 'ok' },
      ],
    });
    const valid = await runShineScan(ctx, { force: true });
    assert.equal(valid.scanned, true);
    assert.equal(valid.created, 2, 'the two valid proposals after two bad ids must still be used');
    const state = await readStore(home);
    assert.equal(state.shineCandidates.length, 2);
    assert.deepEqual(state.shineCandidates.map(item => item.title).sort(), ['有效一', '有效二'].sort());
    assert.equal((await readSettings(home)).shineScanSignature, shineSignature(state.records));

    payload = '{"items":[{"title":"只有一个坏 id","recordIds":["x","y"]}]}';
    // Force a changed snapshot so the scanner calls the model again.
    await addRecord({ taste: '戊', domain: '验收', objects: ['其他'], decision: '戊的定见。', alternatives: [] }, home);
    const sigBeforeInvalid = (await readSettings(home)).shineScanSignature;
    const noValid = await runShineScan(ctx, { force: false });
    assert.equal(noValid.scanned, false);
    assert.equal(noValid.skipped, 'no-valid-proposals');
    assert.equal((await readSettings(home)).shineScanSignature, sigBeforeInvalid);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('shine scan skips known collision/dismissed pairs before choosing two, and bad-shape JSON does not burn the signature', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-selection-test-');
  process.env.DSH_HOME = home;
  try {
    const add = async taste => (await addRecord({
      taste, domain: '验收', objects: ['首页'], decision: `${taste}的定见。`, alternatives: [],
    }, home)).record;
    const a = await add('甲');
    const b = await add('乙');
    const c = await add('丙');
    const d = await add('丁');
    const e = await add('戊');
    const f = await add('己');
    await addCollision({ title: '已有年轮', recordIds: [a.id, b.id] }, home);
    const dismissed = await addShineCandidate({ title: '已散组合', recordIds: [c.id, d.id], note: '散' }, home);
    await decideShineCandidate(dismissed.candidate.id, 'reject', home);
    let payload = JSON.stringify({
      items: [
        { title: '已立组合换题', recordIds: [a.id, b.id], note: 'x' },
        { title: '已散组合换题', recordIds: [c.id, d.id], note: 'x' },
        { title: '新鲜组合', recordIds: [e.id, f.id], note: 'ok' },
      ],
    });
    const ctx = {
      get(name) {
        if (name === 'llm') {
          return {
            async *stream() {
              yield { type: 'text-delta', index: 0, text: payload };
              yield { type: 'finish', reason: { kind: 'completed' } };
            },
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
        return undefined;
      },
    };
    const first = await runShineScan(ctx, { force: true });
    assert.equal(first.created, 1, 'the fresh third proposal must not be discarded behind two known pairs');
    assert.equal(first.items, 1);
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.deepEqual(state.shineCandidates[0].recordIds, [e.id, f.id]);
    const sigAfter = (await readSettings(home)).shineScanSignature;
    assert.equal(sigAfter, shineSignature(state.records));

    for (const bad of ['{}', '{"items":"should-be-an-array"}']) {
      payload = bad;
      const result = await runShineScan(ctx, { force: true });
      assert.equal(result.scanned, false, `${bad} is not a valid empty scan`);
      assert.equal(result.skipped, 'unparseable');
      assert.equal((await readSettings(home)).shineScanSignature, sigAfter, 'bad shape must not burn the signature');
    }
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
