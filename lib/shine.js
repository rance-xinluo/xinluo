import { createHash } from 'node:crypto';
import {
  activeDismissedShines, addShineCandidate, isSealedRecord, markShineScan, proposeConclusion, readSettings, readStore,
} from './store.js';
import { collectChunkText, createAuxiliaryTask } from './capture.js';
import { escapePromptData } from './prompt.js';
import { t } from './i18n.js';

export const SHINE_PURPOSE = 'xinluo.shine';
export const REJUDGE_PURPOSE = 'xinluo.rejudge';
export const DEFAULT_SHINE_TIMEOUT_MS = 60000;
export const DEFAULT_REJUDGE_TIMEOUT_MS = 60000;
const MAX_SCAN_RECORDS = 80;
const MAX_PARSED_SHINES = 32;

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

export function shineRules() {
  return t('shineRules');
}

export function buildShineScanPrompt(records = [], existing = []) {
  const sealed = (Array.isArray(records) ? records : []).filter(isSealedRecord);
  const hearts = sealed.map(record => `- ${escapePromptData(record.id)} | ${t('labelHeart')}${escapePromptData((record.taste || [])[0] || record.title || '')}`
    + `${record.project ? ` | ${t('labelProject')}${escapePromptData(record.project)}` : ''} | ${t('labelDomain')}${escapePromptData(record.domain || '')}`
    + ` | ${t('labelObjects')}${escapePromptData((record.objects || []).join('、')) || t('valueNone')}`
    + ` | ${t('labelDecision')}${escapePromptData(clip(record.decision || '', 260))}`
    + ` | ${t('labelAlternatives')}${escapePromptData((record.alternatives || []).join('、')) || t('valueNone')}`).join('\n');
  const existingLines = (Array.isArray(existing) ? existing : [])
    .map(item => item && typeof item === 'object' ? item : null)
    .filter(Boolean)
    .map(item => `- ${escapePromptData(clip(item.title || '', 80))}（${escapePromptData((Array.isArray(item.recordIds) ? item.recordIds : []).join('、'))}）`)
    .join('\n');
  const close = tag => tag.replace('<', '</');
  const block = (openTag, body) => `${openTag}\n${body}\n${close(openTag)}`;
  return `${shineRules()}\n\n`
    + `${block(t('tagSealedHearts'), hearts || t('valueFewHearts'))}\n\n`
    + `${block(t('tagExistingShines'), existingLines || t('valueEmpty'))}`;
}

function uniqueIds(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean))];
}

/**
 * Parse every structurally valid 照见 proposal. Whether its ids exist in the
 * sealed archive is checked by the caller before the best two are chosen.
 */
export function parseShineScan(rawText) {
  let text = String(rawText || '').trim();
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last <= first) return { items: [], invalid: 0, error: 'no-json' };
  let parsed;
  try {
    parsed = JSON.parse(text.slice(first, last + 1));
  } catch (error) {
    return { items: [], invalid: 0, error: 'bad-json' };
  }
  let raw;
  if (Array.isArray(parsed)) raw = parsed;
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) raw = parsed.items;
  else return { items: [], invalid: 0, error: 'bad-shape' };
  const items = [];
  let invalid = 0;
  for (const item of raw.slice(0, MAX_PARSED_SHINES)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid += 1;
      continue;
    }
    const title = typeof item.title === 'string' ? clip(item.title.trim(), 100) : '';
    const recordIds = uniqueIds(item.recordIds);
    const note = typeof item.note === 'string' ? clip(item.note.trim(), 400) : '';
    if (!title || recordIds.length !== 2) {
      invalid += 1;
      continue;
    }
    items.push({ title, recordIds, note });
  }
  return { items, invalid };
}

/** Snapshot of the sealed archive; a scan is skipped until a heart is sealed or removed. */
export function shineSignature(records = []) {
  const ids = (Array.isArray(records) ? records : [])
    .filter(isSealedRecord)
    .map(record => record.id)
    .sort();
  return createHash('sha1').update(ids.join('\u0000')).digest('hex');
}

