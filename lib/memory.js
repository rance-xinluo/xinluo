import fsSync from 'node:fs';
import {
  MEMORY_STRICTNESS_KEYS, dshHome, isSealedRecord, readSettingsSync, resolveSettingsFile, resolveStoreFile,
} from './store.js';
import { hostLanguage, t } from './i18n.js';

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

const USAGE_KEY_BY_STRICTNESS = {
  wide: 'memoryUsageWide',
  standard: 'memoryUsageStandard',
  strict: 'memoryUsageStrict',
};

function clipLine(value, max = MAX_TITLE_CHARS) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function titleOf(record) {
  // English host output uses the record's `en` display block when present;
  // the Chinese source stays as the fallback.
  const source = hostLanguage() === 'en' && record && typeof record === 'object' && record.en
    ? record.en
    : record;
  const taste = Array.isArray(source?.taste) ? source.taste[0] : source?.taste;
  return clipLine(taste || source?.title || '');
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
    t('memorySectionOpen'),
    t('memoryIntro'),
    t('memoryPrecedence'),
    t(USAGE_KEY_BY_STRICTNESS[strictness]),
    t('memoryRejectedRule'),
    t('memoryReopenRule'),
    t('memoryRecallHint'),
  ];
  if (sealedPicked.included) {
    lines.push('');
    lines.push(t('memorySealedHeader', {
      total: sealed.length,
      note: sealedPicked.omitted
        ? t('memorySealedNote', { included: sealedPicked.included, omitted: sealedPicked.omitted })
        : '',
    }));
    lines.push(...sealedDisplay.map(item => `- ${item.title}`));
  }
  if (rejectedPicked.included) {
    lines.push('');
    lines.push(t('memoryRejectedHeader', {
      total: rejected.length,
      note: rejectedPicked.omitted
        ? t('memoryRejectedNote', { included: rejectedPicked.included, omitted: rejectedPicked.omitted })
        : '',
    }));
    lines.push(...rejectedDisplay.map(item => `- ${item.title}`));
  }
  lines.push(t('memorySectionClose'));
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
      retirement: t('memoryRetirement'),
    });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch (error) {
    console.warn('[xinluo] taste memory section unavailable:', error?.message ?? error);
    return () => {};
  }
}
