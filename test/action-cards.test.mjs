import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  registerXinluoActionCards, parseXinluoCardDetails, XINLUO_ACTION,
} from '../lib/action-cards.js';
import { registerReviewTool } from '../lib/review.js';
import {
  addCandidates, addRecord, addShineCandidate, decideRecord, readStore,
} from '../lib/store.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

function fakeActionCards() {
  const kinds = [];
  const decisions = [];
  const service = {
    register(kind) {
      kinds.push(kind);
      return () => {};
    },
    record(agent, decision) {
      decisions.push(decision);
    },
    view(session) {
      const own = Object.fromEntries(decisions
        .filter(decision => decision.cardId === session?.cardId)
        .map(decision => [decision.cardId, decision]));
      return { proposals: {}, decisions: own };
    },
  };
  return { service, kinds, decisions };
}

function proposal(cardId, type, id) {
  return {
    cardId, action: XINLUO_ACTION,
    title: '测试卡', brief: '测试说明',
    details: { type, id },
  };
}

test('xinluo Action Cards: details schema and registration', () => {
  assert.deepEqual(parseXinluoCardDetails({ type: 'shine', id: 's-1' }), { type: 'shine', id: 's-1' });
  assert.deepEqual(parseXinluoCardDetails({ type: 'draft', id: 'r-1' }), { type: 'draft', id: 'r-1' });
  assert.equal(parseXinluoCardDetails({ type: 'nope', id: 'x' }), null);
  assert.equal(parseXinluoCardDetails({ type: 'shine' }), null);
  assert.equal(parseXinluoCardDetails(null), null);

  const { service, kinds } = fakeActionCards();
  const dispose = registerXinluoActionCards({ get: name => (name === 'actionCards' ? service : undefined) });
  assert.equal(typeof dispose, 'function');
  assert.equal(kinds.length, 1);
  assert.equal(kinds[0].action, XINLUO_ACTION);
  assert.equal(kinds[0].verbs['pick-a'].writes, true);
  assert.equal(kinds[0].verbs['pick-b'].writes, true);
  assert.equal(kinds[0].verbs.confirm, undefined, '立 is retired; side picks replace confirm');
  assert.equal(registerXinluoActionCards({ get: () => undefined }), null);
});