function currentSelection(ctx) {
  try {
    const selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.();
    if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model };
  } catch (error) {
    // fall through: no primary selection
  }
  return null;
}

/**
 * Scan the user's already-sealed hearts with one auxiliary model call and queue
 * any genuine 照见 candidates. This never seals a heart and never creates a
 * yearring: every proposal still waits for the user to pick 正论 or 反论 in the right panel.
 */
export async function runShineScan(ctx, options = {}) {
  const home = options.home;
  const state = await readStore(home);
  const sealed = state.records.filter(isSealedRecord);
  if (sealed.length < 2) return { scanned: false, skipped: 'too-few-hearts', created: 0 };
  const signature = shineSignature(state.records);
  const settings = await readSettings(home);
  if (!settings.autoCandidates) {
    return { scanned: false, skipped: 'auto-off', created: 0 };
  }
  if (options.force !== true && settings.shineScanSignature === signature) {
    return { scanned: false, skipped: 'unchanged', created: 0, signature };
  }
  const llm = ctx?.get?.('llm');
  if (!llm || (typeof llm.stream !== 'function' && typeof llm.prepareCall !== 'function')) {
    return { scanned: false, skipped: 'no-llm', created: 0 };
  }
  let primary = currentSelection(ctx);
  let configure;
  if (options.taskHandle) {
    try {
      const selection = await options.taskHandle.resolve(primary, options.signal);
      if (selection?.route?.provider && selection?.route?.model) {
        primary = selection.route;
        configure = selection.configure;
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      console.warn('[xinluo] shine auxiliary route failed, using the primary model:', error?.message ?? error);
    }
  }
  if (!primary?.provider || !primary?.model) {
    return { scanned: false, skipped: 'no-model', created: 0 };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_SHINE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`xinluo shine scan timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let text;
  let finish;
  try {
    if (signal.aborted) signal.throwIfAborted();
    const recent = sealed
      .slice()
      .sort((left, right) => String(left.createdAt || '').localeCompare(String(right.createdAt || '')))
      .slice(-MAX_SCAN_RECORDS);
    const conclusions = (Array.isArray(state.conclusions) ? state.conclusions : [])
      .filter(item => item?.kind !== 'dissolve');
    const pendingConclusions = Array.isArray(state.conclusionCandidates) ? state.conclusionCandidates : [];
    const existing = [
      ...(Array.isArray(state.collisions) ? state.collisions : []),
      ...(Array.isArray(state.shineCandidates) ? state.shineCandidates : []),
      ...activeDismissedShines(state).slice(-40),
      ...conclusions,
      ...pendingConclusions,
    ];
    const prompt = buildShineScanPrompt(recent, existing);
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
    let stream;
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall({ ...primary, maxTokens: 1200 }, signal, configure);
      stream = prepared.stream({
        ...prepared.config,
        messages,
        purpose: SHINE_PURPOSE,
        signal,
      });
    } else {
      stream = llm.stream({
        ...primary,
        messages,
        maxTokens: 1200,
        purpose: SHINE_PURPOSE,
        signal,
      });
    }
    const collected = await collectChunkText(stream, signal);
    text = collected.text;
    finish = collected.finish;
    signal.throwIfAborted();
  } catch (error) {
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!text.trim()) {
    console.warn('[xinluo] shine scan returned no text', finish?.reason?.kind ?? '');
    return { scanned: false, skipped: 'empty-response', created: 0, signature };
  }
  const parsed = parseShineScan(text);
  const byId = new Map(sealed.map(record => [record.id, record]));
  if (parsed.error) {
    console.warn('[xinluo] shine scan returned unparseable text:', parsed.error);
    return { scanned: false, skipped: 'unparseable', created: 0, signature };
  }
  const validItems = parsed.items.filter(item => item.recordIds.every(id => byId.has(id)));
  if (validItems.length === 0 && (parsed.items.length > 0 || parsed.invalid > 0)) {
    console.warn('[xinluo] shine scan had no proposals with valid sealed ids');
    return { scanned: false, skipped: 'no-valid-proposals', created: 0, signature };
  }
  const pairKey = ids => [...new Set(ids)].sort().join('\u0000');
  const knownPairs = new Set([
    ...(Array.isArray(state.collisions) ? state.collisions : []),
    ...(Array.isArray(state.shineCandidates) ? state.shineCandidates : []),
    ...activeDismissedShines(state),
    ...(Array.isArray(state.conclusions) ? state.conclusions.filter(item => item?.kind !== 'dissolve') : []),
    ...(Array.isArray(state.conclusionCandidates) ? state.conclusionCandidates : []),
  ].filter(item => Array.isArray(item?.recordIds)).map(item => pairKey(item.recordIds)));
  const freshItems = [];
  const seenPairs = new Set();
  for (const item of validItems) {
    const key = pairKey(item.recordIds);
    if (knownPairs.has(key) || seenPairs.has(key)) continue;
    seenPairs.add(key);
    freshItems.push(item);
  }
  const selected = freshItems.slice(0, 2);
  let created = 0;
  let skipped = (parsed.items.length - selected.length) + parsed.invalid;
  for (const item of selected) {
    try {
      const result = await addShineCandidate({
        title: item.title,
        recordIds: item.recordIds,
        note: item.note,
      }, home);
      if (result.created) created += 1;
      else skipped += 1;
    } catch (error) {
      skipped += 1;
      console.warn('[xinluo] shine candidate skipped:', error?.message ?? error);
    }
  }
  await markShineScan(signature, home);
  return {
    scanned: true,
    created,
    skipped,
    items: selected.length,
    proposals: freshItems.length,
    signature,
  };
}

const scanners = new WeakMap();

/**
 * Attach the automatic 照见 scanner. A debounced scan runs after a heart is
 * sealed and once at activation when the sealed archive has changed since the
 * last scan. Returns a disposer.
 */
export function installShineScanner(ctx, options = {}) {
  const home = options.home;
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : 1500;
  const startupDelayMs = Number.isFinite(options.startupDelayMs) && options.startupDelayMs >= 0
    ? options.startupDelayMs : 2500;
  const lifetime = new AbortController();
  let taskHandle = null;
  try {
    taskHandle = createAuxiliaryTask(ctx, {
      id: SHINE_PURPOSE,
      label: { en: 'Xinluo shine scan', zh: '心络照见扫描' },
    });
  } catch (error) {
    taskHandle = null;
  }
  let timer = null;
  let running = false;
  let pending = false;

  async function run() {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      await runShineScan(ctx, {
        home,
        taskHandle,
        signal: lifetime.signal,
      });
    } catch (error) {
      if (!lifetime.signal.aborted) {
        console.warn('[xinluo] shine scan failed:', error?.message ?? error);
      }
    } finally {
      running = false;
      if (pending && !lifetime.signal.aborted) {
        pending = false;
        schedule(debounceMs);
      }
    }
  }

  function schedule(delayMs = debounceMs) {
    if (lifetime.signal.aborted) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, Math.max(0, delayMs));
    timer.unref?.();
  }

  const scanner = {
    schedule,
    runNow: async () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await run();
    },
    dispose: () => {
      lifetime.abort();
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
  scanners.set(ctx, scanner);
  if (options.autoStart !== false) schedule(startupDelayMs);
  return () => {
    scanner.dispose();
    if (scanners.get(ctx) === scanner) scanners.delete(ctx);
  };
}

/** Nudge the installed scanner after a heart becomes sealed. */
export function requestShineScan(ctx, delayMs) {
  const scanner = scanners.get(ctx);
  if (!scanner) return false;
  scanner.schedule(delayMs);
  return true;
}

const REJUDGE_KINDS = new Set(['pick-a', 'pick-b', 'qualify', 'new', 'dissolve']);

export function shineRejudgeRules() {
  return t('shineRejudgeRules');
}

export function shineJudgeRules() {
  return t('shineJudgeRules');
}

function heartBlock(record, side) {
  return [
    `${side}（${escapePromptData(record.id)}）`,
    `${t('labelHeart')}${escapePromptData((record.taste || [])[0] || record.title || '')}`,
    `${t('labelDomain')}${escapePromptData(record.domain || t('valueNone'))}`,
    ...(record.project ? [`${t('labelProject')}${escapePromptData(record.project)}`] : []),
    `${t('labelObjects')}${escapePromptData((record.objects || []).join('、')) || t('valueNone')}`,
    `${t('labelDecision')}${escapePromptData(clip(record.decision || '', 600))}`,
    `${t('labelAlternatives')}${escapePromptData((record.alternatives || []).join('、')) || t('valueNone')}`,
  ].join('\n');
}

export function buildShineRejudgePrompt(candidate, records = [], options = {}) {
  const byId = new Map((Array.isArray(records) ? records : []).map(record => [record.id, record]));
  const ids = Array.isArray(candidate?.recordIds) ? candidate.recordIds : [];
  const hearts = ids.slice(0, 2).map((id, index) => {
    const record = byId.get(id);
    return record
      ? heartBlock(record, index === 0 ? t('sideFor') : t('sideAgainst'))
      : t('heartMissingLine', { side: index === 0 ? t('sideFor') : t('sideAgainst'), id: escapePromptData(id) });
  }).join('\n\n');
  const rules = options.blind ? shineJudgeRules() : shineRejudgeRules();
  const closing = options.blind
    ? t('rejudgeClosingBlind')
    : t('rejudgeClosingPlain');
  const opinionBlock = options.blind ? '' : `

${t('tagUserOpinion')}
${escapePromptData(clip(candidate?.userOpinion || '', 600))}
</${t('tagUserOpinion').slice(1)}>
`;
  return `${rules}

${t('tagShine')}
${t('shineTitleLabel')}${escapePromptData(clip(candidate?.title || '', 120))}
${t('aiInitialVerdict')}${escapePromptData(clip(candidate?.note || t('valueNone'), 600))}

${hearts}
</${t('tagShine').slice(1)}>${opinionBlock}

${closing}`;
}

export function parseShineRejudge(rawText) {
  let text = String(rawText || '').trim();
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first < 0 || last <= first) return { verdict: null, error: 'no-json' };
  let parsed;
  try {
    parsed = JSON.parse(text.slice(first, last + 1));
  } catch (error) {
    return { verdict: null, error: 'bad-json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { verdict: null, error: 'bad-shape' };
  }
  if (!REJUDGE_KINDS.has(parsed.kind)) return { verdict: null, error: 'bad-kind' };
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 1200) : '';
  if (!summary) return { verdict: null, error: 'no-summary' };
  const title = typeof parsed.title === 'string' && parsed.title.trim()
    ? parsed.title.trim().slice(0, 120)
    : '';
  const newRecord = parsed.kind === 'new' && parsed.newRecord
    && typeof parsed.newRecord === 'object' && !Array.isArray(parsed.newRecord)
    ? parsed.newRecord
    : undefined;
  if (parsed.kind === 'new' && !newRecord) return { verdict: null, error: 'no-new-record' };
  if (parsed.kind === 'new') {
    const textField = value => typeof value === 'string' && value.trim();
    const objects = Array.isArray(newRecord.objects) ? newRecord.objects.filter(textField) : [];
    if (!textField(newRecord.taste) || !textField(newRecord.domain)
      || !textField(newRecord.decision) || !objects.length) {
      return { verdict: null, error: 'bad-new-record' };
    }
  }
  return {
    verdict: {
      kind: parsed.kind,
      summary,
      ...(title ? { title } : {}),
      ...(newRecord ? { newRecord } : {}),
    },
  };
}

/**
 * Re-judge one 照见 after the user wrote a new opinion. One model call, then a
 * conclusion candidate (never a direct write to the hearts); the user settles
 * it in the right panel.
 */
export async function runShineRejudge(ctx, candidateId, options = {}) {
  const home = options.home;
  const blind = options.blind === true;
  const state = await readStore(home);
  const candidate = (Array.isArray(state.shineCandidates) ? state.shineCandidates : [])
    .find(item => item.id === candidateId);
  if (!candidate) throw new Error(t('errShineGone'));
  const opinion = typeof candidate.userOpinion === 'string' ? candidate.userOpinion.trim() : '';
  if (!blind && !opinion) throw new Error(t('errNoOpinion'));
  if (!Array.isArray(candidate.recordIds) || candidate.recordIds.length !== 2) {
    throw new Error(t('errNotPair'));
  }
  const pair = candidate.recordIds.map(id => state.records.find(record => record.id === id));
  if (pair.some(record => !record || !isSealedRecord(record))) {
    throw new Error(t('errPairChanged'));
  }
  const llm = ctx?.get?.('llm');
  if (!llm || (typeof llm.stream !== 'function' && typeof llm.prepareCall !== 'function')) {
    throw new Error(t('errNoModel'));
  }
  let primary = currentSelection(ctx);
  let configure;
  if (options.taskHandle) {
    try {
      const selection = await options.taskHandle.resolve(primary, options.signal);
      if (selection?.route?.provider && selection?.route?.model) {
        primary = selection.route;
        configure = selection.configure;
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      console.warn('[xinluo] rejudge auxiliary route failed, using the primary model:', error?.message ?? error);
    }
  }
  if (!primary?.provider || !primary?.model) {
    throw new Error(t('errNoSelectedModel'));
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_REJUDGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`xinluo rejudge timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let text;
  try {
    if (signal.aborted) signal.throwIfAborted();
    const prompt = buildShineRejudgePrompt(candidate, pair, { blind });
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
    let stream;
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall({ ...primary, maxTokens: 900 }, signal, configure);
      stream = prepared.stream({
        ...prepared.config,
        messages,
        purpose: REJUDGE_PURPOSE,
        signal,
      });
    } else {
      stream = llm.stream({
        ...primary,
        messages,
        maxTokens: 900,
        purpose: REJUDGE_PURPOSE,
        signal,
      });
    }
    const collected = await collectChunkText(stream, signal);
    text = collected.text;
    signal.throwIfAborted();
  } finally {
    clearTimeout(timer);
  }
  if (!text.trim()) throw new Error(t('errEmptyRejudge'));
  const parsed = parseShineRejudge(text);
  if (parsed.error) {
    console.warn('[xinluo] shine rejudge returned unparseable text:', parsed.error);
    throw new Error(t('errUnparseableRejudge'));
  }
  const still = await readStore(home);
  const live = (Array.isArray(still.shineCandidates) ? still.shineCandidates : [])
    .find(item => item.id === candidateId);
  if (!live) throw new Error(t('errShineGone'));
  const liveOpinion = typeof live.userOpinion === 'string' ? live.userOpinion.trim() : '';
  if (liveOpinion !== opinion) {
    throw new Error(t('errOpinionChanged'));
  }
  const result = await proposeConclusion({
    shineId: candidateId,
    kind: parsed.verdict.kind,
    ...(parsed.verdict.title ? { title: parsed.verdict.title } : {}),
    summary: parsed.verdict.summary,
    ...(parsed.verdict.newRecord ? { newRecord: parsed.verdict.newRecord } : {}),
    source: 'rejudge',
  }, home);
  return {
    rejudged: true,
    conclusion: result.conclusion,
    created: result.created,
    state: result.state,
  };
}
