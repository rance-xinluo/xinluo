import { XINLUO_ACTION } from './action-cards.js';
import { t } from './i18n.js';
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
          return t('reviewSideLine', {
            side: index === 0 ? t('sideFor') : t('sideAgainst'),
            taste: (record.taste || [])[0] || record.title || record.id,
            decision: record.decision || '',
          });
        })
        .filter(Boolean);
      const title = t('reviewShineTitle', { title: candidate.title || t('reviewPairFallback') });
      const note = candidate.note ? t('reviewBriefNote', { note: candidate.note }) : '';
      const opinion = candidate.userOpinion ? t('reviewBriefOpinion', { opinion: candidate.userOpinion }) : '';
      const brief = `${pair.map(name => `「${name}」`).join(' ↔ ')}${sides.length ? `\n${sides.join('\n')}` : ''}${candidate.deferredAt ? t('reviewBriefDeferred') : ''}${note}${opinion}`.slice(0, 900);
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
      const title = t('reviewDraftTitle', { taste });
      const domain = record.domain ? t('reviewDraftDomainBrief', { domain: record.domain }) : '';
      const alternatives = Array.isArray(record.alternatives) && record.alternatives.length
        ? t('reviewDraftAltBrief', { alternatives: record.alternatives.join('、') })
        : '';
      const brief = `${domain}${t('reviewDraftDecisionBrief', { decision: record.decision || '' })}${alternatives}`.slice(0, 900);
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
  lines.push(t('reviewPendingLine', { shine: pending.shine.length, drafts: pending.drafts.length }));
  lines.push('');
  if (!pending.shine.length && !pending.drafts.length) {
    lines.push(t('reviewEmpty'));
    return lines.join('\n');
  }
  lines.push(t('reviewUsage'));
  lines.push('');
  pending.shine.forEach((item, index) => {
    lines.push(t('reviewShineLine', { index: index + 1, id: item.id, title: item.title || t('reviewUntitled') }));
    lines.push(t('reviewPairLine', { pair: item.pair.join(' ↔ ') }));
    if (item.note) lines.push(t('reviewNoteLine', { note: item.note }));
    if (item.userOpinion) lines.push(t('reviewOpinionLine', { opinion: item.userOpinion }));
    if (item.deferredAt) lines.push(t('reviewDeferredLine'));
    lines.push(t('reviewCardLine'));
    lines.push(item.cardBlock);
    lines.push('');
  });
  pending.drafts.forEach((item, index) => {
    lines.push(t('reviewDraftLine', { index: index + 1, id: item.id, taste: item.taste }));
    lines.push(t('reviewDomainLine', { domain: item.domain || t('reviewNotWritten') }));
    lines.push(t('reviewDecisionLine', { decision: item.decision }));
    if (item.alternatives.length) lines.push(t('reviewAltLine', { alternatives: item.alternatives.join('、') }));
    lines.push(t('reviewCardLine'));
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
      text: t('reviewGuidance'),
      retirement: t('reviewRetirement'),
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
