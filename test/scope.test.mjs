import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  emptyStore, addRecord, addCandidates, readStore, writeStore,
} from '../lib/store.js';
import { buildInductionPrompt, runScopeInduction } from '../lib/induct.js';
import { STARTER_DOMAINS, starterTaxonomy } from '../lib/scope.js';
import { buildExtractionPrompt } from '../lib/capture.js';
import { registerRecallTool, recallSealedRecords } from '../lib/recall.js';

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

function testTaxonomy() {
  const taxonomy = starterTaxonomy();
  taxonomy.projects = [
    { name: '心络', aliases: ['xinluo', 'dsh-xinluo'] },
    { name: '个人站', aliases: ['ai-personal-site', '个站'] },
  ];
  taxonomy.domains = taxonomy.domains.map(entry => {
    if (entry.name === '协作与记忆') return { ...entry, aliases: ['心络抽取机制'] };
    if (entry.name === '视觉与命名') return { ...entry, aliases: ['心络视觉与意象'] };
    return entry;
  });
  taxonomy.objects = [
    { name: '心络抽取规则', aliases: ['心络抽取门槛'] },
    { name: '主题配置', aliases: ['配置页的「主题」组'] },
    { name: '自动初拟', aliases: [] },
    { name: '进一言', aliases: [] },
  ];
  return taxonomy;
}

async function seedTaxonomy(home) {
  const state = emptyStore();
  state.taxonomy = testTaxonomy();
  await writeStore(state, home);
  return state.taxonomy;
}

