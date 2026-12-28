import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  addCandidates, addCollision, addRecord, addShineCandidate, decideConclusionCandidate,
  decideRecord, decideShineCandidate, linkShineThread, proposeConclusion, proposeNewShine, readStore,
} from '../lib/store.js';
import { registerThreadTools } from '../lib/thread.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

async function seedPair(home) {
  const a = await addRecord({ taste: '先看过程', domain: '验收', decision: '先摆事实。', objects: ['首页'], alternatives: ['先下结论'] }, home);
  const b = await addRecord({ taste: '先有定论', domain: '验收', decision: '先给答案。', objects: ['首页'], alternatives: [] }, home);
  const shine = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.record.id, b.record.id], note: 'AI 判词：相左。' }, home);
  return { a: a.record.id, b: b.record.id, shine: shine.candidate.id };
}

test('conclusion candidates: AI proposes, 退回重议 reopens the shine, 落定 settles on the hearts', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-conclusion-test-');
  process.env.DSH_HOME = home;
  try {
    const { a, b, shine } = await seedPair(home);
    const proposed = await proposeConclusion({
      shineId: shine, kind: 'pick-a', summary: '这轮任务里先摆事实证明是对的。', title: '先看过程',
    }, home);
    assert.equal(proposed.created, true);
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0, 'the old shine leaves the active candidates');
    assert.equal(state.conclusionCandidates.length, 1);
    assert.equal(state.conclusions.length, 0, 'proposal is not a conclusion yet');
    assert.equal(state.conclusionCandidates[0].shine.title, '先看过程还是先给答案');
    assert.equal(state.conclusionCandidates[0].status, '待落定');

    const duplicate = await proposeConclusion({
      shineId: shine, kind: 'pick-a', summary: '这轮任务里先摆事实证明是对的。', title: '先看过程',
    }, home);
    assert.equal(duplicate.created, false);
    assert.equal((await readStore(home)).conclusionCandidates.length, 1);

    const reopened = await decideConclusionCandidate(proposed.conclusion.id, 'reject', home);
    assert.equal(reopened.decision, 'reject');
    assert.equal(reopened.reopenedId, shine);
    state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.shineCandidates.length, 1);
    assert.equal(state.shineCandidates[0].id, shine);
    assert.equal(state.conclusions.length, 0);
    await linkShineThread(shine, 'session-original', home);
    const relinked = await proposeConclusion({
      shineId: shine, kind: 'pick-a', summary: '退回重议后再提交一次。',
    }, home);
    const reopenedAgain = await decideConclusionCandidate(relinked.conclusion.id, 'reject', home);
    assert.equal(reopenedAgain.decision, 'reject');
    state = await readStore(home);
    assert.equal(state.shineCandidates[0].threadSessionId, 'session-original',
      '退回重议 must not lose the thread session binding');

    const again = await proposeConclusion({
      shineId: shine, kind: 'pick-a', summary: '这轮任务里先摆事实证明是对的。', title: '先看过程',
    }, home);
    const confirmed = await decideConclusionCandidate(again.conclusion.id, 'confirm', home);
    assert.equal(confirmed.decision, 'confirm');
    state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.shineCandidates.length, 0);
    assert.equal(state.conclusions.length, 1);
    assert.equal(state.conclusions[0].kind, 'pick-a');
    assert.equal(state.conclusions[0].decidedBy, 'user');
    assert.equal(state.conclusions[0].winnerId, a);
    assert.equal(state.conclusions[0].loserId, b);
    assert.ok(state.records.find(record => record.id === a).conclusionIds.includes(again.conclusion.id),
      '取正论：正论留下并记上结论');
    assert.equal(state.records.some(record => record.id === b), false, '取正论：反论退场');
    const retired = state.retiredRecords.find(record => record.id === b);
    assert.ok(retired, '反论进入退场记录');
    assert.match(retired.retiredReason, /取正论/);
    assert.equal(state.collisions.length, 1, '取正论：照见进年轮');
    assert.equal(state.collisions[0].conclusionId, again.conclusion.id);
    assert.equal(state.collisions[0].winnerId, a);
    assert.equal(state.collisions[0].loserId, b);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('conclusion kind=new creates a new sealed heart only after the human clicks 落定', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-conclusion-new-test-');
  process.env.DSH_HOME = home;
  try {
    const { shine } = await seedPair(home);
    const proposed = await proposeConclusion({
      shineId: shine, kind: 'new', summary: '先分清语境，再谈听谁的。',
      newRecord: {
        taste: '先分清语境', domain: '验收', objects: ['首页'],
        decision: '先分清语境，再谈听谁的。', alternatives: ['先站队'],
      },
    }, home);
    let state = await readStore(home);
    const beforeRecords = state.records.length;
    assert.equal(state.conclusions.length, 0, 'no heart-print is created before confirmation');
    const confirmed = await decideConclusionCandidate(proposed.conclusion.id, 'confirm', home);
    assert.ok(confirmed.conclusion.newRecordId);
    state = await readStore(home);
    assert.equal(state.records.length, beforeRecords + 1);
    const created = state.records.find(record => record.id === confirmed.conclusion.newRecordId);
    assert.equal(created.status, '用户拍板');
    assert.equal(created.source.kind, 'conclusion');
    assert.deepEqual(created.conclusionIds, [proposed.conclusion.id]);
    assert.equal(state.conclusions[0].newRecordId, created.id);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('new shine from a thread closes the parent, carries parentId/lineage and dedupes', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-new-shine-test-');
  process.env.DSH_HOME = home;
  try {
    const { a, b, shine } = await seedPair(home);
    const cRes = await addRecord({ taste: '先问清语境', domain: '验收', decision: '先分清语境。', objects: ['按钮'], alternatives: [] }, home);
    const c = cRes.record.id;
    const child = await proposeNewShine({
      parentId: shine, title: '先问语境还是先给方案', recordIds: [a, c], note: '讨论后冒出的新争点。',
    }, home);
    assert.equal(child.created, true);
    assert.equal(child.closedParentId, shine);
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.equal(state.shineCandidates[0].parentId, shine);
    assert.equal(state.shineCandidates[0].lineage.length, 1);
    assert.equal(state.shineCandidates[0].lineage[0].id, shine);

    const same = await proposeNewShine({
      parentId: state.shineCandidates[0].id, title: '先问语境还是先给方案', recordIds: [a, c],
    }, home);
    assert.equal(same.created, false, 'the same title+pair as the parent must not create a new child');
    assert.equal((await readStore(home)).shineCandidates.length, 1);

    // A second parent pointing at the same pair/title reuses the active candidate and closes itself.
    const otherPair = await addShineCandidate({ title: '另一张老照见', recordIds: [b, c] }, home);
    const dup = await proposeNewShine({
      parentId: otherPair.candidate.id, title: '先问语境还是先给方案', recordIds: [a, c],
    }, home);
    assert.equal(dup.created, false);
    assert.equal(dup.candidate.id, state.shineCandidates[0].id);
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.equal(state.shineCandidates[0].title, '先问语境还是先给方案');
    assert.ok(state.shineCandidates[0].mergedFrom.includes(otherPair.candidate.id),
      'a merged duplicate must keep the closed parent in the audit trail');
    assert.ok(state.shineCandidates[0].lineage.some(item => item.id === otherPair.candidate.id),
      'a merged duplicate must inherit the closed parent lineage');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('sealed boundary: drafts and rejected hearts cannot enter 照见, 切磋 or a new 照见', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-sealed-boundary-test-');
  process.env.DSH_HOME = home;
  try {
    const a = (await addRecord({ taste: '先看过程', domain: '验收', decision: '先摆事实。', objects: ['首页'] }, home)).record;
    const b = (await addRecord({ taste: '先给答案', domain: '验收', decision: '先给答案。', objects: ['首页'] }, home)).record;
    const added = await addCandidates([
      { input: { taste: '未落印的甲', domain: '验收', objects: ['首页'], decision: '只是初拟。' }, source: { sessionId: 's', turn: 1 } },
      { input: { taste: '未落印的乙', domain: '验收', objects: ['首页'], decision: '会被否。' }, source: { sessionId: 's', turn: 2 } },
    ], home);
    const drafts = added.state.records.filter(record => record.status === '初拟');
    assert.equal(drafts.length, 2);
    await decideRecord(drafts[1].id, 'reject', home);
    const draft = drafts[0];
    const rejected = drafts[1];
    const parent = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.id, b.id], note: '判词' }, home);

    await assert.rejects(
      () => addShineCandidate({ title: '不该照见', recordIds: [a.id, draft.id] }, home),
      /已落印/,
    );
    await assert.rejects(
      () => addShineCandidate({ title: '不该照见', recordIds: [a.id, rejected.id] }, home),
      /已落印/,
    );
    await assert.rejects(
      () => addCollision({ title: '不该成切磋', recordIds: [a.id, rejected.id] }, home),
      /已落印/,
    );
    await assert.rejects(
      () => proposeNewShine({ parentId: parent.candidate.id, title: '不该接续', recordIds: [a.id, draft.id] }, home),
      /已落印/,
    );
    const state = await readStore(home);
    assert.equal(state.collisions.length, 0);
    assert.equal(state.shineCandidates.length, 1);
    assert.deepEqual(state.shineCandidates[0].recordIds, [a.id, b.id]);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('proposeNewShine cannot bypass existing collisions or dismissed pairs; dissolve also blocks re-proposal', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-shine-new-bypass-test-');
  process.env.DSH_HOME = home;
  try {
    const { a, b, shine } = await seedPair(home);
    const add = async (taste) => (await addRecord({
      taste, domain: '验收', objects: ['首页'], decision: `${taste}的定见。`, alternatives: [],
    }, home)).record;
    const c = await add('丙');
    const d = await add('丁');
    const e = await add('戊');
    const f = await add('己');
    await addCollision({ title: '丙丁已有年轮', recordIds: [c.id, d.id] }, home);
    const dismissed = await addShineCandidate({ title: '甲丙已散', recordIds: [a, c.id], note: '相左' }, home);
    const dissolved = await proposeConclusion({
      shineId: dismissed.candidate.id, kind: 'dissolve', summary: '甲丙其实并不互斥。', title: '并不相左',
    }, home);
    await decideConclusionCandidate(dissolved.conclusion.id, 'confirm', home);

    const collisionBlocked = await proposeNewShine({
      parentId: shine, title: '给已立组合换题', recordIds: [d.id, c.id],
    }, home);
    assert.equal(collisionBlocked.created, false);
    assert.equal(collisionBlocked.candidate, null);
    assert.equal(collisionBlocked.skipped, 'existing-collision');
    const dismissedBlocked = await proposeNewShine({
      parentId: shine, title: '给已散组合换题', recordIds: [c.id, a],
    }, home);
    assert.equal(dismissedBlocked.created, false);
    assert.equal(dismissedBlocked.skipped, 'dismissed');
    let state = await readStore(home);
    assert.equal(state.shineCandidates.some(item => item.id === shine), true, 'blocked proposals keep the parent active');
    assert.equal(state.shineCandidates.some(item => item.recordIds.includes(c.id)), false);

    const active = await addShineCandidate({ title: '戊己之争', recordIds: [e.id, f.id], note: '新的相左' }, home);
    assert.equal(active.created, true);
    await linkShineThread(shine, 'sess-bypass', home);
    await linkShineThread(active.candidate.id, 'sess-bypass', home);
    const tools = [];
    registerThreadTools({ tools: { register(tool) { tools.push(tool); return () => {}; } } });
    const newShineTool = tools.find(tool => tool.name === 'xinluo_thread_new_shine');
    const blockedText = await newShineTool.execute({
      parentId: shine, title: '工具也绕不过去', recordIds: [c.id, d.id],
    }, { agent: { id: 'sess-bypass' } });
    assert.match(blockedText, /没有新建/);
    assert.match(blockedText, /已经有年轮/);
    const mergeText = await newShineTool.execute({
      parentId: shine, title: '合并到无父候选', recordIds: [f.id, e.id],
    }, { agent: { id: 'sess-bypass' } });
    assert.match(mergeText, /没有新建：已有同组照见候选/);
    assert.match(mergeText, /mergedFrom \/ lineage/);
    assert.equal(mergeText.includes('parentId=（无）'), false);
    assert.equal(mergeText.includes('parentId（无）'), false);
    state = await readStore(home);
    const merged = state.shineCandidates.find(item => item.id === active.candidate.id);
    assert.ok(merged.mergedFrom.includes(shine));
    assert.equal(state.shineCandidates.some(item => item.recordIds.includes(c.id) || item.recordIds.includes(d.id)), false);

    const dissolve = await proposeConclusion({
      shineId: active.candidate.id, kind: 'dissolve', summary: '两者其实并不互斥，解除照见。', title: '并不相左',
    }, home);
    await decideConclusionCandidate(dissolve.conclusion.id, 'confirm', home);
    state = await readStore(home);
    assert.equal(state.dismissedShines.some(item =>
      item.recordIds.includes(e.id) && item.recordIds.includes(f.id)), true);
    const afterDissolve = await addShineCandidate({ title: '解除了也别立刻重提', recordIds: [e.id, f.id], note: '重复' }, home);
    assert.equal(afterDissolve.created, false);
    assert.equal(afterDissolve.skipped, 'dismissed');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('thread tools register with guidance and call the store proposals', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-thread-tools-test-');
  process.env.DSH_HOME = home;
  try {
    const { a, b, shine } = await seedPair(home);
    const tools = [];
    const dispose = registerThreadTools({
      tools: { register(tool) { tools.push(tool); return () => {}; } },
    });
    assert.equal(typeof dispose, 'function');
    assert.deepEqual(tools.map(tool => tool.name), [
      'xinluo_thread_link', 'xinluo_thread_conclude', 'xinluo_thread_new_shine',
    ]);
    for (const tool of tools) {
      assert.equal(tool.guidance.order, 'MCP_SERVERS');
      assert.match(tool.guidance.text, /心络/);
    }
    const threadExec = { agent: { id: 'session-thread-1' } };
    const linkText = await tools[0].execute({ shineId: shine }, threadExec);
    assert.match(linkText, /已把会话 session-thread-1 挂到照见候选/);
    let state = await readStore(home);
    assert.equal(state.shineCandidates[0].threadSessionId, 'session-thread-1');

    const newText = await tools[2].execute({
      parentId: shine, title: '先看过程还是先问语境', recordIds: [a, b], note: '新冒出的争点。',
    }, threadExec);
    assert.match(newText, /新照见候选：s-/);
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.equal(state.shineCandidates[0].parentId, shine);
    assert.equal(state.shineCandidates[0].threadSessionId, 'session-thread-1');
    const childId = state.shineCandidates[0].id;

    const text = await tools[1].execute({ shineId: childId, kind: 'pick-b', summary: '这次先给答案更快。' }, threadExec);
    assert.match(text, /结论候选：k-/);
    assert.match(text, /「落定」/);
    state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 1);
    assert.equal(state.conclusionCandidates[0].kind, 'pick-b');
    assert.equal(state.conclusionCandidates[0].threadSessionId, 'session-thread-1');
    assert.equal(state.shineCandidates.length, 0);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('thread tools refuse to relink or close a shine bound to another session', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-thread-binding-test-');
  process.env.DSH_HOME = home;
  try {
    const { a, b, shine } = await seedPair(home);
    const tools = [];
    registerThreadTools({ tools: { register(tool) { tools.push(tool); return () => {}; } } });
    await tools[0].execute({ shineId: shine }, { agent: { id: 'session-owner' } });

    await assert.rejects(
      () => tools[0].execute({ shineId: shine }, { agent: { id: 'session-intruder' } }),
      /已绑定另一段进一言会话/,
    );
    await assert.rejects(
      () => tools[1].execute({ shineId: shine, kind: 'pick-b', summary: '越权提交。' }, { agent: { id: 'session-intruder' } }),
      /不在当前进一言会话/,
    );
    await assert.rejects(
      () => tools[2].execute({
        parentId: shine, title: '越权新照见', recordIds: [a, b],
      }, { agent: { id: 'session-intruder' } }),
      /不在当前进一言会话/,
    );
    const state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1);
    assert.equal(state.shineCandidates[0].id, shine);
    assert.equal(state.shineCandidates[0].threadSessionId, 'session-owner');
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.conclusions.length, 0);

    const ownerConclude = await tools[1].execute(
      { shineId: shine, kind: 'pick-a', summary: '原会话可以继续。' },
      { agent: { id: 'session-owner' } },
    );
    assert.match(ownerConclude, /结论候选：k-/);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
