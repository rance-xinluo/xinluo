import fsSync from 'node:fs';
import {
  MEMORY_STRICTNESS_KEYS, dshHome, isSealedRecord, readSettingsSync, resolveSettingsFile, resolveStoreFile,
} from './store.js';

/**
 * Taste memory, layer one: a small always-on digest of sealed heart-print titles
 * and explicit rejections. Details (decision, alternatives, provenance, retired
 * history) stay in the ledger and are fetched on demand through xinluo_recall.
 */
export const TASTE_MEMORY_SECTION = 'xinluo:taste-memory';
export const TASTE_MEMORY_ORDER = 3200;
const SEALED_LIMIT = 12;
const REJECTED_LIMIT = 12;
const SEALED_TITLE_BUDGET = 640;
const REJECTED_TITLE_BUDGET = 360;
const MAX_TITLE_CHARS = 48;

export function normalizeMemoryStrictness(value) {
  return MEMORY_STRICTNESS_KEYS.includes(value) ? value : 'standard';
}

const USAGE_BY_STRICTNESS = {
  wide: '用法（且听 · 宽）：任务涉及相关取舍、方案、推荐或评价时，先按这些心印与未取办；若你判断当前任务另有更妥的选择，可以偏离，但必须在答复里说明理由、点明与哪一枚心印或未取相左，再按当前任务办；不得默默偏离。只在相关时依据；用到时点明依据的是哪一枚心印或未取（题名即可），不要复述或整份罗列清单；与用户此刻的话相左时先照面，再按当前的话办。',
  standard: '用法（记取 · 中）：任务涉及相关取舍、方案、推荐或评价时，先按这些心印与未取办；只在相关时依据，用到时点明依据的是哪一枚心印或未取（题名即可），不要复述或整份罗列清单。若与用户此刻的话、当前任务证据或你的判断相左，先明确点出相左的那一枚心印或未取，说明冲在哪里，再由用户当下决定；无理由不得偏离。',
  strict: '用法（莫违 · 严）：任务涉及相关取舍、方案、推荐或评价时，一律先按这些心印与未取办；任何偏离——即使你认为有理由——都必须先停下，明确点出与哪一枚心印或未取相左、冲在哪里，等用户此刻明确同意后再偏离；若用户此刻的话本身就要偏离，先把相左摆在明处，再照当前的话办。只在相关时依据；用到时点明依据的是哪一枚心印或未取（题名即可），不要复述或整份罗列清单。',
};

function clipLine(value, max = MAX_TITLE_CHARS) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function titleOf(record) {
  const taste = Array.isArray(record?.taste) ? record.taste[0] : record?.taste;
  return clipLine(taste || record?.title || '');
}

function recurrenceCount(record) {
  return 1 + (Array.isArray(record?.recurrences) ? record.recurrences.length : 0);
}

function createdAt(record) {
  return String(record?.createdAt ?? '');
}

function pickLines(items, budget, limit) {
  const chosen = [];
  let used = 0;
  for (const item of items) {
    if (chosen.length >= limit) break;
    const line = `- ${item.title}`;
    const cost = line.length + (chosen.length ? 1 : 0);
    if (used + cost > budget) break;
    chosen.push(item);
    used += cost;
  }
  return { chosen, included: chosen.length, omitted: items.length - chosen.length };
}

/**
 * Build the always-on taste memory text from a store snapshot.
 * Pure and synchronous; returns '' when there is nothing sealed to remember.
 */