test('xinluo Action Cards: 悬照/取正论/取反论/散 and 落印/未取 update the store and record the decision', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-actioncards-test-');
  process.env.DSH_HOME = home;
  try {
    const a = await addRecord({ taste: '先看过程', domain: '验收', decision: '先摆事实。', objects: ['首页'], alternatives: ['先下结论'] });
    const b = await addRecord({ taste: '先有定论', domain: '验收', decision: '先给答案。', objects: ['首页'], alternatives: [] });
    const shine = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.record.id, b.record.id], note: 'AI 判词：同一问题上相左。' });
    const drafts = await addCandidates([
      { input: { taste: '宁留白，不塞满', domain: '版式', objects: ['首页'], decision: '状态卡收进卷帘。', alternatives: ['满屏状态卡'] }, source: { sessionId: 's', turn: 1 } },
      { input: { taste: '先给证据', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [] }, source: { sessionId: 's', turn: 2 } },
    ]);
    const draftIds = drafts.state.records.filter(record => record.status === '初拟').map(record => record.id);

    const { service, kinds, decisions } = fakeActionCards();
    registerXinluoActionCards({ get: name => (name === 'actionCards' ? service : undefined) });
    const kind = kinds[0];
    const agent = { id: 'agent-1', session: { cardId: 'card-shine' } };
    const shineCard = proposal('card-shine', 'shine', shine.candidate.id);

    const deferred = await kind.act(agent, shineCard, 'defer');
    assert.equal(deferred.status, 'settled');
    assert.equal(deferred.decision.phase, 'suspended');
    let state = await readStore(home);
    assert.ok(state.shineCandidates.find(item => item.id === shine.candidate.id).deferredAt);

    const confirmed = await kind.act(agent, shineCard, 'pick-a');
    assert.equal(confirmed.status, 'settled');
    assert.equal(confirmed.decision.phase, 'sealed');
    state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0);
    assert.equal(state.collisions.length, 1);
    assert.equal(state.collisions[0].title, '先看过程还是先给答案');
    assert.equal(state.conclusions.length, 1);
    assert.equal(state.conclusions[0].kind, 'pick-a');
    assert.equal(state.records.some(record => record.id === b.record.id), false);
    assert.equal(state.retiredRecords.some(record => record.id === b.record.id), true);
    assert.equal(state.retiredRecords.find(record => record.id === b.record.id).status, '退场');

    const repeated = await kind.act(agent, shineCard, 'pick-a');
    assert.equal(repeated.decision.phase, 'sealed');
    assert.equal(decisions.length, 2, 'a settled card must not replay the store action');

    const wrongVerb = await kind.act(
      { id: 'agent-1', session: { cardId: 'card-wrong-verb' } },
      proposal('card-wrong-verb', 'draft', draftIds[0]),
      'confirm',
    );
    assert.equal(wrongVerb.status, 'refused');

    const draftCard = proposal('card-draft', 'draft', draftIds[0]);
    const sealed = await kind.act({ id: 'agent-1', session: { cardId: 'card-draft' } }, draftCard, 'seal');
    assert.equal(sealed.status, 'settled');
    assert.equal(sealed.decision.phase, 'sealed');
    state = await readStore(home);
    assert.equal(state.records.find(record => record.id === draftIds[0]).status, '用户拍板');

    const dropCard = proposal('card-drop', 'draft', draftIds[1]);
    const dropped = await kind.act({ id: 'agent-1', session: { cardId: 'card-drop' } }, dropCard, 'drop');
    assert.equal(dropped.decision.phase, 'dropped');
    state = await readStore(home);
    assert.equal(state.records.find(record => record.id === draftIds[1]).status, '用户否决');

    const missing = await kind.act({ id: 'agent-1', session: { cardId: 'card-missing' } }, proposal('card-missing', 'shine', 's-missing'), 'pick-a');
    assert.equal(missing.status, 'refused');
    assert.equal(missing.reason, 'unavailable');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('xinluo_review lists pending items with ready action-card blocks and is read-only', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-review-test-');
  process.env.DSH_HOME = home;
  try {
    const a = await addRecord({ taste: '留白', domain: '版式', decision: '留白。', objects: ['首页'], alternatives: ['排满'] });
    const b = await addRecord({ taste: '排满', domain: '版式', decision: '排满。', objects: ['首页'], alternatives: [] });
    const shine = await addShineCandidate({ title: '留白还是排满', recordIds: [a.record.id, b.record.id], note: '相左。' });
    const drafts = await addCandidates([{
      input: { taste: '宁留白，不塞满', domain: '版式', objects: ['首页'], decision: '状态卡收进卷帘。', alternatives: ['满屏状态卡'] },
      source: { sessionId: 's', turn: 1 },
    }]);
    const draftId = drafts.state.records.find(record => record.status === '初拟').id;

    const tools = [];
    const dispose = registerReviewTool({
      tools: { register(tool) { tools.push(tool); return () => {}; } },
    });
    assert.equal(typeof dispose, 'function');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'xinluo_review');
    assert.equal(tools[0].guidance.order, 'MCP_SERVERS');

    const before = JSON.stringify(await readStore(home));
    const text = await tools[0].execute({});
    assert.equal(JSON.stringify(await readStore(home)), before, 'review tool must not write');
    assert.match(text, /1 张照见候选，1 条初拟候选/);
    assert.match(text, new RegExp(shine.candidate.id));
    assert.match(text, new RegExp(draftId));
    assert.match(text, /```action-card/);
    const blocks = [...text.matchAll(/```action-card\n(\{.*?\})\n```/g)].map(match => JSON.parse(match[1]));
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks.map(block => block.details.type).sort(), ['draft', 'shine']);
    assert.equal(blocks.every(block => block.action === XINLUO_ACTION), true);
    assert.equal(blocks.every(block => block.title && block.brief), true);
    assert.equal(blocks.some(block => block.details.id === shine.candidate.id), true);
    assert.equal(blocks.some(block => block.details.id === draftId), true);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