test('scope taxonomy: starter domains exist; aliases canonicalize project, 境 and 物', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-scope-canon-test-');
  process.env.DSH_HOME = home;
  try {
    const taxonomy = await seedTaxonomy(home);
    assert.deepEqual(STARTER_DOMAINS, taxonomy.domains.map(item => item.name));
    assert.equal(taxonomy.projects.some(item => item.name === '心络' && item.aliases.includes('xinluo')), true);

    const result = await addRecord({
      taste: '结构化测试心印',
      project: 'xinluo',
      domain: '心络抽取机制',
      objects: ['心络抽取门槛', '全新的物'],
      decision: '把境和物收进规范词表。',
      alternatives: ['继续自由填'],
    }, home);
    assert.equal(result.record.project, '心络');
    assert.equal(result.record.domain, '协作与记忆');
    assert.deepEqual(result.record.objects, ['心络抽取规则', '全新的物']);
    assert.equal(result.record.scopeVersion, 1);
    const state = await readStore(home);
    assert.equal(state.taxonomy.domains.some(item => item.name === '协作与记忆'), true);
    assert.equal(state.taxonomy.objects.some(item => item.name === '全新的物'), true);
    assert.equal(state.taxonomy.domains.some(item => item.name === '心络抽取机制'), false, 'alias must not create a duplicate domain');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('capture prompt carries the taxonomy and asks the model to use canonical labels', async () => {
  const taxonomy = testTaxonomy();
  const prompt = buildExtractionPrompt('用户：要结构化。\n助手：好。', [{
    id: 'r-rejected', status: '用户否决', taste: ['不要重提的取舍'], project: '心络',
    domain: '产品与机制', objects: ['自动初拟'], decision: '用户已否决。',
  }], taxonomy);
  assert.match(prompt, /<项目词表>/);
  assert.match(prompt, /心络/);
  assert.match(prompt, /<境词表>/);
  assert.match(prompt, /视觉与命名/);
  assert.match(prompt, /<物词表>/);
  assert.match(prompt, /先从 <境词表> 选/);
  assert.match(prompt, /自动归到已有境/);
  assert.match(prompt, /自动归到已有规范物/);
  assert.match(prompt, /<已否决心印>/);
  assert.match(prompt, /不要重提的取舍/);
  assert.match(prompt, /不要换个说法重提相同或相近的取舍/);
  assert.match(prompt, /"project":"\.\.\."/);
});

test('recall filters by project and renders project, objects, evidence and ring titles', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-scope-recall-test-');
  process.env.DSH_HOME = home;
  try {
    await seedTaxonomy(home);
    const first = await addRecord({
      taste: '心络里留白', project: '心络', domain: '视觉与命名',
      objects: ['主题配置'], decision: '留白。', alternatives: ['排满'],
    }, home);
    await addRecord({
      taste: '个人站留白', project: '个人站', domain: '视觉与命名',
      objects: ['主题配置'], decision: '也留白。', alternatives: [],
    }, home);
    const state = await readStore(home);
    const filtered = recallSealedRecords(state, { query: '留白', project: '心络' });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.records[0].id, first.record.id);
    assert.equal(filtered.records[0].project, '心络');
    assert.deepEqual(filtered.records[0].objects, ['主题配置']);

    const tools = [];
    registerRecallTool({ tools: { register(tool) { tools.push(tool); return () => {}; } } });
    const value = await tools[0].execute({ query: '留白', project: '心络' });
    const text = tools[0].output.render({}, value).map(block => block.text).join('\n');
    assert.match(text, /〔心络〕/);
    assert.match(text, /物：主题配置/);
    assert.match(text, /别枝：排满/);
    assert.match(text, /重遇 0 次/);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('auto candidates register new induced labels immediately: the user granted AI this right', async () => {
  const oldHome = process.env.DSH_HOME;
  const home = await makeHome('xinluo-scope-candidate-test-');
  process.env.DSH_HOME = home;
  try {
    await seedTaxonomy(home);
    const before = await readStore(home);
    const domainsBefore = before.taxonomy.domains.length;
    const objectsBefore = before.taxonomy.objects.length;
    const projectsBefore = before.taxonomy.projects.length;
    const added = await addCandidates([
      {
        input: {
          taste: '候选直接入词表', project: '新项目甲', domain: '全新境甲', objects: ['全新物甲'],
          decision: 'AI 归纳后直接入词表。', alternatives: ['先只提议'],
        },
        source: { sessionId: 's1', turn: 1, provider: 'p', model: 'm', evidence: '授权' },
      },
      {
        input: {
          taste: '未取不回滚词条', project: '新项目乙', domain: '全新境乙', objects: ['全新物乙'],
          decision: '新词立即登记。', alternatives: [],
        },
        source: { sessionId: 's1', turn: 2, provider: 'p', model: 'm', evidence: '授权' },
      },
    ], home);
    assert.equal(added.added, 2);
    const state = await readStore(home);
    assert.equal(state.taxonomy.domains.length, domainsBefore + 2);
    assert.equal(state.taxonomy.objects.length, objectsBefore + 2);
    assert.equal(state.taxonomy.projects.length, projectsBefore + 2);
    assert.ok(state.taxonomy.projects.some(item => item.name === '新项目甲'));
    assert.ok(state.taxonomy.domains.some(item => item.name === '全新境甲'));
    assert.ok(state.taxonomy.objects.some(item => item.name === '全新物甲'));
    const [first, second] = state.records;
    assert.equal(first.status, '初拟');
    assert.equal(first.domain, '全新境甲');
    assert.deepEqual(first.objects, ['全新物甲']);
    assert.equal(first.project, '新项目甲');
    assert.equal(second.domain, '全新境乙');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('writing induction prompt uses the vocabulary; runScopeInduction is data-only and returns a suggestion', async () => {
  const taxonomy = testTaxonomy();
  const state = { records: [], taxonomy };
  const draft = {
    taste: '先给证据再下结论', decision: '先查证，再宣布。', alternatives: ['先宣布'],
    project: '', domain: '', objects: [],
  };
  const prompt = buildInductionPrompt(state, draft);
  assert.match(prompt, /同义、近义、更细或更泛的说法/);
  assert.match(prompt, /先给证据再下结论/);
  assert.match(prompt, /协作与记忆/);
  assert.match(prompt, /进一言/);
  assert.match(prompt, /新词会直接被记入词表/);
  assert.doesNotMatch(prompt, /client\.js|lib\/|\.ps1/);

  const calls = [];
  const fakeCtx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) };
      }
      if (name === 'llm') {
        return {
          async *stream() {},
          async prepareCall(config) {
            calls.push(config);
            return {
              config,
              stream() {
                return (async function* () {
                  yield { type: 'text-delta', text: '```json\n{"project":"心络","domain":"协作与记忆","objects":["xinluo_recall"],"extra":"ignored"}\n```' };
                })();
              },
            };
          },
        };
      }
      return undefined;
    },
  };
  const suggestion = await runScopeInduction(fakeCtx, state, draft);
  assert.deepEqual(suggestion, { project: '心络', domain: '协作与记忆', objects: ['xinluo_recall'] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxTokens, 1000);
  assert.equal(calls[0].provider, 'fake');
});

test('runScopeInduction hard-times out and honours an external abort when the provider ignores signals', async () => {
  const state = { records: [], taxonomy: testTaxonomy() };
  const draft = { taste: '先给证据', decision: '先查证。', alternatives: [], project: '', domain: '', objects: [] };
  const fakeCtx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) };
      }
      if (name === 'llm') {
        return {
          async *stream() {
            await new Promise(() => {});
          },
        };
      }
      return undefined;
    },
  };
  const started = Date.now();
  await assert.rejects(() => runScopeInduction(fakeCtx, state, draft, { timeoutMs: 80 }), /AI 归纳超时/);
  assert.ok(Date.now() - started < 1500, 'the timeout must settle even if the provider ignores AbortSignal');

  const external = new AbortController();
  const pending = runScopeInduction(fakeCtx, state, draft, { timeoutMs: 5000, signal: external.signal });
  setTimeout(() => external.abort(), 30);
  await assert.rejects(pending, /AI 归纳已取消/);
});
