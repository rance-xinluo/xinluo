import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';

import {
  addRecord, addShineCandidate, addShineOpinion, decideConclusionCandidate, readStore, updateSettings,
} from '../lib/store.js';
import {
  REJUDGE_PURPOSE, buildShineRejudgePrompt, parseShineRejudge, runShineRejudge,
} from '../lib/shine.js';
import { attachXinluoRoutes } from '../lib/routes.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

async function seed(home) {
  const a = (await addRecord({
    taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: ['先下结论'],
  }, home)).record;
  const b = (await addRecord({
    taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先把答案给出来。', alternatives: ['先讲过程'],
  }, home)).record;
  const shine = await addShineCandidate({
    title: '先看过程还是先给答案', recordIds: [a.id, b.id], note: 'AI 初判：两说不能同真。',
  }, home);
  return { a, b, shine: shine.candidate };
}

function fakeLlm(payload, calls = []) {
  return {
    async *stream(request) {
      calls.push(request);
      yield { type: 'text-delta', index: 0, text: payload };
      yield { type: 'finish', reason: { kind: 'completed' } };
    },
  };
}

function fakeCtx(llm) {
  return {
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'demo-provider', model: 'demo-model' }) };
      return undefined;
    },
  };
}

test('rejudge prompt carries both sides and the new opinion; parser only accepts the five conclusion kinds', () => {
  const candidate = {
    id: 's-1', title: '先看过程还是先给答案', note: 'AI 初判：两说不能同真。',
    recordIds: ['a', 'b'], userOpinion: '分场景：验收时先给答案，探索时先看过程。',
  };
  const records = [
    { id: 'a', taste: ['先看过程'], domain: '验收', project: '心络', objects: ['首页'], decision: '先摆事实。', alternatives: ['先下结论'] },
    { id: 'b', taste: ['先给答案'], domain: '验收', objects: ['首页'], decision: '先把答案给出来。', alternatives: [] },
  ];
  const prompt = buildShineRejudgePrompt(candidate, records);
  assert.match(prompt, /正论（a）/);
  assert.match(prompt, /反论（b）/);
  assert.match(prompt, /先摆事实/);
  assert.match(prompt, /先把答案给出来/);
  assert.match(prompt, /先看过程/);
  assert.match(prompt, /验收时先给答案，探索时先看过程/);
  assert.match(prompt, /pick-a/);
  assert.match(prompt, /dissolve/);
  assert.match(prompt, /只输出一个 JSON/);
  assert.match(prompt, /不新增心印/);
  assert.match(prompt, /综合成一枚新的心印/);
  assert.match(prompt, /原两枚心印仍保留/);

  const blindPrompt = buildShineRejudgePrompt({
    id: 's-1', title: '先看过程还是先给答案', note: 'AI 初判：两说不能同真。', recordIds: ['a', 'b'],
  }, records, { blind: true });
  assert.match(blindPrompt, /没有补充意见/);
  assert.match(blindPrompt, /解释给用户听/);
  assert.match(blindPrompt, /AI 初判/);
  assert.match(blindPrompt, /不新增心印/);
  assert.match(blindPrompt, /综合成一枚新的心印/);
  assert.match(blindPrompt, /原两枚心印仍保留/);
  assert.doesNotMatch(blindPrompt, /<用户新意见>/);

  const picked = parseShineRejudge('```json\n{"kind":"pick-b","title":"取反论","summary":"新意见说明反论更稳。"}\n```');
  assert.deepEqual(picked.verdict, { kind: 'pick-b', title: '取反论', summary: '新意见说明反论更稳。' });
  const qualified = parseShineRejudge('{"kind":"qualify","summary":"分场景：验收先给答案。"}');
  assert.equal(qualified.verdict.kind, 'qualify');
  assert.equal(qualified.verdict.title, undefined);
  const replacement = parseShineRejudge(JSON.stringify({
    kind: 'new', title: '先分清场景', summary: '新意见提出第三说。',
    newRecord: { taste: '先分清场景', domain: '验收', decision: '验收先给答案，探索先讲过程。', objects: ['首页'], alternatives: [] },
  }));
  assert.equal(replacement.verdict.kind, 'new');
  assert.equal(replacement.verdict.newRecord.taste, '先分清场景');

  assert.equal(parseShineRejudge('不是 JSON').error, 'no-json');
  assert.equal(parseShineRejudge('{"kind":"pick-a"}').error, 'no-summary');
  assert.equal(parseShineRejudge('{"kind":"take-all","summary":"x"}').error, 'bad-kind');
  assert.equal(parseShineRejudge('{"kind":"new","summary":"x"}').error, 'no-new-record');
  assert.equal(parseShineRejudge('{"kind":"new","summary":"x","newRecord":{"taste":"新说","domain":"验收","decision":"只有定见"}}').error, 'bad-new-record');
});

