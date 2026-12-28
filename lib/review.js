import { XINLUO_ACTION } from './action-cards.js';
import { readStore } from './store.js';

/** Build the fenced Action Card block the model can place at the end of a reply. */
export function buildActionCardBlock({ type, id, title, brief }) {
  const payload = { action: XINLUO_ACTION, title, brief, details: { type, id } };
  return ['```action-card', JSON.stringify(payload), '```'].join('\n');
}

/** Read-only projection of everything waiting for a human decision in Xinluo. */
export function listPendingForReview(state) {
  const records = Array.isArray(state?.records) ? state.records : [];
  const tasteOf = (id) => {
    const record = records.find(item => item.id === id);
    return record ? ((record.taste || [])[0] || record.title || id) : id;
  };
  const shine = (Array.isArray(state?.shineCandidates) ? state.shineCandidates : [])
    .map(candidate => {
      const ids = Array.isArray(candidate.recordIds) ? candidate.recordIds : [];
      const pair = ids.map(tasteOf);
      const sides = ids
        .map((id, index) => {
          const record = records.find(item => item.id === id);
          if (!record) return null;
          return `${index === 0 ? '正' : '反'}论「${(record.taste || [])[0] || record.title || record.id}」：${record.decision || ''}`;
        })
        .filter(Boolean);
      const title = `照见：${candidate.title || '两枚心印相左'}`;
      const note = candidate.note ? `\nAI 判词：${candidate.note}` : '';
      const opinion = candidate.userOpinion ? `\n用户新意见（待重判）：${candidate.userOpinion}` : '';
      const brief = `${pair.map(name => `「${name}」`).join(' ↔ ')}${sides.length ? `\n${sides.join('\n')}` : ''}${candidate.deferredAt ? '\n（已悬照，可再次决定）' : ''}${note}${opinion}`.slice(0, 900);
      return {
        id: candidate.id,
        title: candidate.title || '',
        pair,
        note: candidate.note || '',
        userOpinion: candidate.userOpinion || '',
        deferredAt: candidate.deferredAt || null,
        cardBlock: buildActionCardBlock({ type: 'shine', id: candidate.id, title: title.slice(0, 120), brief }),
      };
    });
  const drafts = records
    .filter(record => record.status === '初拟')
    .map(record => {
      const taste = (record.taste || [])[0] || record.title || record.id;
      const title = `初拟：${taste}`;
      const domain = record.domain ? `境：${record.domain}；` : '';
      const alternatives = Array.isArray(record.alternatives) && record.alternatives.length
        ? `；别枝：${record.alternatives.join('、')}`
        : '';
      const brief = `${domain}定见：${record.decision || ''}${alternatives}`.slice(0, 900);
      return {
        id: record.id,
        taste,
        domain: record.domain || '',
        decision: record.decision || '',
        alternatives: Array.isArray(record.alternatives) ? record.alternatives : [],
        cardBlock: buildActionCardBlock({ type: 'draft', id: record.id, title: title.slice(0, 120), brief }),
      };
    });
  return { shine, drafts };
}

function formatReview(pending) {
  const lines = [];
  lines.push(`待定项：${pending.shine.length} 张照见候选，${pending.drafts.length} 条初拟候选。`);
  lines.push('');
  if (!pending.shine.length && !pending.drafts.length) {
    lines.push('现在没有等待用户决定的心络待定项。不要编造候选，也不要输出 action-card 代码块。');
    return lines.join('\n');
  }
  lines.push('使用规则：如果你要让用户对其中一项直接做决定，选取下面一项的 cardBlock 代码块，原样放到你这条回答的末尾；每轮最多一个 action-card 代码块。卡片只是提议，用户点了才算数；用户没点就不要当成已决定。不要替用户落印或审改内容。');
  lines.push('');
  pending.shine.forEach((item, index) => {
    lines.push(`照见候选 ${index + 1}（id=${item.id}）：${item.title || '未命名'}`);
    lines.push(`  两枚心印：${item.pair.join(' ↔ ')}`);
    if (item.note) lines.push(`  AI 判词：${item.note}`);
    if (item.userOpinion) lines.push(`  用户新意见（待重判）：${item.userOpinion}`);
    if (item.deferredAt) lines.push('  状态：已悬照（可再次处理）');
    lines.push('  cardBlock：');
    lines.push(item.cardBlock);
    lines.push('');
  });
  pending.drafts.forEach((item, index) => {
    lines.push(`初拟候选 ${index + 1}（id=${item.id}）：${item.taste}`);
    lines.push(`  境：${item.domain || '（未写）'}`);
    lines.push(`  定见：${item.decision}`);
    if (item.alternatives.length) lines.push(`  别枝：${item.alternatives.join('、')}`);
    lines.push('  cardBlock：');
    lines.push(item.cardBlock);
    lines.push('');
  });
  return lines.join('\n');
}

/** Read-only tool: lists pending Xinluo items and hands the model ready card blocks. */
export function registerReviewTool(ctx) {
  return ctx.tools.register({
    name: 'xinluo_review',
    description: 'Read-only list of Xinluo items waiting for the user\'s decision: 照见候选 (two sealed 心印 in tension) and 初拟候选 (candidates not yet sealed). Returns each item and a ready action-card block. Use when the user wants to review or decide Xinluo items. Never seals, rejects, edits or creates records itself; only the user clicking a card applies a decision.',
    guidance: {
      order: 'MCP_SERVERS',
      text: '心络里有些取舍还没定：照见候选（两枚已落印心印相左）和初拟候选（还没落印）。当用户要查看或处理心络待定项、或对话里正好出现需要用户裁决的既有权衡时，调用 xinluo_review。若你决定让用户直接做决定，把结果中那一项的 cardBlock 原样放在回答末尾（每轮最多一张 action-card 代码块）；没有待定项就不要写卡片。卡片只是提议，用户点击才算数；不要替用户落印。',
      retirement: '心络的待定项工具当前不可用；不要输出 xinluo-decision 卡片。',
    },
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute() {
      const state = await readStore();
      const pending = listPendingForReview(state);
      return formatReview(pending);
    },
  });
}

export { formatReview };
