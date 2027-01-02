import { isSealedRecord, readStore } from './store.js';
import { hostLanguage } from './i18n.js';

/**
 * Read-only recall over human-sealed heart-prints.
 * Returns defaults and their deliberate alternatives; never drafts, never writes.
 */

// Stored heart-traces keep their Chinese source; when the host output language
// is English and a record carries an `en` display block, recall returns (and
// scores against) the English copy instead.
function localizedRecord(record) {
  if (hostLanguage() !== 'en' || !record || typeof record !== 'object' || !record.en) return record;
  const en = record.en;
  return {
    ...record,
    title: en.title ?? record.title,
    taste: en.taste ?? record.taste,
    decision: en.decision ?? record.decision,
    alternatives: en.alternatives ?? record.alternatives,
    domain: en.domain ?? record.domain,
    objects: en.objects ?? record.objects,
    project: en.project ?? record.project,
  };
}

function localizedNote(item) {
  if (hostLanguage() !== 'en' || !item || typeof item !== 'object' || !item.en) return item;
  return {
    ...item,
    title: item.en.title ?? item.title,
    summary: item.en.summary ?? item.summary,
  };
}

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
    .map(item => {
      const localized = localizedNote(item);
      return {
        id: localized.id,
        title: localized.title || '',
        kind: localized.kind || '',
        summary: localized.summary || '',
        decidedAt: localized.decidedAt || '',
      };
    });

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
      // English queries match against the English display copy too.
      if (record.en && typeof record.en === 'object') {
        fields.push(
          { text: record.en.taste?.[0] || record.en.title, weight: 4, primary: true },
          { text: record.en.domain, weight: 2 },
          { text: record.en.decision, weight: 1.5 },
          { text: (record.en.objects || []).join(' '), weight: 2, primary: true },
          { text: (record.en.alternatives || []).join(' '), weight: 1 },
        );
      }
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
    records: sealedMatches.slice(0, limit).map(({ record: rawRecord, score, conclusions }) => {
      const record = localizedRecord(rawRecord);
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
        shineTitles: rings.map(collision => localizedNote(collision).title).filter(Boolean),
        ...(conclusions.length ? { conclusions } : {}),
        ...(Object.keys(source).length ? { source } : {}),
        matchScore: Math.round(score * 100) / 100,
      };
    }),
    rejectedTotal: rejectedMatches.length,
    rejected: rejectedMatches.slice(0, limit).map(({ record: rawRecord, score }) => {
      const record = localizedRecord(rawRecord);
      return {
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
      };
    }),
  };
}

import { t } from './i18n.js';

export function registerRecallTool(ctx) {
  return ctx.tools.register({
    name: 'xinluo_recall',
    description: 'Read-only recall of 心络, the user\'s already sealed 心印 (taste and design decisions). Sealed 心印 and 未取 are constraints on your judgment when relevant, not optional reference material: apply them; do not replace them with your generic preferences. Precedence: current user instruction > current task evidence > sealed preference. If a hit conflicts with the current instruction or task evidence, name that heart-print and the conflict before following the current instruction; never silently ignore or override. Call this tool only when you need the decision text, alternatives, provenance, or to check a specific conflict: one focused query per matter, no browsing or repeated reworded queries. It also returns 未取 heart-prints the user explicitly rejected (status 用户否决) as negative signals: never treat them as preferences and do not proactively re-propose or recommend that choice; if the user reopens it or the task explicitly requires comparing it, you may discuss it and note the past rejection—the current instruction wins. Never write, seal, edit, or withdraw records through this tool.',
    guidance: {
      order: 'MCP_SERVERS',
      text: t('recallGuidance'),
      retirement: t('recallRetirement'),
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
          ? [t('recallNoMatch')]
          : value.records.map(record =>
            `- ${record.taste}${record.project ? `〔${record.project}〕` : ''} [${record.domain}] — ${record.decision}`
            + (record.objects.length ? ` | ${t('labelObjects')}${record.objects.join('、')}` : '')
            + (record.alternatives.length ? ` | ${t('labelAlternatives')}${record.alternatives.join('、')}` : '')
            + (Array.isArray(record.conclusions) && record.conclusions.length
              ? ` | ${t('recallSettled')}${record.conclusions.map(item =>
                `${item.title || t('recallConclusionFallback')}（${item.kind || t('recallConclusionFallback')}）${item.summary || ''}`.trim()).join('；')}`
              : '')
            + (record.source?.evidence ? ` | ${t('recallEvidence')}${record.source.evidence}` : '')
            + (record.shineTitles.length ? ` | ${t('recallShineTitles')}${record.shineTitles.join('、')}` : '')
            + ` | ${t('recallRingsLine', { rings: record.rings, recurrences: record.recurrences })} | id=${record.id}`);
        if (Array.isArray(value.rejected) && value.rejected.length) {
          lines.push('');
          lines.push(t('recallRejectedHeader'));
          for (const record of value.rejected) {
            lines.push(`- ✕ ${record.taste}${record.project ? `〔${record.project}〕` : ''} [${record.domain}] — ${record.decision}`
              + (record.objects.length ? ` | ${t('labelObjects')}${record.objects.join('、')}` : '')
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
