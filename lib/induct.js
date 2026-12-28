import { collectChunkText } from './capture.js';
import { escapePromptData } from './prompt.js';

function textList(value) {
  if (Array.isArray(value)) return value.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,，、;；\n]/).map(item => item.trim()).filter(Boolean);
  return [];
}

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

function vocabularyText(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return list.map(entry => {
    const aliases = Array.isArray(entry.aliases) && entry.aliases.length
      ? `（别名：${escapePromptData(entry.aliases.join('、'))}）` : '';
    return `${escapePromptData(entry.name)}${aliases}`;
  }).join('、') || '（空）';
}

/** Data-only prompt: fold the new heart's 项目 / 境 / 物 into the existing vocabulary. */
export function buildInductionPrompt(state, draft) {
  const taxonomy = state?.taxonomy || {};
  const current = {
    project: typeof draft?.project === 'string' ? draft.project.trim() : '',
    domain: typeof draft?.domain === 'string' ? draft.domain.trim() : '',
    objects: textList(draft?.objects),
  };
  return `你是「心络」的归纳者。用户已经赋予你自动归纳的权利：请把这枚新心迹自动归到已有的项目、境、物。

<新心迹>
心印：${escapePromptData(clip(draft?.taste || '', 100))}
定见：${escapePromptData(clip(draft?.decision || '', 800))}
别枝：${escapePromptData(textList(draft?.alternatives).join('、')) || '（无）'}
已填的归属：项目：${escapePromptData(current.project) || '（空）'}；境：${escapePromptData(current.domain) || '（空）'}；物：${escapePromptData(current.objects.join('、')) || '（空）'}
</新心迹>

规则：
- 先看词表：同义、近义、更细或更泛的说法，自动归到最合适的已有规范名；不要为近义说法另造新词。
- 用户已填的项目 / 境 / 物优先；能对上已有项就用规范名。
- 词表里确实没有合适的，就提出新的短名；新词会直接被记入词表。
- 项目拿不准就留空；境必有；物 1-3 个，短而具体，不要写整句描述；不要把项目名当境，不要把一句描述当物。
- 只依据这段文字，不要编造；只输出 JSON，不要解释：
{"project":"...","domain":"...","objects":["..."]}

<项目词表>${vocabularyText(taxonomy.projects)}</项目词表>
<境词表>${vocabularyText(taxonomy.domains)}</境词表>
<物词表>${vocabularyText(taxonomy.objects)}</物词表>`;
}

export function parseInduction(rawText) {
  let text = String(rawText || '').trim();
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('AI 归纳的结果不是 JSON。');
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (inner) {
      throw new Error('AI 归纳的结果无法解析。');
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AI 归纳的结果格式不对。');
  }
  return parsed;
}

export function normalizeInduction(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const project = typeof source.project === 'string' ? source.project.trim().slice(0, 80) : '';
  const domain = typeof source.domain === 'string' ? source.domain.trim().slice(0, 80) : '';
  const objects = [...new Set(textList(source.objects).map(value => value.slice(0, 80)))].slice(0, 8);
  if (!domain) throw new Error('AI 归纳没有给出境。');
  if (!objects.length) throw new Error('AI 归纳没有给出物。');
  return { project, domain, objects };
}

/**
 * One data-only model call using the session's default model (lowest reasoning
 * effort when the runtime exposes an auxiliary slot). It returns a suggestion
 * only; the caller registers it and fills the editable fields.
 */
export async function runScopeInduction(ctx, state, draft, options = {}) {
  const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined;
  if (!llm || (typeof llm.stream !== 'function' && typeof llm.prepareCall !== 'function')) {
    throw new Error('当前没有可用的模型服务。');
  }
  let selection;
  try {
    selection = ctx.get('agentDefaultModel')?.currentSelection?.();
  } catch (error) {
    selection = null;
  }
  const provider = selection?.provider;
  const model = selection?.model;
  if (!provider || !model) {
    throw new Error('当前没有可用的模型路由；请先在这个会话里选一个模型。');
  }
  let configure;
  const taskHandle = options.taskHandle;
  if (taskHandle) {
    try {
      const resolved = await taskHandle.resolve({ provider, model }, options.signal);
      if (resolved?.route?.provider && resolved?.route?.model) {
        selection = resolved.route;
        configure = resolved.configure;
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      console.warn('[xinluo] induction auxiliary route failed, using the primary model:', error?.message ?? error);
    }
  }
  const route = selection;
  const externalSignal = options.signal;
  if (externalSignal?.aborted) throw externalSignal.reason ?? new Error('AI 归纳已取消。');
  const controller = new AbortController();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 60000;
  const timer = setTimeout(() => controller.abort(new Error('AI 归纳超时')), timeoutMs);
  timer.unref?.();
  const onExternalAbort = () => controller.abort(externalSignal.reason ?? new Error('AI 归纳已取消。'));
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    const messages = [{ role: 'user', content: [{ type: 'text', text: buildInductionPrompt(state, draft) }] }];
    let stream;
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall({ ...route, maxTokens: 1000 }, controller.signal, configure);
      stream = prepared.stream({
        ...prepared.config,
        messages,
        purpose: 'xinluo.induct',
        signal: controller.signal,
      });
    } else {
      stream = llm.stream({
        ...route,
        messages,
        maxTokens: 1000,
        purpose: 'xinluo.induct',
        signal: controller.signal,
      });
    }
    const { text, finish } = await collectChunkText(stream, controller.signal);
    if (!text.trim()) {
      const kind = finish?.reason?.kind || 'unknown';
      throw new Error(`模型没有返回归纳结果（${kind}）。`);
    }
    return normalizeInduction(parseInduction(text));
  } catch (error) {
    if (controller.signal.aborted) {
      if (externalSignal?.aborted) throw new Error('AI 归纳已取消。');
      throw new Error(`AI 归纳超时（${Math.round(timeoutMs / 1000)} 秒）。`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
