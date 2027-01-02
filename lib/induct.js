import { collectChunkText } from './capture.js';
import { escapePromptData } from './prompt.js';
import { t } from './i18n.js';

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
      ? t('vocabAliases', { aliases: escapePromptData(entry.aliases.join('、')) }) : '';
    return `${escapePromptData(entry.name)}${aliases}`;
  }).join('、') || t('valueBlank');
}

/** Data-only prompt: fold the new heart's 项目 / 境 / 物 into the existing vocabulary. */
export function buildInductionPrompt(state, draft) {
  const taxonomy = state?.taxonomy || {};
  const current = {
    project: typeof draft?.project === 'string' ? draft.project.trim() : '',
    domain: typeof draft?.domain === 'string' ? draft.domain.trim() : '',
    objects: textList(draft?.objects),
  };
  const close = tag => tag.replace('<', '</');
  const vocabularyBlock = (tag, text) => `${tag}${text}${close(tag)}`;
  return `${t('inductRules')}

${t('tagNewTrace')}
${t('labelHeart')}${escapePromptData(clip(draft?.taste || '', 100))}
${t('labelDecision')}${escapePromptData(clip(draft?.decision || '', 800))}
${t('labelAlternatives')}${escapePromptData(textList(draft?.alternatives).join('、')) || t('valueNone')}
${t('inductFilledScope', {
    project: escapePromptData(current.project) || t('valueBlank'),
    domain: escapePromptData(current.domain) || t('valueBlank'),
    objects: escapePromptData(current.objects.join('、')) || t('valueBlank'),
  })}
${close(t('tagNewTrace'))}

${t('inductRulesBody')}

${vocabularyBlock(t('tagProjectVocab'), vocabularyText(taxonomy.projects))}
${vocabularyBlock(t('tagDomainVocab'), vocabularyText(taxonomy.domains))}
${vocabularyBlock(t('tagObjectVocab'), vocabularyText(taxonomy.objects))}`;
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
    if (start < 0 || end <= start) throw new Error(t('errInductNotJson'));
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch (inner) {
      throw new Error(t('errInductUnparseable'));
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(t('errInductBadShape'));
  }
  return parsed;
}

export function normalizeInduction(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const project = typeof source.project === 'string' ? source.project.trim().slice(0, 80) : '';
  const domain = typeof source.domain === 'string' ? source.domain.trim().slice(0, 80) : '';
  const objects = [...new Set(textList(source.objects).map(value => value.slice(0, 80)))].slice(0, 8);
  if (!domain) throw new Error(t('errInductNoDomain'));
  if (!objects.length) throw new Error(t('errInductNoObjects'));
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
    throw new Error(t('errNoLlmService'));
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
    throw new Error(t('errNoModelRoute'));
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
  if (externalSignal?.aborted) throw externalSignal.reason ?? new Error(t('errInductCancelled'));
  const controller = new AbortController();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 60000;
  const timer = setTimeout(() => controller.abort(new Error(t('errInductTimeout'))), timeoutMs);
  timer.unref?.();
  const onExternalAbort = () => controller.abort(externalSignal.reason ?? new Error(t('errInductCancelled')));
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
      throw new Error(t('errInductEmpty', { kind }));
    }
    return normalizeInduction(parseInduction(text));
  } catch (error) {
    if (controller.signal.aborted) {
      if (externalSignal?.aborted) throw new Error(t('errInductCancelled'));
      throw new Error(t('errInductTimeoutSec', { seconds: Math.round(timeoutMs / 1000) }));
    }
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
