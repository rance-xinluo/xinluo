import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { registerXinluoActionCards, XINLUO_ACTION } from '../lib/action-cards.js';
import { listPendingForReview } from '../lib/review.js';
import { recallSealedRecords } from '../lib/recall.js';
import { buildExtractionPrompt, formatTranscript } from '../lib/capture.js';
import {
  addCandidates, decideRecord, readStore, stateView,
} from '../lib/store.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

test('持中: a neutral candidate is kept apart from preferences, rejections, graph and AI context', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-neutral-test-');
  process.env.DSH_HOME = home;
  try {
    const added = await addCandidates([
      { input: { taste: '持中这条', domain: '验收', objects: ['首页'], decision: '中性，不算取也不算舍。', alternatives: [] }, source: { sessionId: 's', turn: 1 } },
      { input: { taste: '落印这条', domain: '验收', objects: ['首页'], decision: '确认。', alternatives: [] }, source: { sessionId: 's', turn: 2 } },
    ], home);
    const [toKeep, toSeal] = added.state.records.filter(record => record.status === '初拟');
    const held = await decideRecord(toKeep.id, 'neutral', home);
    assert.equal(held.record.status, '持中');
    let state = await readStore(home);
    assert.equal(state.records.some(record => record.id === toKeep.id), false);
    assert.equal(state.neutralRecords.length, 1);
    assert.equal(state.neutralRecords[0].status, '持中');
    assert.equal(state.neutralRecords[0].id, toKeep.id);
    assert.equal(listPendingForReview(state).drafts.some(item => item.id === toKeep.id), false);
    assert.equal(recallSealedRecords(state, { query: '持中这条' }).total, 0);
    assert.equal(recallSealedRecords(state, { query: '持中这条' }).rejectedTotal, 0);
    const prompt = buildExtractionPrompt(formatTranscript([{ role: 'user', text: '你好' }]), state.records, state.taxonomy);
    assert.equal(prompt.includes('持中这条'), false, 'neutral candidates are not fed to the extraction model');
    // A later extraction does not re-propose the same neutral candidate; 落印 still works.
    const again = await addCandidates([
      { input: { taste: '持中这条', domain: '验收', objects: ['首页'], decision: '又被抽出来。', alternatives: [] }, source: { sessionId: 's2', turn: 9 } },
    ], home);
    assert.equal(again.added, 0);
    await decideRecord(toSeal.id, 'confirm', home);
    state = await readStore(home);
    assert.equal(state.records.some(record => record.id === toSeal.id && record.status === '用户拍板'), true);
    assert.equal(state.neutralRecords.some(record => record.id === toSeal.id), false);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('持中: the action card verb neutral is terminal and records the neutral phase', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-neutral-card-test-');
  process.env.DSH_HOME = home;
  try {
    const added = await addCandidates([
      { input: { taste: '卡片持中', domain: '验收', objects: ['首页'], decision: '中性。', alternatives: [] }, source: { sessionId: 's', turn: 1 } },
    ], home);
    const candidate = added.state.records[0];
    const kinds = [];
    const decisions = [];
    const service = {
      register(kind) { kinds.push(kind); return () => {}; },
      record(agent, decision) { decisions.push(decision); },
      view(session) {
        const own = Object.fromEntries(decisions
          .filter(decision => decision.cardId === session?.cardId)
          .map(decision => [decision.cardId, decision]));
        return { proposals: {}, decisions: own };
      },
    };
    registerXinluoActionCards({ get: name => (name === 'actionCards' ? service : undefined) });
    const kind = kinds[0];
    assert.equal(kind.verbs.neutral.writes, true);
    const agent = { session: { cardId: 'card-1' } };
    const proposal = { cardId: 'card-1', action: XINLUO_ACTION, details: { type: 'draft', id: candidate.id } };
    const result = await kind.act(agent, proposal, 'neutral');
    assert.equal(result.status, 'settled');
    assert.equal(result.decision.phase, 'neutral');
    assert.equal((await readStore(home)).neutralRecords.length, 1);
    const before = decisions.length;
    const replay = await kind.act(agent, proposal, 'neutral');
    assert.equal(replay.status, 'settled');
    assert.equal(decisions.length, before, 'neutral is a terminal phase and must not replay');
    assert.equal(stateView(await readStore(home)).empty, false, 'a kept neutral record is not an empty archive');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
