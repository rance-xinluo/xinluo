import { linkShineThread, proposeConclusion, proposeNewShine } from './store.js';
import { t } from './i18n.js';

/** Built at registration time so schema descriptions follow the host language. */
function newRecordSchema() {
  return {
    type: 'object',
    properties: {
      taste: { type: 'string', description: t('schemaTaste') },
      domain: { type: 'string', description: t('schemaDomain') },
      objects: { type: 'array', items: { type: 'string' } },
      decision: { type: 'string', description: t('schemaDecision') },
      alternatives: { type: 'array', items: { type: 'string' } },
    },
      required: ['taste', 'domain', 'objects', 'decision'],
    additionalProperties: false,
  };
}

/**
 * Tools used inside a 进一言 conversation. They only create proposals for the
 * human to settle; they never seal, retire, or edit a sealed heart-print.
 */
export function registerThreadTools(ctx) {
  const offLink = ctx.tools.register({
    name: 'xinluo_thread_link',
    description: 'First step of a Xinluo 进一言 conversation: bind this native Session to the shine candidate named in the seed message. Writes only the session id onto the candidate; never changes hearts, candidates or conclusions.',
    guidance: {
      order: 'MCP_SERVERS',
      text: t('threadLinkGuidance'),
      retirement: t('threadLinkRetirement'),
    },
    parameters: {
      type: 'object',
      properties: {
        shineId: { type: 'string', description: t('paramShineId') },
      },
      required: ['shineId'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      const threadSessionId = exec?.agent?.id ?? exec?.sessionId ?? '';
      if (!threadSessionId) throw new Error(t('errThreadSession'));
      const result = await linkShineThread(args?.shineId, threadSessionId);
      return t('threadLinkResult', {
        session: threadSessionId,
        id: result.candidate.id,
        title: result.candidate.title || t('threadUntitled'),
      });
    },
  });

  const offConclude = ctx.tools.register({
    name: 'xinluo_thread_conclude',
    description: 'Inside a Xinluo 进一言 conversation only: submit the conclusion you reached as a conclusion candidate. It closes the original 照见 and waits for the user to settle it in Xinluo. Kinds: pick-a / pick-b (取正论 / 取反论, recordIds order from the 照见), qualify, new (supply a complete newRecord), dissolve. Never seals records itself.',
    guidance: {
      order: 'MCP_SERVERS',
      text: t('threadConcludeGuidance'),
      retirement: t('threadConcludeRetirement'),
    },
    parameters: {
      type: 'object',
      properties: {
        shineId: { type: 'string', description: t('paramShineId') },
        kind: { type: 'string', enum: ['pick-a', 'pick-b', 'qualify', 'new', 'dissolve'] },
        summary: { type: 'string', description: t('paramSummary') },
        title: { type: 'string', description: t('paramTitle') },
        newRecord: newRecordSchema(),
      },
      required: ['shineId', 'kind', 'summary'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      const threadSessionId = exec?.agent?.id ?? exec?.sessionId ?? '';
      const result = await proposeConclusion({ ...(args || {}), ...(threadSessionId ? { threadSessionId } : {}) });
      return [
        t('threadConcludeResult1', { id: result.conclusion.id, state: result.created ? t('threadConcludeStateNew') : t('threadConcludeStateExisting') }),
        t('threadConcludeResult2', { shineId: result.conclusion.shineId }),
        t('threadConcludeResult3'),
      ].join('\n');
    },
  });

  const offNewShine = ctx.tools.register({
    name: 'xinluo_thread_new_shine',
    description: 'Inside a Xinluo 进一言 conversation only: replace the original 照见 candidate with a genuinely new 照见 (a tension between at least two already-sealed 心印). The old candidate closes; the new one carries parentId. Duplicate/no-op cases create nothing. Never seals or edits records.',
    guidance: {
      order: 'MCP_SERVERS',
      text: t('threadNewShineGuidance'),
      retirement: t('threadNewShineRetirement'),
    },
    parameters: {
      type: 'object',
      properties: {
        parentId: { type: 'string', description: t('paramParentId') },
        title: { type: 'string', description: t('paramNewTitle') },
        recordIds: { type: 'array', items: { type: 'string' }, description: t('paramRecordIds') },
        note: { type: 'string', description: t('paramNote') },
      },
      required: ['parentId', 'title', 'recordIds'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      const threadSessionId = exec?.agent?.id ?? exec?.sessionId ?? '';
      const result = await proposeNewShine({ ...(args || {}), ...(threadSessionId ? { threadSessionId } : {}) });
      if (!result.candidate) {
        const why = result.skipped === 'existing-collision'
          ? t('skipExistingYearring')
          : result.skipped === 'dismissed'
            ? t('skipDismissed')
            : result.skipped === 'existing-conclusion'
              ? t('skipExistingConclusion')
              : t('skipGeneric');
        return t('threadNoNewLine', { why, parentId: args?.parentId });
      }
      const candidate = result.candidate;
      if (result.created) {
        return [
          t('threadNewCandidateLine', { id: candidate.id, closedParentId: result.closedParentId }),
          t('threadNewCandidateNote', { parentId: candidate.parentId }),
        ].join('\n');
      }
      if (result.closedParentId) {
        return t('threadMergedLine', { id: candidate.id, closedParentId: result.closedParentId });
      }
      return t('threadReusedLine', { id: candidate.id });
    },
  });

  return () => {
    if (typeof offLink === 'function') offLink();
    if (typeof offConclude === 'function') offConclude();
    if (typeof offNewShine === 'function') offNewShine();
  };
}
