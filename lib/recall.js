import { isSealedRecord, readStore } from './store.js';

/**
 * Read-only recall over human-sealed heart-prints.
 * Returns defaults and their deliberate alternatives; never drafts, never writes.
 */

function normalized(text) {
  return String(text ?? '').trim().toLowerCase();
}

const SINGLE_CHAR_STOPWORDS = new Set(['的', '了', '不', '是', '和', '与', '在', '有', '就', '都', '而', '及', '或', '被', '把']);

function queryTerms(query) {
  const text = normalized(query);
  const chunks = new Set();
  const bigrams = new Set();
  for (const chunk of text.split(/[\s,，。.;；、:：!?！？()（）\[\]【】"'“”‘’/\\|]+/)) {
    if (chunk.length < 2) {
      if (text.length === 1 && chunk.length === 1 && /[\u4e00-\u9fff]/.test(chunk)
        && !SINGLE_CHAR_STOPWORDS.has(chunk)) {
        chunks.add(chunk);
      }
      continue;
    }
    chunks.add(chunk);
    if (chunk.length > 2 && /[\u4e00-\u9fff]/.test(chunk)) {
      for (let index = 0; index < chunk.length - 1; index += 1) {
        bigrams.add(chunk.slice(index, index + 2));
      }
    }
  }
  return { chunks: [...chunks], bigrams: [...bigrams] };
}

function hitInfo(text, terms) {
  const haystack = normalized(text);
  const full = [];
  const bigrams = [];
  for (const term of terms.chunks) if (haystack.includes(term)) full.push(term);
  for (const term of terms.bigrams) if (haystack.includes(term)) bigrams.push(term);
  return { full, bigrams };
}

function unique(values) {
  return [...new Set(values)];
}

export function recallSealedRecords(state, args = {}) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) throw new Error('xinluo_recall requires a non-empty query');
  const domain = typeof args.domain === 'string' ? args.domain.trim() : '';
  const project = typeof args.project === 'string' ? args.project.trim().toLowerCase() : '';
  const wantedObjects = Array.isArray(args.objects)
    ? args.objects.map(value => normalized(value)).filter(Boolean)
    : [];
  const limit = Math.min(5, Math.max(1, Number.isInteger(args.limit) ? args.limit : 3));
  const terms = queryTerms(query);
  const collisions = Array.isArray(state.collisions) ? state.collisions : [];
  const conclusionsById = new Map((Array.isArray(state.conclusions) ? state.conclusions : [])
    .filter(item => item && typeof item === 'object' && item.id)
    .map(item => [item.id, item]));
  const conclusionsFor = record => unique(Array.isArray(record.conclusionIds) ? record.conclusionIds : [])
    .map(id => conclusionsById.get(id))
    .filter(Boolean)
    .map(item => ({
      id: item.id,
      title: item.title || '',
      kind: item.kind || '',
      summary: item.summary || '',
      decidedAt: item.decidedAt || '',
    }));

  const matches = (state.records || [])
    .filter(record => isSealedRecord(record) || record.status === '用户否决')
    .filter(record => !project || String(record.project || '').toLowerCase() === project)
    .map(record => {
      const conclusions = conclusionsFor(record);
      const fields = [
        { text: record.taste?.[0] || record.title, weight: 4, primary: true },
        { text: record.domain, weight: 2 },
        { text: record.decision, weight: 1.5 },
        { text: (record.objects || []).join(' '), weight: 2, primary: true },
        { text: (record.alternatives || []).join(' '), weight: 1 },
        { text: conclusions.map(item => `${item.title} ${item.summary}`).join(' '), weight: 1.5 },
      ];
      const fullMatched = new Set();
      const bigramMatched = new Set();
      const primaryBigramMatched = new Set();
      let score = 0;
      if (normalized((record.taste || [])[0] || record.title) === normalized(query)) score += 10;
      for (const field of fields) {
        if (!field.text) continue;
        const info = hitInfo(field.text, terms);
        for (const term of info.full) fullMatched.add(term);
        for (const term of info.bigrams) bigramMatched.add(term);
        if (field.primary) for (const term of info.bigrams) primaryBigramMatched.add(term);
        score += (info.full.length + info.bigrams.length * 0.5) * field.weight;
      }
      // A hit needs a real query term, not just a matching domain hint. Long
      // Chinese chunks may match through at least half of their bigrams so a
      // near spelling (留白了 → 留白) still resolves, while two coincidental
      // bigrams inside a longer unrelated query do not.
      const accepted = terms.chunks.some(chunk => {
        if (fullMatched.has(chunk)) return true;
        if (chunk.length <= 2 || !/[\u4e00-\u9fff]/.test(chunk)) return false;
        const grams = [];
        for (let index = 0; index < chunk.length - 1; index += 1) {
          grams.push(chunk.slice(index, index + 2));
        }
        const matched = grams.filter(gram => bigramMatched.has(gram)).length;
        if (chunk.length === 3) {
          return matched >= 1 && primaryBigramMatched.has(grams[0]);
        }
        return matched >= Math.max(1, Math.ceil(grams.length * 0.5));
      });
      if (!accepted) return { record, score: 0, conclusions };
      if (domain && normalized(record.domain).includes(normalized(domain))) score += 5;
      for (const object of wantedObjects) {
        if ((record.objects || []).some(value => normalized(value).includes(object))) score += 4;
      }
      return { record, score, conclusions };
    })
    .filter(match => match.score > 0)
    .sort((left, right) => {
      const delta = right.score - left.score;
      if (delta !== 0) return delta;
      return String(right.record.updatedAt || right.record.createdAt || '')
        .localeCompare(String(left.record.updatedAt || left.record.createdAt || ''));
    });

  const sealedMatches = matches.filter(match => isSealedRecord(match.record));
  const rejectedMatches = matches.filter(match => match.record.status === '用户否决');

  return {
    query,
    total: sealedMatches.length,
    records: sealedMatches.slice(0, limit).map(({ record, score, conclusions }) => {
      const rings = collisions.filter(collision =>
        Array.isArray(collision?.recordIds) && collision.recordIds.includes(record.id));
      const recurrences = Array.isArray(record.recurrences) ? record.recurrences.length : 0;
      const source = record.source && typeof record.source === 'object'
        ? {
            ...(record.source.sessionId ? { sessionId: record.source.sessionId } : {}),
            ...(Number.isInteger(record.source.turn) ? { turn: record.source.turn } : {}),
            ...(record.source.evidence ? { evidence: String(record.source.evidence).slice(0, 240) } : {}),
          }
        : {};
      return {
        id: record.id,
        taste: (record.taste || [])[0] || record.title || record.id,
        project: record.project || '',
        domain: record.domain || '',
        decision: record.decision || '',
        alternatives: Array.isArray(record.alternatives) ? record.alternatives : [],
        objects: Array.isArray(record.objects) ? record.objects : [],
        recurrences,
        seen: 1 + recurrences,
        rings: rings.length,
        shineTitles: rings.map(collision => collision.title).filter(Boolean),
        ...(conclusions.length ? { conclusions } : {}),
        ...(Object.keys(source).length ? { source } : {}),
        matchScore: Math.round(score * 100) / 100,
      };
    }),
    rejectedTotal: rejectedMatches.length,
    rejected: rejectedMatches.slice(0, limit).map(({ record, score }) => ({
      id: record.id,
      taste: (record.taste || [])[0] || record.title || record.id,
      project: record.project || '',
      domain: record.domain || '',
      decision: record.decision || '',
      alternatives: Array.isArray(record.alternatives) ? record.alternatives : [],
      objects: Array.isArray(record.objects) ? record.objects : [],
      status: '用户否决',
      rejectedAt: record.decidedAt || '',
      matchScore: Math.round(score * 100) / 100,
    })),
  };
}

