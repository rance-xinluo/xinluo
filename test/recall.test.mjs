import assert from 'node:assert/strict';
import test from 'node:test';

import { recallSealedRecords, registerRecallTool } from '../lib/recall.js';

const state = {
  records: [
    {
      id: 'sealed-a', title: '留白', taste: ['留白'], domain: '版式',
      decision: '留白不是空白，是让主次自己说话。', alternatives: ['排满'],
      objects: ['首页'], status: '用户拍板', recurrences: [{ turn: 1 }],
      source: { sessionId: 's1', turn: 2, evidence: '留白让主次说话' },
      createdAt: '2026-12-27T01:00:00.000Z',
    },
    {
      id: 'sealed-b', title: '克制', taste: ['克制'], domain: '交互',
      decision: '能删的按钮就别留。', alternatives: ['保留全部按钮'],
      objects: ['按钮'], status: '用户拍板', recurrences: [],
      createdAt: '2026-12-27T02:00:00.000Z',
    },
    {
      id: 'draft-c', title: '初拟的取舍', taste: ['初拟的取舍'], domain: '版式',
      decision: '还没被落印。', alternatives: [], objects: ['首页'], status: '初拟',
      recurrences: [], createdAt: '2026-12-27T03:00:00.000Z',
    },
    {
      id: 'rejected-d', title: '被否定的留白', taste: ['被否定的留白'], domain: '版式',
      decision: '被用户否决。', alternatives: [], objects: ['首页'], status: '用户否决',
      recurrences: [], createdAt: '2026-12-27T04:00:00.000Z',
    },
  ],
  collisions: [{ id: 'c1', title: '留白和排满', recordIds: ['sealed-a', 'sealed-b'] }],
};

test('xinluo recall returns only sealed records, with alternatives, source and rings', () => {
  const result = recallSealedRecords(state, { query: '留白', limit: 5 });
  assert.equal(result.total, 1);
  assert.equal(result.records[0].id, 'sealed-a');
  assert.equal(result.records[0].taste, '留白');
  assert.deepEqual(result.records[0].alternatives, ['排满']);
  assert.equal(result.records[0].recurrences, 1, 'recurrences counts real re-encounters only');
  assert.equal(result.records[0].seen, 2);
  assert.equal(result.records[0].rings, 1);
  assert.equal(result.records[0].source.evidence, '留白让主次说话');
  assert.equal(result.records.some(record => record.id === 'draft-c'), false);
  assert.equal(result.records.some(record => record.id === 'rejected-d'), false);
  assert.equal(result.rejectedTotal, 1);
  assert.equal(result.rejected[0].id, 'rejected-d');
  assert.equal(result.rejected[0].status, '用户否决');
  assert.equal(result.rejected[0].taste, '被否定的留白');
});

test('xinluo recall matches object/domain terms and avoids false recall', () => {
  assert.equal(recallSealedRecords(state, { query: '按钮' }).records[0].id, 'sealed-b');
  assert.equal(recallSealedRecords(state, { query: '交互', domain: '交互' }).records[0].id, 'sealed-b');
  assert.equal(recallSealedRecords(state, { query: '宇航员火星任务' }).total, 0);
  assert.equal(recallSealedRecords(state, { query: '宇航员火星任务', domain: '版式' }).total, 0,
    'a domain hint must not turn an unrelated query into a hit');
  assert.throws(() => recallSealedRecords(state, { query: '  ' }), /query/);
});

test('xinluo recall registers system-prompt guidance so every agent knows the archive exists', () => {
  const tools = [];
  const dispose = registerRecallTool({
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
  });
  assert.equal(typeof dispose, 'function');
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'xinluo_recall');
  assert.equal(tools[0].guidance.order, 'MCP_SERVERS');
  assert.match(tools[0].guidance.text, /心络（xinluo）是用户自己的/);
  assert.match(tools[0].guidance.text, /xinluo_recall/);
  assert.match(tools[0].guidance.text, /没有命中就如实说没有/);
  assert.match(tools[0].guidance.text, /未取/);
  assert.match(tools[0].guidance.text, /相关时必须遵守的约束，不是可选资料/);
  assert.match(tools[0].guidance.text, /不泛览、不反复换词试/);
  assert.match(tools[0].guidance.text, /未取是用户明确否决/);
  assert.match(tools[0].guidance.text, /不要由你主动推荐或重提同类取舍/);
  assert.match(tools[0].guidance.text, /用户自己重新提起或当前任务明确需要时/);
  assert.match(tools[0].description, /未取/);
  assert.match(tools[0].description, /constraints on your judgment when relevant, not optional reference material/);
  assert.match(tools[0].description, /if the user reopens it/);
  const rendered = recallSealedRecords(state, { query: '留白' });
  const text = tools[0].output.render({}, rendered).map(block => block.text).join('\n');
  assert.match(text, /未取（用户否决，不是偏好；不要主动推荐或重提同类取舍）/);
  assert.match(text, /被否定的留白/);
  assert.match(tools[0].guidance.retirement, /不可用/);
});