export function buildTasteMemoryDigest(state, options = {}) {
  const records = Array.isArray(state?.records) ? state.records : [];
  const strictness = normalizeMemoryStrictness(options.strictness);
  const sealedBudget = Number.isFinite(options.sealedBudget) && options.sealedBudget >= 0
    ? options.sealedBudget
    : SEALED_TITLE_BUDGET;
  const rejectedBudget = Number.isFinite(options.rejectedBudget) && options.rejectedBudget >= 0
    ? options.rejectedBudget
    : REJECTED_TITLE_BUDGET;
  const sealedLimit = Number.isInteger(options.sealedLimit) && options.sealedLimit >= 0
    ? options.sealedLimit
    : SEALED_LIMIT;
  const rejectedLimit = Number.isInteger(options.rejectedLimit) && options.rejectedLimit >= 0
    ? options.rejectedLimit
    : REJECTED_LIMIT;
  const sealed = records
    .filter(record => isSealedRecord(record))
    .map(record => ({ title: titleOf(record), record }))
    .filter(item => item.title)
    .sort((left, right) => recurrenceCount(right.record) - recurrenceCount(left.record)
      || createdAt(right.record).localeCompare(createdAt(left.record)));
  const rejected = records
    .filter(record => record && record.status === '用户否决')
    .map(record => ({ title: titleOf(record), record }))
    .filter(item => item.title)
    .sort((left, right) => createdAt(right.record).localeCompare(createdAt(left.record)));
  const sealedPicked = pickLines(sealed, sealedBudget, sealedLimit);
  const rejectedPicked = pickLines(rejected, rejectedBudget, rejectedLimit);
  if (!sealedPicked.included && !rejectedPicked.included) return '';
  // Display newest first so the precedence "新落印 > 旧心印" is easy to follow.
  const sealedDisplay = sealedPicked.chosen.slice()
    .sort((left, right) => createdAt(right.record).localeCompare(createdAt(left.record)));
  const rejectedDisplay = rejectedPicked.chosen.slice()
    .sort((left, right) => createdAt(right.record).localeCompare(createdAt(left.record)));

  const lines = [
    '<心络 · 品味记忆>',
    '以下是用户亲手落印的取舍，是对你判断与行动的约束，不是可选资料或背景知识，也不是你的通用偏好。',
    '效力：用户此刻的话 > 新落印 > 旧心印 > 模型通则；当前的话只在明确相左时优先，且必须先照面，不得静默绕过。',
    USAGE_BY_STRICTNESS[strictness],
    '未取是用户明确否决：不要当成偏好，也不要由你主动推荐或重提同类取舍。',
    '若用户自己重新提起、或当前任务明确需要比较，仍可照常讨论或执行，也可如实指出它曾被未取；以用户此刻的话为准。',
    '只有需要定见原文、别枝、出处或年轮时才调用 xinluo_recall 按事查：一次事由只查一次，不泛览、不反复换词试；常驻只列摘要，没列出的不等于没有。退场心印的定见与别枝不单独召回；已落定结论的摘要可能提及退场心印的题名。',
  ];
  if (sealedPicked.included) {
    lines.push('');
    lines.push(`已落印心印（共 ${sealed.length} 枚${sealedPicked.omitted ? `；常驻仅列 ${sealedPicked.included} 枚，另 ${sealedPicked.omitted} 枚需按事召回` : ''}）：`);
    lines.push(...sealedDisplay.map(item => `- ${item.title}`));
  }
  if (rejectedPicked.included) {
    lines.push('');
    lines.push(`未取（明确否决，共 ${rejected.length} 条${rejectedPicked.omitted ? `；常驻仅列 ${rejectedPicked.included} 条，另 ${rejectedPicked.omitted} 条需按事召回` : ''}）：`);
    lines.push(...rejectedDisplay.map(item => `- ${item.title}`));
  }
  lines.push('</心络 · 品味记忆>');
  return lines.join('\n');
}

const digestCache = new Map();
const warned = new Set();

function warnOnce(key, error) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn('[xinluo] taste memory unavailable:', error?.message ?? error);
}

/**
 * Synchronous digest read for the system-prompt section callback. Stats the
 * store file on each call and only re-reads when its mtime or size changed.
 */
export function readTasteMemoryDigest(home = dshHome()) {
  const file = resolveStoreFile(home);
  try {
    const stat = fsSync.statSync(file);
    const settingsFile = resolveSettingsFile(home);
    let settingsMtimeMs = -1;
    let settingsSize = -1;
    try {
      const settingsStat = fsSync.statSync(settingsFile);
      settingsMtimeMs = settingsStat.mtimeMs;
      settingsSize = settingsStat.size;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const cached = digestCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
      && cached.settingsMtimeMs === settingsMtimeMs && cached.settingsSize === settingsSize) return cached.digest;
    let strictness = 'standard';
    try {
      strictness = normalizeMemoryStrictness(readSettingsSync(home).memoryStrictness);
    } catch (error) {
      strictness = 'standard';
    }
    const state = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    const digest = buildTasteMemoryDigest(state, { strictness });
    digestCache.set(file, {
      mtimeMs: stat.mtimeMs, size: stat.size, settingsMtimeMs, settingsSize, digest,
    });
    return digest;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      digestCache.delete(file);
      return '';
    }
    warnOnce(`${file}:${error?.code || error?.message}`, error);
    const cached = digestCache.get(file);
    return cached ? cached.digest : '';
  }
}

/** Test helper: drop cached digests so the next read re-reads the store. */
export function clearTasteMemoryCache() {
  digestCache.clear();
  warned.clear();
}

/**
 * Register the taste memory as a system-prompt section. DSH re-evaluates the
 * text callback for each assembly, so a newly sealed heart-print reaches the
 * next model step without restarting the plugin. Optional service: older DSH
 * builds without systemPrompt simply get no always-on layer.
 */
export function installTasteMemorySection(ctx, options = {}) {
  let systemPrompt;
  try {
    systemPrompt = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : ctx?.systemPrompt;
  } catch (error) {
    systemPrompt = undefined;
  }
  if (!systemPrompt || typeof systemPrompt.section !== 'function') return () => {};
  const home = options.home;
  try {
    const dispose = systemPrompt.section({
      name: TASTE_MEMORY_SECTION,
      order: Number.isFinite(options.order) ? options.order : TASTE_MEMORY_ORDER,
      interpolate: false,
      text: () => readTasteMemoryDigest(home),
      retirement: '心络的常驻品味记忆已停用；已落印的取舍不再自动带入，需要时用 xinluo_recall 查。',
    });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch (error) {
    console.warn('[xinluo] taste memory section unavailable:', error?.message ?? error);
    return () => {};
  }
}
