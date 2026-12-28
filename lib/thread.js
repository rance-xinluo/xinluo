import { linkShineThread, proposeConclusion, proposeNewShine } from './store.js';

const NEW_RECORD_SCHEMA = {
  type: 'object',
  properties: {
    taste: { type: 'string', description: '心印（≤28 字）' },
    domain: { type: 'string', description: '境（≤24 字）' },
    objects: { type: 'array', items: { type: 'string' } },
    decision: { type: 'string', description: '定见（≤220 字）' },
    alternatives: { type: 'array', items: { type: 'string' } },
  },
    required: ['taste', 'domain', 'objects', 'decision'],
  additionalProperties: false,
};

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
      text: '在从「心络 · 进一言」种子消息开始的会话里，第一步调用 xinluo_thread_link（shineId 用种子里的候选 id）把会话挂回照见；候选已结案或不存在时说明一声继续即可。',
      retirement: '心络的会话挂接工具当前不可用。',
    },
    parameters: {
      type: 'object',
      properties: {
        shineId: { type: 'string', description: '照见候选 id（进一言种子消息里给出）。' },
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
      if (!threadSessionId) throw new Error('无法确定当前进一言会话 id。');
      const result = await linkShineThread(args?.shineId, threadSessionId);
      return `已把会话 ${threadSessionId} 挂到照见候选 ${result.candidate.id}（题：${result.candidate.title || '未命名'}）。现在可以开始进一言讨论。`;
    },
  });

  const offConclude = ctx.tools.register({
    name: 'xinluo_thread_conclude',
    description: 'Inside a Xinluo 进一言 conversation only: submit the conclusion you reached as a conclusion candidate. It closes the original 照见 and waits for the user to settle it in Xinluo. Kinds: pick-a / pick-b (取正论 / 取反论, recordIds order from the 照见), qualify, new (supply a complete newRecord), dissolve. Never seals records itself.',
    guidance: {
      order: 'MCP_SERVERS',
      text: '在「心络 · 进一言」会话里，讨论到明确结论才调用 xinluo_thread_conclude 提交结论候选（kind 与 newRecord 见工具说明）；请用户到心络右栏落定或退回重议，不要宣布已定，也不自行落印。',
      retirement: '心络的结论提案工具当前不可用；不要输出 xinluo_thread_conclude 调用。',
    },
    parameters: {
      type: 'object',
      properties: {
        shineId: { type: 'string', description: '照见候选 id（进一言种子消息里给出）。' },
        kind: { type: 'string', enum: ['pick-a', 'pick-b', 'qualify', 'new', 'dissolve'] },
        summary: { type: 'string', description: '结论与理由，给用户看。' },
        title: { type: 'string', description: '可选：结论标题。' },
        newRecord: NEW_RECORD_SCHEMA,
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
        `结论候选：${result.conclusion.id}（${result.created ? '新建' : '已存在'}）`,
        `原照见 ${result.conclusion.shineId} 已结案，不再占用候选位。`,
        '这是提案：还需要用户在「心络」右栏的结论候选里点「落定」才算数；请把结论标题与理由告诉用户并请其落定，不要宣布已经定了。',
      ].join('\n');
    },
  });

  const offNewShine = ctx.tools.register({
    name: 'xinluo_thread_new_shine',
    description: 'Inside a Xinluo 进一言 conversation only: replace the original 照见 candidate with a genuinely new 照见 (a tension between at least two already-sealed 心印). The old candidate closes; the new one carries parentId. Duplicate/no-op cases create nothing. Never seals or edits records.',
    guidance: {
      order: 'MCP_SERVERS',
      text: '在「心络 · 进一言」会话里，只有出现真正的新相左才调用 xinluo_thread_new_shine（parentId 指向原照见，recordIds 至少两枚已落印心印，可先用 xinluo_recall 查 id）；没有新题不要造，也不要反复换皮出题。',
      retirement: '心络的新照见提案工具当前不可用。',
    },
    parameters: {
      type: 'object',
      properties: {
        parentId: { type: 'string', description: '原照见候选 id（进一言种子消息里给出）。' },
        title: { type: 'string', description: '新照见的一句题（≤100 字）。' },
        recordIds: { type: 'array', items: { type: 'string' }, description: '至少两枚已落印心印的 id。' },
        note: { type: 'string', description: '可选：新争点的说明。' },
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
          ? '这组心印已经有年轮'
          : result.skipped === 'dismissed'
            ? '这组心印已被你解除过（冷却期内）'
            : result.skipped === 'existing-conclusion'
              ? '这组心印已有待落定或已落定的结论'
              : '这组心印暂时不能重提';
        return `没有新建：${why}，不重复造候选。原照见 ${args?.parentId} 仍保持活动。`;
      }
      const candidate = result.candidate;
      if (result.created) {
        return [
          `新照见候选：${candidate.id}（已接替原照见 ${result.closedParentId}）`,
          `新候选带 parentId=${candidate.parentId}。它仍只是候选，要等用户在「心络」右栏点「正论」或「反论」取一边，才会落成年轮。`,
        ].join('\n');
      }
      if (result.closedParentId) {
        return `没有新建：已有同组照见候选 ${candidate.id}，原照见 ${result.closedParentId} 已结案；本次合并来源已记入 mergedFrom / lineage。它仍只是候选，要等用户取正论或反论。`;
      }
      return `没有新建：沿用原照见候选 ${candidate.id}。它仍是候选，要等用户取正论或反论。`;
    },
  });

  return () => {
    if (typeof offLink === 'function') offLink();
    if (typeof offConclude === 'function') offConclude();
    if (typeof offNewShine === 'function') offNewShine();
  };
}