test('xinluo recall keeps reads bounded: one focused query, default 3 results, hard max 5', () => {
  const many = {
    records: Array.from({ length: 8 }, (_, index) => ({
      id: `sealed-${index}`, title: `留白 ${index}`, taste: [`留白 ${index}`], domain: '版式',
      decision: `第 ${index} 条留白取舍。`, alternatives: [], objects: [], status: '用户拍板',
      recurrences: [], createdAt: `2026-12-27T0${index}:00:00.000Z`,
    })),
    collisions: [],
  };
  const byDefault = recallSealedRecords(many, { query: '留白' });
  assert.equal(byDefault.records.length, 3, 'default read is capped at three heart-prints');
  const capped = recallSealedRecords(many, { query: '留白', limit: 99 });
  assert.equal(capped.records.length, 5, 'even an explicit large limit is capped at five');
  assert.equal(capped.total, 8);
  const tools = [];
  registerRecallTool({ tools: { register(tool) { tools.push(tool); return () => {}; } } });
  const limitSchema = tools[0].parameters.properties.limit;
  assert.equal(limitSchema.maximum, 5);
  assert.equal(limitSchema.default, 3);
});

test('xinluo recall surfaces settled conclusions and finds a record by its conclusion text', () => {
  const withConclusion = {
    ...state,
    conclusions: [{
      id: 'k-1', shineId: 's-1', title: '先摆事实', kind: 'qualify',
      summary: '除非任务很小，否则先摆事实（暗号紫藤）。', decidedAt: '2026-12-27T05:00:00.000Z',
    }],
    records: state.records.map(record => record.id === 'sealed-a'
      ? { ...record, conclusionIds: ['k-1'] }
      : record),
  };
  const found = recallSealedRecords(withConclusion, { query: '紫藤' });
  assert.equal(found.total, 1);
  assert.equal(found.records[0].id, 'sealed-a');
  assert.equal(found.records[0].conclusions[0].title, '先摆事实');
  assert.equal(found.records[0].conclusions[0].kind, 'qualify');
  assert.match(found.records[0].conclusions[0].summary, /紫藤/);

  const tools = [];
  registerRecallTool({ tools: { register(tool) { tools.push(tool); return () => {}; } } });
  const text = tools[0].output.render({}, found).map(block => block.text).join('\n');
  assert.match(text, /已落定：先摆事实（qualify）/);
  assert.match(text, /紫藤/);
});

test('xinluo recall needs half of a long query chunk, but accepts a near spelling and a single Chinese character', () => {
  const precisionState = {
    records: [
      {
        id: 'taskbar', title: '任务栏放底部', taste: ['任务栏放底部'], domain: '界面', objects: ['任务栏'],
        decision: '任务栏固定在底部，不要宇航服式的花哨装饰。', status: '用户拍板', recurrences: [],
      },
      {
        id: 'byline', title: '独立署名', taste: ['独立署名'], domain: '写作', objects: ['报告'],
        decision: '代码报告里署名位置靠右。', status: '用户拍板', recurrences: [],
      },
      {
        id: 'whitespace', title: '留白', taste: ['留白'], domain: '版式', objects: ['首页'],
        decision: '留白不是空白，是让主次自己说话。', status: '用户拍板', recurrences: [],
      },
    ],
    collisions: [],
  };
  assert.equal(recallSealedRecords(precisionState, { query: '宇航任务汇报' }).total, 0,
    'two accidental bigrams in a six-character query are not enough');
  assert.equal(recallSealedRecords(precisionState, { query: '独立审计报告' }).total, 0,
    '独立 + 报告 in different words must not recall 独立署名');
  assert.equal(recallSealedRecords(precisionState, { query: '宇航员' }).total, 0,
    'a single coincidental bigram from a 3-character query must not recall a distant field');
  assert.equal(recallSealedRecords(precisionState, { query: '不' }).total, 0,
    'single-character function words must not flood recall with substring noise');
  const near = recallSealedRecords(precisionState, { query: '留白了' });
  assert.equal(near.total, 1);
  assert.equal(near.records[0].id, 'whitespace');
  const single = recallSealedRecords(precisionState, { query: '留' });
  assert.equal(single.total, 1);
  assert.equal(single.records[0].id, 'whitespace');
  const report = recallSealedRecords(precisionState, { query: '报告' });
  assert.equal(report.total, 1);
  assert.equal(report.records[0].id, 'byline');
});