export function registerRecallTool(ctx) {
  return ctx.tools.register({
    name: 'xinluo_recall',
    description: 'Read-only recall of 心络, the user\'s already sealed 心印 (taste and design decisions). Sealed 心印 and 未取 are constraints on your judgment when relevant, not optional reference material: apply them; do not replace them with your generic preferences. Precedence: current user instruction > current task evidence > sealed preference. If a hit conflicts with the current instruction or task evidence, name that heart-print and the conflict before following the current instruction; never silently ignore or override. Call this tool only when you need the decision text, alternatives, provenance, or to check a specific conflict: one focused query per matter, no browsing or repeated reworded queries. It also returns 未取 heart-prints the user explicitly rejected (status 用户否决) as negative signals: never treat them as preferences and do not proactively re-propose or recommend that choice; if the user reopens it or the task explicitly requires comparing it, you may discuss it and note the past rejection—the current instruction wins. Never write, seal, edit, or withdraw records through this tool.',
    guidance: {
      order: 'MCP_SERVERS',
      text: '心络（xinluo）是用户自己的、已经用户落印的品味与设计决策册。系统提示里的「品味记忆」已带常驻用印摘要（心印与未取的标题）——它们是相关时必须遵守的约束，不是可选资料；效力顺序为用户此刻的话 > 新落印 > 旧心印 > 模型通则，相左时先点出是哪一枚心印或未取并说明冲突，再按当前的话办。用 xinluo_recall 按事查完整册子（定见、别枝、出处、年轮、重遇次数与结论摘要）：只在需要细节或核对冲突时针对当前事由查一次，不泛览、不反复换词试；没有命中就如实说没有，不要编造用户的偏好。退场心印的定见与别枝不单独召回；已落定结论的摘要可能提及退场心印的题名。未取是用户明确否决：不当偏好，也不要由你主动推荐或重提同类取舍；用户自己重新提起或当前任务明确需要时，可以照常讨论与执行。只读，不通过本工具写册。',
      retirement: '心络的只读召回当前不可用；不要假装查过心络，也不要编造用户落印过的偏好。',
    },
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The current specific problem or topic in the user\'s own words (required). Not a browse-all request. Chinese bigram matching is applied.',
        },
        domain: {
          type: 'string',
          description: 'Optional 境, e.g. 心络抽取机制 or 版式. Results from this 境 rank higher.',
        },
        project: {
          type: 'string',
          description: 'Optional 项目 label; when given, only sealed 心印 and 未取 records assigned to this project are returned.',
        },
        objects: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional 物 to favor matches sharing these objects.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 5,
          default: 3,
          description: 'Maximum records to return (1–5, default 3).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string' },
          total: { type: 'integer' },
          records: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                taste: { type: 'string' },
                project: { type: 'string' },
                domain: { type: 'string' },
                decision: { type: 'string' },
                alternatives: { type: 'array', items: { type: 'string' } },
                objects: { type: 'array', items: { type: 'string' } },
                recurrences: { type: 'integer' },
                seen: { type: 'integer' },
                rings: { type: 'integer' },
                shineTitles: { type: 'array', items: { type: 'string' } },
                conclusions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      id: { type: 'string' },
                      title: { type: 'string' },
                      kind: { type: 'string' },
                      summary: { type: 'string' },
                      decidedAt: { type: 'string' },
                    },
                  },
                },
                source: { type: 'object' },
                matchScore: { type: 'number' },
              },
            },
          },
          rejectedTotal: { type: 'integer' },
          rejected: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                taste: { type: 'string' },
                project: { type: 'string' },
                domain: { type: 'string' },
                decision: { type: 'string' },
                alternatives: { type: 'array', items: { type: 'string' } },
                objects: { type: 'array', items: { type: 'string' } },
                status: { type: 'string' },
                rejectedAt: { type: 'string' },
                matchScore: { type: 'number' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const lines = value.records.length === 0
          ? ['No sealed 心印 matched. Do not invent a preference.']
          : value.records.map(record =>
            `- ${record.taste}${record.project ? `〔${record.project}〕` : ''} [${record.domain}] — ${record.decision}`
            + (record.objects.length ? ` | 物：${record.objects.join('、')}` : '')
            + (record.alternatives.length ? ` | 别枝：${record.alternatives.join('、')}` : '')
            + (Array.isArray(record.conclusions) && record.conclusions.length
              ? ` | 已落定：${record.conclusions.map(item =>
                `${item.title || '结论'}（${item.kind || '结论'}）${item.summary || ''}`.trim()).join('；')}`
              : '')
            + (record.source?.evidence ? ` | 证：${record.source.evidence}` : '')
            + (record.shineTitles.length ? ` | 年轮题：${record.shineTitles.join('、')}` : '')
            + ` | ${record.rings} 年轮，重遇 ${record.recurrences} 次 | id=${record.id}`);
        if (Array.isArray(value.rejected) && value.rejected.length) {
          lines.push('');
          lines.push('未取（用户否决，不是偏好；不要主动推荐或重提同类取舍）：');
          for (const record of value.rejected) {
            lines.push(`- ✕ ${record.taste}${record.project ? `〔${record.project}〕` : ''} [${record.domain}] — ${record.decision}`
              + (record.objects.length ? ` | 物：${record.objects.join('、')}` : '')
              + ` | id=${record.id}`);
          }
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const state = await readStore();
      return recallSealedRecords(state, args || {});
    },
  });
}