test('blind judge needs no opinion; it returns an explained conclusion candidate and still requires 落定', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-blind-judge-test-');
  process.env.DSH_HOME = home;
  try {
    const { shine } = await seed(home);
    const calls = [];
    const ctx = fakeCtx(fakeLlm(JSON.stringify({
      kind: 'qualify',
      title: '分场景',
      summary: '两说各有适用：探索时先看过程，验收时先给答案。',
    }), calls));
    const judged = await runShineRejudge(ctx, shine.id, { blind: true });
    assert.equal(judged.rejudged, true);
    assert.equal(judged.created, true);
    assert.equal(judged.conclusion.kind, 'qualify');
    assert.equal(judged.conclusion.status, '待落定');
    assert.match(judged.conclusion.summary, /探索时先看过程，验收时先给答案/);
    assert.equal(judged.conclusion.shine.userOpinion, undefined, '请断 must not invent a user opinion');
    assert.match(calls[0].messages[0].content[0].text, /用户没有补充意见/);
    assert.match(calls[0].messages[0].content[0].text, /解释给用户听/);
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0);
    assert.equal(state.conclusionCandidates.length, 1);
    assert.equal(state.conclusions.length, 0, 'AI 断案 is still only a proposal');
    assert.equal((await readStore(home)).records.length, 2, 'no heart is sealed or retired before 落定');
    const settled = await decideConclusionCandidate(judged.conclusion.id, 'confirm', home);
    assert.equal(settled.decision, 'confirm');
    state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.conclusions.length, 1);
    assert.equal(state.conclusions[0].kind, 'qualify');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('opinion submission automatically re-judges into a conclusion candidate; 落定 of pick-a retires the loser', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-rejudge-test-');
  process.env.DSH_HOME = home;
  try {
    const { a, b, shine } = await seed(home);
    await addShineOpinion(shine.id, '分场景：验收时先给答案，探索时先看过程。', home);
    await updateSettings({ autoCandidates: false }, home);
    const calls = [];
    const ctx = fakeCtx(fakeLlm('{"kind":"pick-a","title":"取正论","summary":"按用户新意见，这一场取正论。"}', calls));
    const judged = await runShineRejudge(ctx, shine.id);
    assert.equal(judged.rejudged, true);
    assert.equal(judged.created, true);
    assert.equal(calls.length, 1, 'the explicit 进一言 submission still re-judges when automatic scanning is off');
    assert.equal(calls[0].purpose, REJUDGE_PURPOSE);
    assert.equal(calls[0].maxTokens, 900);
    assert.match(calls[0].messages[0].content[0].text, /验收时先给答案/);
    assert.equal(judged.conclusion.kind, 'pick-a');
    assert.equal(judged.conclusion.source, 'rejudge');
    assert.equal(judged.conclusion.status, '待落定');
    assert.equal(judged.conclusion.shine.userOpinion, '分场景：验收时先给答案，探索时先看过程。');
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 0, 'the re-judged shine leaves the candidate list');
    assert.equal(state.conclusionCandidates.length, 1);
    assert.equal(state.conclusions.length, 0, 'the re-judge is only a proposal');
    assert.equal(state.collisions.length, 0, 'nothing is applied before 落定');

    const rejected = await decideConclusionCandidate(judged.conclusion.id, 'reject', home);
    assert.equal(rejected.decision, 'reject');
    state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.shineCandidates.length, 1, '退回重议 reopens the shine');
    assert.equal(state.shineCandidates[0].id, shine.id);
    assert.equal(state.shineCandidates[0].userOpinion, '分场景：验收时先给答案，探索时先看过程。');

    const again = await runShineRejudge(ctx, shine.id);
    const confirmed = await decideConclusionCandidate(again.conclusion.id, 'confirm', home);
    assert.equal(confirmed.decision, 'confirm');
    assert.equal(confirmed.winnerId, a.id);
    assert.equal(confirmed.loserId, b.id);
    state = await readStore(home);
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.conclusions.length, 1);
    assert.equal(state.conclusions[0].kind, 'pick-a');
    assert.equal(state.conclusions[0].source, 'rejudge');
    assert.equal(state.records.some(record => record.id === b.id), false, '取正论：反论退场');
    const retired = state.retiredRecords.find(record => record.id === b.id);
    assert.ok(retired);
    assert.equal(retired.retiredByConclusionId, again.conclusion.id);
    assert.equal(state.collisions.length, 1, '取正论：照见进年轮');
    assert.equal(state.collisions[0].conclusionId, again.conclusion.id);
    assert.ok(state.records.find(record => record.id === a.id).conclusionIds.includes(again.conclusion.id));
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('failed re-judgment keeps the saved opinion and the shine, with a readable error', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-rejudge-fail-test-');
  process.env.DSH_HOME = home;
  try {
    const { shine } = await seed(home);
    await addShineOpinion(shine.id, '其实两者可以并存。', home);
    await assert.rejects(
      () => runShineRejudge(fakeCtx(fakeLlm('这不是 JSON')), shine.id),
      /看不懂/,
    );
    await assert.rejects(
      () => runShineRejudge(fakeCtx(undefined), shine.id),
      /没有可用的模型/,
    );
    let state = await readStore(home);
    assert.equal(state.shineCandidates.length, 1, 'a failed rejudge keeps the shine candidate');
    assert.equal(state.conclusionCandidates.length, 0);
    assert.equal(state.shineCandidates[0].userOpinion, '其实两者可以并存。', 'the opinion is still saved');

    const ctx = fakeCtx(fakeLlm(JSON.stringify({
      kind: 'new', title: '先分清场景', summary: '新意见提出第三说。',
      newRecord: {
        taste: '先分清场景', domain: '验收', objects: ['首页'],
        decision: '验收先给答案，探索先讲过程。', alternatives: ['不分场景'],
      },
    })));
    const judged = await runShineRejudge(ctx, shine.id);
    assert.equal(judged.conclusion.kind, 'new');
    state = await readStore(home);
    assert.equal(state.records.some(record => record.taste?.[0] === '先分清场景'), false, 'new is not sealed before 落定');
    const settled = await decideConclusionCandidate(judged.conclusion.id, 'confirm', home);
    assert.ok(settled.conclusion.newRecordId);
    state = await readStore(home);
    const created = state.records.find(record => record.id === settled.conclusion.newRecordId);
    assert.equal(created.status, '用户拍板');
    assert.ok(state.records.some(record => record.id === shine.recordIds[0]), '另立 does not silently retire the old hearts');
    assert.ok(state.records.some(record => record.id === shine.recordIds[1]));
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('POST /shine/opinion runs the re-judge and returns the fresh state with the conclusion', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-rejudge-route-test-');
  process.env.DSH_HOME = home;
  const routes = new Map();
  const cleanups = [];
  const calls = [];
  const fakeCtxForRoutes = {
    effect(fn) { cleanups.push(fn()); },
    get(name) {
      if (name === 'llm') return fakeLlm('{"kind":"dissolve","title":"并不相左","summary":"新意见说明两说可以并存。"}', calls);
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      return undefined;
    },
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  attachXinluoRoutes(fakeCtxForRoutes);
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = routes.get(pathname);
    if (!route) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    await route.handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { shine } = await seed(home);
    const response = await fetch(`${base}/xinluo/api/shine/opinion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shine.id, opinion: '其实两者可以并存：分场景。' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.rejudged, true);
    assert.equal(body.data.rejudgeError, undefined);
    assert.equal(body.data.conclusion.kind, 'dissolve');
    assert.equal(body.data.state.shineCandidates.length, 0);
    assert.equal(body.data.state.conclusionCandidates.length, 1);
    assert.equal(body.data.state.conclusionCandidates[0].summary, '新意见说明两说可以并存。');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].purpose, REJUDGE_PURPOSE);

    const missing = await fetch(`${base}/xinluo/api/shine/opinion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shine.id, opinion: '再写一次' }),
    });
    const missingBody = await missing.json();
    assert.equal(missing.status, 404);
    assert.equal(missingBody.ok, false);

    const second = await seed(home);
    const judgedResponse = await fetch(`${base}/xinluo/api/shine/judge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: second.shine.id }),
    });
    assert.equal(judgedResponse.status, 200);
    const judgedBody = await judgedResponse.json();
    assert.equal(judgedBody.ok, true);
    assert.equal(judgedBody.data.rejudged, true);
    assert.equal(judgedBody.data.rejudgeError, undefined);
    assert.equal(judgedBody.data.conclusion.kind, 'dissolve');
    assert.equal(judgedBody.data.state.shineCandidates.length, 0);
    assert.equal(judgedBody.data.state.conclusionCandidates.length, 2);
    const blindCandidate = judgedBody.data.state.conclusionCandidates
      .find(candidate => candidate.shineId === second.shine.id);
    assert.equal(blindCandidate.shine.userOpinion, undefined);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].purpose, REJUDGE_PURPOSE);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    await Promise.all(cleanups.map(cleanup => Promise.resolve(cleanup?.()).catch(() => {})));
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
