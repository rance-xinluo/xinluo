import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalizeScope, normalizeTaxonomy, starterTaxonomy } from './scope.js';
import { t } from './i18n.js';

/** The only on-disk shape this MVP reads and writes. */
export const STORE_SCHEMA = 'xinluo-store/v0';
export const SETTINGS_SCHEMA = 'xinluo-settings/v0';
export const EDGE_TYPE_KEYS = Object.freeze(['collision', 'object', 'taste', 'source']);
export const RENDER_THEME_KEYS = Object.freeze([
  'plum', 'willow', 'lotus', 'maple',
  'plain', 'vivid', 'ink', 'ripple', 'board', 'stars', 'taiji',
]);
export const MEMORY_STRICTNESS_KEYS = Object.freeze(['wide', 'standard', 'strict']);
export const LANGUAGE_KEYS = Object.freeze(['auto', 'zh', 'en']);
export const SEALED_RECORD_STATUSES = Object.freeze(['用户拍板', '用户确认', '落印']);
export const CONCLUSION_KINDS = new Set(['pick-a', 'pick-b', 'qualify', 'new', 'dissolve']);
const KNOWN_RECORD_STATUSES = new Set([...SEALED_RECORD_STATUSES, '初拟', '用户否决', '持中', '退场']);

export function isSealedRecord(record) {
  return Boolean(record) && SEALED_RECORD_STATUSES.includes(record.status);
}

export class XinluoValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'XinluoValidationError';
  }
}

export class XinluoNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'XinluoNotFoundError';
  }
}

export function dshHome(env = process.env) {
  const value = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return value || path.join(os.homedir(), '.dsh');
}

export function resolveStoreDir(home = dshHome()) {
  return path.join(home, 'xinluo');
}

export function resolveStoreFile(home = dshHome()) {
  return path.join(resolveStoreDir(home), 'store.json');
}

export function resolveSettingsFile(home = dshHome()) {
  return path.join(resolveStoreDir(home), 'settings.json');
}

const STORE_WRITE_TIMEOUT_MS = 10_000;
/** A live writer renews its lease; tests may shorten the lease through the environment. */
const STORE_LOCK_STALE_MS = Math.max(50, Number(process.env.XINLUO_STORE_LOCK_STALE_MS) || 30_000);
const STORE_LOCK_HEARTBEAT_MS = Math.max(10, Math.min(5_000, Math.floor(STORE_LOCK_STALE_MS / 4)));
const STORE_BACKUP_RETENTION = 20;
const storeMutationQueues = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Cross-process write lease. The owner token fences release, and the heartbeat
 * keeps the lock fresh while a slow write is in progress. A lease is taken over
 * only when it has gone stale and its owner process is gone.
 */
export async function acquireStoreLease(home) {
  await fs.mkdir(resolveStoreDir(home), { recursive: true });
  const lockFile = path.join(resolveStoreDir(home), '.store-write.lock');
  const started = Date.now();
  const token = crypto.randomBytes(8).toString('hex');
  while (true) {
    try {
      const handle = await fs.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({
        pid: process.pid,
        token,
        startedAt: new Date().toISOString(),
      }));
      const heartbeat = setInterval(() => {
        const now = new Date();
        fs.utimes(lockFile, now, now).catch(() => {});
      }, STORE_LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();
      return async () => {
        clearInterval(heartbeat);
        await handle.close().catch(() => {});
        try {
          const owner = JSON.parse(await fs.readFile(lockFile, 'utf8'));
          if (owner?.token !== token) return;
        } catch (error) {
          if (error?.code === 'ENOENT') return;
          return;
        }
        await fs.rm(lockFile, { force: true }).catch(() => {});
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let steal = false;
      let staleInfo = null;
      let staleOwner = null;
      try {
        const info = await fs.stat(lockFile);
        if (Date.now() - info.mtimeMs > STORE_LOCK_STALE_MS) {
          let owner = null;
          try {
            owner = JSON.parse(await fs.readFile(lockFile, 'utf8'));
          } catch (readError) {
            owner = null;
          }
          if (!owner || !processExists(owner.pid)) {
            steal = true;
            staleInfo = info;
            staleOwner = owner;
          }
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
      }
      if (steal) {
        // Re-check under the same stale observation: never delete a lease that
        // another process has already replaced between our stat/read and rm.
        try {
          const latestInfo = await fs.stat(lockFile);
          const latestOwner = JSON.parse(await fs.readFile(lockFile, 'utf8'));
          const sameOwner = (latestOwner?.token ?? null) === (staleOwner?.token ?? null)
            && (latestOwner?.pid ?? null) === (staleOwner?.pid ?? null)
            && (latestOwner?.startedAt ?? null) === (staleOwner?.startedAt ?? null);
          if (sameOwner && latestInfo.mtimeMs === staleInfo.mtimeMs) {
            await fs.rm(lockFile, { force: true }).catch(() => {});
          }
        } catch (recheckError) {
          // The file vanished or changed; loop and observe it again.
        }
        continue;
      }
      if (Date.now() - started > STORE_WRITE_TIMEOUT_MS) {
        throw new Error('心络档案正被另一个写入占用，请稍后再试。');
      }
      await sleep(20);
    }
  }
}

/** Serialize a read-modify-write across async callers and across processes. */
export async function withStoreWrite(home, task) {
  const key = path.resolve(resolveStoreDir(home));
  const previous = storeMutationQueues.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    const release = await acquireStoreLease(home);
    try {
      return await task();
    } finally {
      await release();
    }
  });
  storeMutationQueues.set(key, run);
  run.finally(() => {
    if (storeMutationQueues.get(key) === run) storeMutationQueues.delete(key);
  }).catch(() => {});
  return run;
}

export function emptyStore() {
  return {
    schema: STORE_SCHEMA,
    createdAt: null,
    updatedAt: null,
    records: [],
    collisions: [],
    shineCandidates: [],
    dismissedShines: [],
    neutralRecords: [],
    retiredRecords: [],
    conclusionCandidates: [],
    conclusions: [],
    taxonomy: starterTaxonomy(),
  };
}

export function emptySettings() {
  return {
    schema: SETTINGS_SCHEMA,
    autoCandidates: false,
    edgeTypes: defaultEdgeTypes(),
    renderTheme: 'plum',
    memoryStrictness: 'standard',
    language: 'auto',
    uiLanguage: '',
    shineScanSignature: '',
    settingsWarning: '',
    updatedAt: null,
  };
}

export function defaultEdgeTypes() {
  return { collision: true, object: true, taste: true, source: true };
}

function requiredText(value, message, maxLength) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new XinluoValidationError(message);
  if (text.length > maxLength) {
    throw new XinluoValidationError(`${message.replace(/[。.!！]+$/, '')}${t('storeMaxChars', { maxLength })}`);
  }
  return text;
}

function listValues(value, { label, required, maxItems, maxLength }) {
  let values;
  if (Array.isArray(value)) values = value;
  else if (typeof value === 'string') values = value.split(/[,，;；\n]/);
  else if (value == null) values = [];
  else throw new XinluoValidationError(t('storeListMustBeText', { label }));

  const cleaned = values
    .map(item => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
    .filter(Boolean);
  if (required && cleaned.length === 0) {
    throw new XinluoValidationError(t('storeListRequired', { label }));
  }
  if (cleaned.length > maxItems) {
    throw new XinluoValidationError(t('storeListMaxItems', { label, maxItems }));
  }
  for (const item of cleaned) {
    if (item.length > maxLength) {
      throw new XinluoValidationError(t('storeListItemMaxChars', { label, maxLength }));
    }
  }
  return [...new Set(cleaned)];
}

/** Validate and normalize nothing into storage yet. */
export function normalizeRecordInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new XinluoValidationError(t('storeRecordObject'));
  }
  const rawTaste = Array.isArray(input.taste) ? input.taste[0] : input.taste;
  const taste = requiredText(rawTaste, t('storeTasteRequired'), 100);
  const domain = requiredText(input.domain, t('storeDomainRequired'), 80);
  const decision = requiredText(input.decision, t('storeDecisionRequired'), 1200);
  const objects = listValues(input.objects, {
    label: t('labelObjectsPlain'), required: true, maxItems: 8, maxLength: 80,
  });
  const alternatives = listValues(input.alternatives, {
    label: t('labelAlternativesPlain'), required: false, maxItems: 8, maxLength: 120,
  });
  const project = typeof input.project === 'string' ? input.project.trim().slice(0, 80) : '';
  return {
    taste: [taste], ...(project ? { project } : {}), domain, objects, decision, alternatives,
  };
}

function newRecordId() {
  return `r-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function newCollisionId() {
  return `c-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function newRecord(normalized, now) {
  return {
    id: newRecordId(),
    title: normalized.taste[0],
    taste: normalized.taste,
    project: normalized.project || '',
    domain: normalized.domain,
    objects: normalized.objects,
    decision: normalized.decision,
    alternatives: normalized.alternatives,
    status: '用户拍板',
    ledgerRefs: [],
    collisionIds: [],
    recurrences: [],
    scopeVersion: 1,
    createdAt: now,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertStringList(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`${label} 需要是文字数组。`);
  }
}

function assertRecordShape(record, label) {
  if (!isPlainObject(record)) throw new Error(`${label} 需要是一个对象。`);
  if (typeof record.id !== 'string' || !record.id.trim()) throw new Error(`${label} 缺少 id。`);
  if (!KNOWN_RECORD_STATUSES.has(record.status)) throw new Error(`${label} 的 status 不合法。`);
  if (!Array.isArray(record.taste) || record.taste.length === 0
    || record.taste.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${label} 的心印不合法。`);
  }
  if (typeof record.domain !== 'string') throw new Error(`${label} 的境不合法。`);
  if (typeof record.decision !== 'string') throw new Error(`${label} 的定见不合法。`);
  assertStringList(record.objects, `${label} 的物`);
  assertStringList(record.alternatives, `${label} 的别枝`);
  if (record.title !== undefined && typeof record.title !== 'string') {
    throw new Error(`${label} 的题名不合法。`);
  }
  for (const field of ['collisionIds', 'conclusionIds', 'ledgerRefs']) {
    if (record[field] !== undefined) assertStringList(record[field], `${label} 的 ${field}`);
  }
  if (record.recurrences !== undefined && !Array.isArray(record.recurrences)) {
    throw new Error(`${label} 的 recurrences 需要是数组。`);
  }
}

function assertCandidateShape(candidate, label) {
  if (!isPlainObject(candidate)) throw new Error(`${label} 需要是一个对象。`);
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) throw new Error(`${label} 缺少 id。`);
  if (typeof candidate.title !== 'string') throw new Error(`${label} 的题名不合法。`);
  if (!Array.isArray(candidate.recordIds) || candidate.recordIds.length < 2
    || candidate.recordIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error(`${label} 的 recordIds 不合法。`);
  }
}

function assertStoreEntryShapes(value) {
  for (const field of ['records', 'neutralRecords', 'retiredRecords']) {
    value[field].forEach((record, index) => assertRecordShape(record, `${field}[${index}]`));
  }
  value.collisions.forEach((collision, index) => {
    const label = `collisions[${index}]`;
    if (!isPlainObject(collision)) throw new Error(`${label} 需要是一个对象。`);
    if (typeof collision.id !== 'string' || !collision.id.trim()) throw new Error(`${label} 缺少 id。`);
    if (!Array.isArray(collision.recordIds) || collision.recordIds.some(id => typeof id !== 'string')) {
      throw new Error(`${label} 的 recordIds 不合法。`);
    }
  });
  value.shineCandidates.forEach((candidate, index) => assertCandidateShape(candidate, `shineCandidates[${index}]`));
  value.dismissedShines.forEach((item, index) => {
    const label = `dismissedShines[${index}]`;
    if (!isPlainObject(item)) throw new Error(`${label} 需要是一个对象。`);
    if (!Array.isArray(item.recordIds) || item.recordIds.some(id => typeof id !== 'string')) {
      throw new Error(`${label} 的 recordIds 不合法。`);
    }
    if (item.dismissedAt !== undefined && typeof item.dismissedAt !== 'string') {
      throw new Error(`${label} 的 dismissedAt 不合法。`);
    }
  });
  value.conclusionCandidates.forEach((candidate, index) => {
    const label = `conclusionCandidates[${index}]`;
    if (!isPlainObject(candidate)) throw new Error(`${label} 需要是一个对象。`);
    if (typeof candidate.id !== 'string' || !candidate.id.trim()) throw new Error(`${label} 缺少 id。`);
    if (typeof candidate.shineId !== 'string') throw new Error(`${label} 缺少 shineId。`);
    if (!CONCLUSION_KINDS.has(candidate.kind)) throw new Error(`${label} 的 kind 不合法。`);
    if (typeof candidate.summary !== 'string') throw new Error(`${label} 的 summary 不合法。`);
    if (candidate.recordIds !== undefined) assertStringList(candidate.recordIds, `${label} 的 recordIds`);
    if (candidate.newRecord !== undefined) {
      try {
        normalizeRecordInput(candidate.newRecord);
      } catch (error) {
        throw new Error(`${label} 的 newRecord 不合法：${error.message}`);
      }
    }
  });
  value.conclusions.forEach((conclusion, index) => {
    const label = `conclusions[${index}]`;
    if (!isPlainObject(conclusion)) throw new Error(`${label} 需要是一个对象。`);
    if (typeof conclusion.id !== 'string' || !conclusion.id.trim()) throw new Error(`${label} 缺少 id。`);
    if (typeof conclusion.shineId !== 'string') throw new Error(`${label} 缺少 shineId。`);
    if (!CONCLUSION_KINDS.has(conclusion.kind)) throw new Error(`${label} 的 kind 不合法。`);
    if (typeof conclusion.summary !== 'string') throw new Error(`${label} 的 summary 不合法。`);
    if (conclusion.recordIds !== undefined) assertStringList(conclusion.recordIds, `${label} 的 recordIds`);
  });
}

export function assertStoreShape(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('心络 store 不是一个对象。');
  }
  if (value.schema !== STORE_SCHEMA) {
    throw new Error(`不认识的心络 store schema：${String(value.schema)}`);
  }
  if (!Array.isArray(value.records) || !Array.isArray(value.collisions)) {
    throw new Error('心络 store 缺少 records 或 collisions 数组。');
  }
  if (value.shineCandidates === undefined) value.shineCandidates = [];
  if (!Array.isArray(value.shineCandidates)) {
    throw new Error('心络 store 的 shineCandidates 形状不对。');
  }
  if (value.dismissedShines === undefined) value.dismissedShines = [];
  if (!Array.isArray(value.dismissedShines)) {
    throw new Error('心络 store 的 dismissedShines 形状不对。');
  }
  if (value.neutralRecords === undefined) value.neutralRecords = [];
  if (!Array.isArray(value.neutralRecords)) {
    throw new Error('心络 store 的 neutralRecords 形状不对。');
  }
  if (value.retiredRecords === undefined) value.retiredRecords = [];
  if (!Array.isArray(value.retiredRecords)) {
    throw new Error('心络 store 的 retiredRecords 形状不对。');
  }
  if (value.conclusionCandidates === undefined) value.conclusionCandidates = [];
  if (!Array.isArray(value.conclusionCandidates)) {
    throw new Error('心络 store 的 conclusionCandidates 形状不对。');
  }
  if (value.conclusions === undefined) value.conclusions = [];
  if (!Array.isArray(value.conclusions)) {
    throw new Error('心络 store 的 conclusions 形状不对。');
  }
  value.taxonomy = value.taxonomy === undefined
    ? starterTaxonomy()
    : normalizeTaxonomy(value.taxonomy);
  assertStoreEntryShapes(value);
  return value;
}

async function backupCorruptStore(home, text) {
  const dir = path.join(resolveStoreDir(home), 'backups');
  await fs.mkdir(dir, { recursive: true });
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  const dest = path.join(dir, `store-corrupt-${hash}.json`);
  try {
    await fs.access(dest);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    await fs.writeFile(dest, text, 'utf8');
  }
  return dest;
}

async function restoreLatestStoreBackup(home) {
  const dir = path.join(resolveStoreDir(home), 'backups');
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const candidates = names.filter(name => /^store-\d{4}-.*\.json$/.test(name)).sort().reverse();
  for (const name of candidates) {
    try {
      const text = await fs.readFile(path.join(dir, name), 'utf8');
      const state = assertStoreShape(JSON.parse(text));
      await writeJsonFile(resolveStoreFile(home), state);
      return { state, name };
    } catch (error) {
      // Try the next older backup; a corrupt snapshot must not stop recovery.
    }
  }
  return null;
}

export async function readStore(home = dshHome()) {
  const file = resolveStoreFile(home);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStore();
    throw error;
  }
  try {
    return assertStoreShape(JSON.parse(text));
  } catch (error) {
    const badCopy = await backupCorruptStore(home, text);
    const recovered = await restoreLatestStoreBackup(home);
    if (recovered) {
      console.warn(`[xinluo] store.json unreadable; backed up as backups/${path.basename(badCopy)} and restored backups/${recovered.name}`);
      return recovered.state;
    }
    throw new Error(
      `心络 store.json 读不出来（已备份为 backups/${path.basename(badCopy)}），`
      + '且没有可用备份。请从 DSH_HOME/xinluo/backups/ 里的 store-*.json 手动恢复。',
    );
  }
}

async function renameWithShortRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 30 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function writeJsonFile(file, value) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(file)}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tmp`,
  );
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await renameWithShortRetry(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function backupExistingStore(home) {
  const file = resolveStoreFile(home);
  try {
    await fs.access(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  const dir = path.join(resolveStoreDir(home), 'backups');
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `store-${stamp}-${crypto.randomBytes(2).toString('hex')}.json`);
  await fs.copyFile(file, dest);
  const names = (await fs.readdir(dir)).filter(name => /^store-\d{4}-.*\.json$/.test(name)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - STORE_BACKUP_RETENTION))) {
    await fs.rm(path.join(dir, name), { force: true });
  }
}

export async function writeStore(store, home = dshHome()) {
  const shape = assertStoreShape(store);
  await backupExistingStore(home);
  await writeJsonFile(resolveStoreFile(home), shape);
}

/** Append one already-confirmed-by-the-human record and return the new state. */
export async function addRecord(input, home = dshHome()) {
  const normalized = normalizeRecordInput(input);
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const now = new Date().toISOString();
    if (!state.createdAt) state.createdAt = now;
    Object.assign(normalized, canonicalizeScope(state, normalized));
    const record = newRecord(normalized, now);
    state.records.push(record);
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, record };
  });
}

/**
 * Add automatically extracted candidates. Each candidate is { input, source }.
 * They are stored immediately, but stay in status 初拟 (not a constraint).
 */
export async function addCandidates(candidates, home = dshHome()) {
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const now = new Date().toISOString();
    let added = 0;
    for (const candidate of candidates) {
      let normalized;
      try {
        normalized = normalizeRecordInput(candidate.input ?? candidate);
      } catch (error) {
        if (error instanceof XinluoValidationError) continue;
        throw error;
      }
      const source = candidate.source && typeof candidate.source === 'object' ? candidate.source : {};
    const duplicate = state.records.some(record =>
      record.status === '初拟'
      && (record.taste || [])[0] === normalized.taste[0]
      && record.source?.sessionId === source.sessionId
      && record.source?.turn === source.turn);
    const neutralDuplicate = (state.neutralRecords || [])
      .some(record => (record.taste || [])[0] === normalized.taste[0]);
    if (duplicate || neutralDuplicate) continue;
    const scope = canonicalizeScope(state, normalized);
    state.records.push({
      id: newRecordId(),
      title: normalized.taste[0],
      ...normalized,
      ...scope,
      status: '初拟',
      ledgerRefs: [],
      collisionIds: [],
      recurrences: [],
      scopeVersion: 1,
      createdAt: now,
      source,
      });
      added += 1;
    }
    if (added > 0) {
      if (!state.createdAt) state.createdAt = now;
      state.updatedAt = now;
      await writeStore(state, home);
    }
    return { state, added };
  });
}

/**
 * Register terms produced by the 落笔 AI induction right away. The user granted
 * AI this right, so brand-new 项目 / 境 / 物 entries are added now, not at seal.
 */
export async function registerInducedScope(input, home = dshHome()) {
  const project = typeof input?.project === 'string' ? input.project.trim().slice(0, 80) : '';
  const domain = typeof input?.domain === 'string' ? input.domain.trim().slice(0, 80) : '';
  const objects = [...new Set((Array.isArray(input?.objects) ? input.objects : [])
    .map(value => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean))].slice(0, 8);
  if (!domain || !objects.length) {
    throw new XinluoValidationError(t('storeInductIncomplete'));
  }
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const before = {
      projects: state.taxonomy.projects.length,
      domains: state.taxonomy.domains.length,
      objects: state.taxonomy.objects.length,
    };
    const scope = canonicalizeScope(state, { project, domain, objects });
    const grew = state.taxonomy.projects.length !== before.projects
      || state.taxonomy.domains.length !== before.domains
      || state.taxonomy.objects.length !== before.objects;
    if (grew) {
      state.updatedAt = new Date().toISOString();
      await writeStore(state, home);
    }
    return { state, scope, grew };
  });
}

/** Manually record a yearring: two or more existing heart-prints, one title. */
export async function addCollision(input, home = dshHome()) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new XinluoValidationError(t('storeYearringObject'));
  }
  const title = requiredText(input.title, '请给这圈年轮写一句题。', 100);
  const rawIds = Array.isArray(input.recordIds) ? input.recordIds : [];
  const recordIds = [...new Set(rawIds
    .filter(id => typeof id === 'string')
    .map(id => id.trim())
    .filter(Boolean))];
  if (recordIds.length < 2) {
    throw new XinluoValidationError(t('storeYearringMinTwo'));
  }
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 400) : '';
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const byId = new Map(state.records.map(record => [record.id, record]));
    const missing = recordIds.filter(id => !byId.has(id));
    if (missing.length) throw new XinluoNotFoundError('这圈年轮里有一枚找不到的心印。');
    if (recordIds.some(id => !isSealedRecord(byId.get(id)))) {
      throw new XinluoValidationError(t('storeYearringSealedOnly'));
    }
    const duplicate = state.collisions.find(collision =>
      Array.isArray(collision?.recordIds) && sameRecordSet(collision.recordIds, recordIds));
    if (duplicate) return { state, collision: duplicate, created: false };
    const now = new Date().toISOString();
    const collision = {
      id: newCollisionId(),
      title,
      recordIds,
      ...(note ? { note } : {}),
      createdAt: now,
    };
    state.collisions.push(collision);
    for (const record of state.records) {
      if (!recordIds.includes(record.id)) continue;
      record.collisionIds = Array.isArray(record.collisionIds) ? record.collisionIds : [];
      if (!record.collisionIds.includes(collision.id)) record.collisionIds.push(collision.id);
    }
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, collision, created: true };
  });
}

function findShinePair(state, recordIds) {
  const byId = new Map(state.records.map(record => [record.id, record]));
  const missing = recordIds.filter(id => !byId.has(id));
  if (missing.length) throw new XinluoNotFoundError('这一场照见里有一枚找不到的心印。');
  if (recordIds.some(id => !isSealedRecord(byId.get(id)))) {
    throw new XinluoValidationError(t('storeShineSealedOnly'));
  }
}

/** Queue an AI 照见 candidate; it becomes a yearring only after the human picks a side. */
export async function addShineCandidate(input, home = dshHome()) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new XinluoValidationError(t('storeShineObject'));
  }
  const title = requiredText(input.title, '请给这场照见写一句题。', 100);
  const recordIds = [...new Set((Array.isArray(input.recordIds) ? input.recordIds : [])
    .filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean))];
  if (recordIds.length < 2) throw new XinluoValidationError(t('storeShineMinTwo'));
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 400) : '';
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    findShinePair(state, recordIds);
    if (hasBlockingConclusion(state, recordIds)) {
      return { state, candidate: null, created: false, skipped: 'existing-conclusion' };
    }
    const existingCollision = state.collisions.find(collision =>
      Array.isArray(collision?.recordIds) && sameRecordSet(collision.recordIds, recordIds));
    if (existingCollision) {
      return {
        state,
        candidate: null,
        collision: existingCollision,
        created: false,
        skipped: 'existing-collision',
      };
    }
    const dismissed = activeDismissedShines(state)
      .some(item => Array.isArray(item?.recordIds) && sameRecordSet(item.recordIds, recordIds));
    if (dismissed) {
      return { state, candidate: null, created: false, skipped: 'dismissed' };
    }
    const duplicate = state.shineCandidates.find(candidate =>
      Array.isArray(candidate.recordIds) && sameRecordSet(candidate.recordIds, recordIds));
    if (duplicate) {
      return { state, candidate: duplicate, created: false, skipped: 'existing-candidate' };
    }
    const candidate = {
      id: `s-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      title, recordIds, ...(note ? { note } : {}),
      source: 'ai', createdAt: new Date().toISOString(),
    };
    state.shineCandidates.push(candidate);
    state.updatedAt = candidate.createdAt;
    await writeStore(state, home);
    return { state, candidate, created: true };
  });
}

/** Move sealed hearts into retiredRecords without deleting their old text or provenance. */
function retireRecordsFromState(state, recordIds, details) {
  const ids = new Set(Array.isArray(recordIds) ? recordIds : []);
  if (!ids.size) return [];
  state.retiredRecords = Array.isArray(state.retiredRecords) ? state.retiredRecords : [];
  const retired = [];
  state.records = state.records.filter(record => {
    if (!ids.has(record.id)) return true;
    const kept = {
      ...record,
      status: '退场',
      retiredAt: details.at,
      retiredReason: details.reason,
      retiredByShineId: details.shineId,
      ...(details.conclusionId ? { retiredByConclusionId: details.conclusionId } : {}),
    };
    state.retiredRecords.push(kept);
    retired.push(kept);
    return false;
  });
  return retired;
}

/** Apply the side-picked effects: winner stays, loser retires, yearring + conclusion are written. */
function applyPickToState(state, shine, decision, conclusion, now) {
  const ids = Array.isArray(shine.recordIds) ? shine.recordIds : [];
  const byId = new Map(state.records.map(record => [record.id, record]));
  if (ids.some(id => !isSealedRecord(byId.get(id)))) {
    throw new XinluoValidationError(t('storePickSealedOnly'));
  }
  const winnerId = decision === 'pick-a' ? ids[0] : ids[1];
  const loserId = decision === 'pick-a' ? ids[1] : ids[0];
  conclusion.winnerId = winnerId;
  conclusion.loserId = loserId;
  state.shineCandidates = (state.shineCandidates || []).filter(item => item.id !== shine.id);
  for (const record of state.records) {
    if (!ids.includes(record.id)) continue;
    record.collisionIds = Array.isArray(record.collisionIds) ? record.collisionIds : [];
    record.conclusionIds = Array.isArray(record.conclusionIds) ? record.conclusionIds : [];
  }
  let collision = state.collisions.find(item =>
    Array.isArray(item.recordIds) && sameRecordSet(item.recordIds, ids));
  if (!collision) {
    collision = {
      ...shine,
      id: newCollisionId(),
      recordIds: [...ids],
      createdAt: now,
      conclusionId: conclusion.id,
      winnerId,
      loserId,
    };
    delete collision.source;
    state.collisions.push(collision);
    for (const record of state.records) {
      if (!ids.includes(record.id)) continue;
      if (!record.collisionIds.includes(collision.id)) record.collisionIds.push(collision.id);
    }
  } else if (!collision.conclusionId) {
    collision.conclusionId = conclusion.id;
    collision.winnerId = winnerId;
    collision.loserId = loserId;
  }
  for (const record of state.records) {
    if (!ids.includes(record.id)) continue;
    if (!record.conclusionIds.includes(conclusion.id)) record.conclusionIds.push(conclusion.id);
  }
  state.conclusions.push(conclusion);
  retireRecordsFromState(state, [loserId], {
    at: now,
    reason: `照见「${shine.title}」取${decision === 'pick-a' ? '正论' : '反论'}，败方退场。`,
    shineId: shine.id,
    conclusionId: conclusion.id,
  });
  state.shineCandidates = state.shineCandidates.filter(item =>
    !(Array.isArray(item.recordIds) && item.recordIds.includes(loserId)));
  state.updatedAt = now;
  return { collision, conclusion, winnerId, loserId };
}

/**
 * Pick one side, dismiss (散), or defer one 照见候选.
 * Picking a side writes a pick-a/pick-b conclusion and a collision (yearring),
 * then retires the losing heart-print into retiredRecords without deleting it.
 * Dismissing retires every participating heart-print (both sides) the same way;
 * only the 照见 candidate itself leaves the active layer without a yearring.
 */
export async function decideShineCandidate(candidateId, decision, home = dshHome()) {
  if (!['pick-a', 'pick-b', 'reject', 'defer'].includes(decision)) {
    throw new XinluoValidationError(t('errDecisionShine'));
  }
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const candidate = state.shineCandidates.find(item => item.id === candidateId);
    if (!candidate) throw new XinluoNotFoundError('找不到这张照见候选。');
    const now = new Date().toISOString();
    if (decision === 'defer') {
      candidate.deferredAt = now;
      state.updatedAt = now;
      await writeStore(state, home);
      return { state, decision: 'defer', candidate };
    }
    if (decision === 'reject') {
      state.shineCandidates = state.shineCandidates.filter(item => item.id !== candidateId);
      dismissPair(state, candidate.recordIds, candidate.title, now);
      const retired = retireRecordsFromState(state, candidate.recordIds, {
        at: now,
        reason: `照见「${candidate.title}」散：参与心印俱撤，旧说留存。`,
        shineId: candidate.id,
      });
      const retiredIds = new Set(retired.map(record => record.id));
      state.shineCandidates = state.shineCandidates.filter(item =>
        !(Array.isArray(item.recordIds) && item.recordIds.some(id => retiredIds.has(id))));
      state.updatedAt = now;
      await writeStore(state, home);
      return { state, decision: 'reject', retiredIds: [...retiredIds] };
    }
    if (candidate.recordIds.length !== 2) {
      throw new XinluoValidationError(t('storeShineExactlyTwo'));
    }
    const byId = new Map(state.records.map(record => [record.id, record]));
    const winnerId = decision === 'pick-a' ? candidate.recordIds[0] : candidate.recordIds[1];
    const loserId = decision === 'pick-a' ? candidate.recordIds[1] : candidate.recordIds[0];
    const winner = byId.get(winnerId);
    const loser = byId.get(loserId);
    const tasteOf = record => (record.taste || [])[0] || record.title || record.id;
    const conclusionId = `k-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const conclusion = {
      id: conclusionId,
      shineId: candidate.id,
      shineTitle: candidate.title,
      title: `结论：${candidate.title || '照见'}`.slice(0, 120),
      summary: `「${tasteOf(winner)}」留下；「${tasteOf(loser)}」退场（旧说留存）。`.slice(0, 1200),
      kind: decision,
      recordIds: [...candidate.recordIds],
      winnerId,
      loserId,
      decidedAt: now,
      decidedBy: 'user',
      source: 'shine',
    };
    const applied = applyPickToState(state, candidate, decision, conclusion, now);
    await writeStore(state, home);
    return { state, decision, ...applied, retiredId: loserId };
  });
}

/** Add the user's new opinion to a 照见 candidate; it stays pending for re-judgment. */
export async function addShineOpinion(candidateId, opinion, home = dshHome()) {
  const text = typeof opinion === 'string' ? opinion.trim().slice(0, 600) : '';
  if (!text) throw new XinluoValidationError(t('storeOpinionRequired'));
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const candidate = state.shineCandidates.find(item => item.id === candidateId);
    if (!candidate) throw new XinluoNotFoundError('找不到这张照见候选。');
    const now = new Date().toISOString();
    candidate.userOpinion = text;
    candidate.opinionAt = now;
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, candidate };
  });
}

/** Bind the native 进一言 conversation to a shine candidate (id comes from the tool caller's agent). */
export async function linkShineThread(candidateId, threadSessionId, home = dshHome()) {
  const text = typeof threadSessionId === 'string' ? threadSessionId.trim().slice(0, 200) : '';
  if (!text) throw new XinluoValidationError(t('storeThreadSessionMissing'));
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const candidate = state.shineCandidates.find(item => item.id === candidateId);
    if (!candidate) throw new XinluoNotFoundError('找不到这张照见候选。');
    if (candidate.threadSessionId && candidate.threadSessionId !== text) {
      throw new XinluoValidationError(t('storeThreadBound'));
    }
    const now = new Date().toISOString();
    candidate.threadSessionId = text;
    candidate.threadStartedAt = candidate.threadStartedAt || now;
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, candidate };
  });
}

function sameRecordSet(left, right) {
  const normalize = value => [...new Set(Array.isArray(value) ? value : [])].sort().join('\u0000');
  return normalize(left) === normalize(right);
}

/** A pair with a pending or settled conclusion (other than a coolable dissolve) must not re-enter as a new 照见. */
function hasBlockingConclusion(state, recordIds) {
  const matches = item => Array.isArray(item?.recordIds) && sameRecordSet(item.recordIds, recordIds);
  const pending = Array.isArray(state.conclusionCandidates) && state.conclusionCandidates.some(matches);
  const settled = Array.isArray(state.conclusions)
    && state.conclusions.some(item => item?.kind !== 'dissolve' && matches(item));
  return pending || settled;
}

export const DISMISS_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const DISMISSED_SHINES_LIMIT = 200;

/** Dismissed pairs only stay out of the scanner's way for a cooling-off period. */
export function activeDismissedShines(state, now = Date.now()) {
  return (Array.isArray(state?.dismissedShines) ? state.dismissedShines : []).filter(item => {
    const at = Date.parse(item?.dismissedAt || '');
    return !Number.isFinite(at) || now - at < DISMISS_COOLDOWN_MS;
  });
}

function dismissPair(state, recordIds, title, at) {
  const nowMs = Date.parse(at) || Date.now();
  const list = activeDismissedShines(state, nowMs)
    .filter(item => !sameRecordSet(item.recordIds, recordIds));
  list.push({ recordIds: [...recordIds], title, dismissedAt: at });
  state.dismissedShines = list.slice(-DISMISSED_SHINES_LIMIT);
}

function shineSnapshot(candidate) {
  return {
    id: candidate.id,
    title: candidate.title,
    recordIds: Array.isArray(candidate.recordIds) ? [...candidate.recordIds] : [],
    source: candidate.source || 'ai',
    createdAt: candidate.createdAt,
    ...(candidate.note ? { note: candidate.note } : {}),
    ...(candidate.userOpinion ? { userOpinion: candidate.userOpinion } : {}),
    ...(candidate.opinionAt ? { opinionAt: candidate.opinionAt } : {}),
    ...(candidate.deferredAt ? { deferredAt: candidate.deferredAt } : {}),
    ...(candidate.parentId ? { parentId: candidate.parentId } : {}),
    ...(Array.isArray(candidate.lineage) ? { lineage: candidate.lineage } : {}),
    ...(candidate.threadSessionId ? { threadSessionId: candidate.threadSessionId } : {}),
    ...(candidate.threadStartedAt ? { threadStartedAt: candidate.threadStartedAt } : {}),
  };
}

/**
 * Record a conclusion proposal from a 进一言 conversation.
 * It is only a proposal: the old 照见 leaves the candidate list, and the human
 * settles the conclusion. Rejecting it reopens the original 照见.
 */
export async function proposeConclusion(input, home = dshHome()) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new XinluoValidationError(t('storeConclusionObject'));
  }
  const shineId = requiredText(input.shineId, t('storeConclusionShineIdMissing'), 120);
  if (!CONCLUSION_KINDS.has(input.kind)) {
    throw new XinluoValidationError(t('storeConclusionKind'));
  }
  const summary = requiredText(input.summary, t('storeConclusionSummaryRequired'), 1200);
  let newRecord;
  if (input.kind === 'new') {
    try {
      newRecord = normalizeRecordInput(input.newRecord);
    } catch (error) {
      throw new XinluoValidationError(t('storeConclusionNewRecordRequired'));
    }
  }
  const callerSession = typeof input.threadSessionId === 'string'
    ? input.threadSessionId.trim().slice(0, 200)
    : '';
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const existing = state.conclusionCandidates.find(item =>
      item.shineId === shineId && item.kind === input.kind && item.summary === summary);
    if (existing) {
      if (callerSession && existing.threadSessionId !== callerSession) {
        throw new XinluoValidationError(t('storeConclusionClosedElsewhere'));
      }
      return { state, conclusion: existing, created: false };
    }
    const shine = state.shineCandidates.find(item => item.id === shineId);
    if (!shine) throw new XinluoNotFoundError('找不到这张照见候选。');
    if (callerSession) {
      if (!shine.threadSessionId) {
        throw new XinluoValidationError(t('storeThreadLinkFirst'));
      }
      if (shine.threadSessionId !== callerSession) {
        throw new XinluoValidationError(t('storeThreadNotThisSession'));
      }
    }
    const now = new Date().toISOString();
    const threadSessionId = (callerSession || shine.threadSessionId) || undefined;
    const conclusion = {
      id: `k-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      shineId: shine.id,
      shineTitle: shine.title,
      recordIds: Array.isArray(shine.recordIds) ? [...shine.recordIds] : [],
      kind: input.kind,
      title: typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, 120)
        : `结论：${shine.title || '照见'}`.slice(0, 120),
      summary,
      status: '待落定',
      source: input.source === 'rejudge' ? 'rejudge' : 'thread',
      createdAt: now,
      ...(threadSessionId ? { threadSessionId } : {}),
      shine: shineSnapshot(shine),
      ...(shine.note ? { note: shine.note } : {}),
      ...(newRecord ? { newRecord } : {}),
    };
    state.shineCandidates = state.shineCandidates.filter(item => item.id !== shine.id);
    state.conclusionCandidates.push(conclusion);
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, conclusion, created: true };
  });
}

/** Settle or reopen a conclusion candidate. Only the human clicks this. */
export async function decideConclusionCandidate(candidateId, decision, home = dshHome()) {
  if (!['confirm', 'reject'].includes(decision)) {
    throw new XinluoValidationError(t('errDecisionConfirmReject'));
  }
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const candidate = state.conclusionCandidates.find(item => item.id === candidateId);
    if (!candidate) throw new XinluoNotFoundError('找不到这张结论候选。');
    const now = new Date().toISOString();
    state.conclusionCandidates = state.conclusionCandidates.filter(item => item.id !== candidateId);
    if (decision === 'reject') {
      if (candidate.shine && !state.shineCandidates.some(item => item.id === candidate.shine.id)) {
        state.shineCandidates.push(candidate.shine);
      }
      state.updatedAt = now;
      await writeStore(state, home);
      return { state, decision: 'reject', conclusion: candidate, reopenedId: candidate.shineId };
    }
    if (candidate.kind === 'pick-a' || candidate.kind === 'pick-b') {
      const snap = candidate.shine && typeof candidate.shine === 'object' ? candidate.shine : {};
      const ids = Array.isArray(snap.recordIds) && snap.recordIds.length
        ? [...snap.recordIds]
        : [...(Array.isArray(candidate.recordIds) ? candidate.recordIds : [])];
      if (ids.length !== 2) {
        throw new XinluoValidationError(t('storeConclusionExactlyTwo'));
      }
      const shine = {
        id: snap.id || candidate.shineId,
        title: snap.title || candidate.shineTitle || '照见',
        recordIds: ids,
        ...(snap.note ? { note: snap.note } : {}),
      };
      const conclusion = {
        id: candidate.id,
        shineId: candidate.shineId,
        shineTitle: candidate.shineTitle,
        title: candidate.title,
        summary: candidate.summary,
        kind: candidate.kind,
        recordIds: ids,
        decidedAt: now,
        decidedBy: 'user',
        source: candidate.source || 'thread',
      };
      const applied = applyPickToState(state, shine, candidate.kind, conclusion, now);
      await writeStore(state, home);
      return {
        state,
        decision: 'confirm',
        conclusion: applied.conclusion,
        collision: applied.collision,
        winnerId: applied.winnerId,
        loserId: applied.loserId,
      };
    }
    const conclusion = {
      id: candidate.id,
      shineId: candidate.shineId,
      shineTitle: candidate.shineTitle,
      title: candidate.title,
      summary: candidate.summary,
      kind: candidate.kind,
      recordIds: candidate.recordIds,
      decidedAt: now,
      decidedBy: 'user',
      ...(candidate.source ? { source: candidate.source } : {}),
    };
    if (candidate.kind === 'new' && candidate.newRecord) {
      const rawNew = normalizeRecordInput(candidate.newRecord);
      const scope = canonicalizeScope(state, rawNew);
      const record = newRecord({ ...rawNew, ...scope }, now);
      record.source = {
        kind: 'conclusion',
        conclusionId: candidate.id,
        evidence: candidate.summary.slice(0, 240),
      };
      record.conclusionIds = [conclusion.id];
      state.records.push(record);
      conclusion.newRecordId = record.id;
    }
    for (const record of state.records) {
      if (!candidate.recordIds.includes(record.id)) continue;
      record.conclusionIds = Array.isArray(record.conclusionIds) ? record.conclusionIds : [];
      if (!record.conclusionIds.includes(conclusion.id)) record.conclusionIds.push(conclusion.id);
    }
    state.conclusions.push(conclusion);
    if (candidate.kind === 'dissolve') {
      dismissPair(state, candidate.recordIds, candidate.title || '解除照见', now);
    }
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, decision: 'confirm', conclusion };
  });
}

/**
 * Replace a 照见 candidate with a genuinely new one raised in its 进一言 thread.
 * The old 照见 closes; the new one carries parentId and the lineage for audit.
 */
export async function proposeNewShine(input, home = dshHome()) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new XinluoValidationError(t('storeNewShineObject'));
  }
  const parentId = requiredText(input.parentId, t('storeNewShineParentMissing'), 120);
  const title = requiredText(input.title, '请给新照见写一句题。', 100);
  const recordIds = [...new Set((Array.isArray(input.recordIds) ? input.recordIds : [])
    .filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean))];
  if (recordIds.length < 2) throw new XinluoValidationError(t('storeShineMinTwo'));
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 400) : '';
  const callerSession = typeof input.threadSessionId === 'string'
    ? input.threadSessionId.trim().slice(0, 200)
    : '';
  return withStoreWrite(home, async () => {
    const state = await readStore(home);
    const parent = state.shineCandidates.find(item => item.id === parentId);
    if (!parent) throw new XinluoNotFoundError('原来的照见候选不在了，不能接续新照见。');
    if (callerSession) {
      if (!parent.threadSessionId) {
        throw new XinluoValidationError(t('storeThreadLinkFirst'));
      }
      if (parent.threadSessionId !== callerSession) {
        throw new XinluoValidationError(t('storeThreadNotThisSession'));
      }
    }
    findShinePair(state, recordIds);
    if (hasBlockingConclusion(state, recordIds)) {
      return { state, candidate: null, created: false, skipped: 'existing-conclusion' };
    }
    if (parent.title === title && sameRecordSet(parent.recordIds, recordIds)) {
      return { state, candidate: parent, created: false };
    }
    const existingCollision = state.collisions.find(item =>
      Array.isArray(item?.recordIds) && sameRecordSet(item.recordIds, recordIds));
    if (existingCollision) {
      return { state, candidate: null, collision: existingCollision, created: false, skipped: 'existing-collision' };
    }
    if (activeDismissedShines(state).some(item =>
      Array.isArray(item?.recordIds) && sameRecordSet(item.recordIds, recordIds))) {
      return { state, candidate: null, created: false, skipped: 'dismissed' };
    }
    const duplicate = state.shineCandidates.find(item =>
      item.id !== parent.id && sameRecordSet(item.recordIds, recordIds));
    const now = new Date().toISOString();
    const threadSessionId = (callerSession || parent.threadSessionId) || undefined;
    state.shineCandidates = state.shineCandidates.filter(item => item.id !== parent.id);
    if (duplicate) {
      const lineage = Array.isArray(duplicate.lineage) ? [...duplicate.lineage] : [];
      const inherited = [
        { id: parent.id, title: parent.title, recordIds: [...parent.recordIds] },
        ...(Array.isArray(parent.lineage) ? parent.lineage : []),
      ];
      for (const entry of inherited) {
        if (entry?.id && !lineage.some(item => item.id === entry.id)) lineage.push(entry);
      }
      if (lineage.length) duplicate.lineage = lineage;
      const mergedFrom = Array.isArray(duplicate.mergedFrom) ? [...duplicate.mergedFrom] : [];
      if (!mergedFrom.includes(parent.id)) mergedFrom.push(parent.id);
      duplicate.mergedFrom = mergedFrom;
      duplicate.updatedAt = now;
      state.updatedAt = now;
      await writeStore(state, home);
      return { state, candidate: duplicate, created: false, closedParentId: parent.id };
    }
    const lineage = Array.isArray(parent.lineage) ? [...parent.lineage] : [];
    lineage.push({ id: parent.id, title: parent.title, recordIds: [...parent.recordIds] });
    const candidate = {
      id: `s-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      title, recordIds,
      ...(note ? { note } : {}),
      source: 'thread', parentId: parent.id, lineage,
      ...(threadSessionId ? { threadSessionId } : {}),
      createdAt: now,
    };
    state.shineCandidates.push(candidate);
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, candidate, created: true, closedParentId: parent.id };
  });
}

/**
 * A later conversation struck the same 心印. Keep the original node and add
 * one durable recurrence instead of creating a near-duplicate. Only records
 * the human has already sealed can accumulate recurrences.
 */
async function reinforceRecordUnlocked(recordId, occurrence = {}, home = dshHome()) {
  const state = await readStore(home);
  const record = state.records.find(item => item.id === recordId);
  if (!record) throw new XinluoNotFoundError('找不到这条心迹。');
  if (!isSealedRecord(record)) return { state, record, reinforced: false };
  const source = occurrence && typeof occurrence === 'object' ? occurrence : {};
  const sameTurn = (left, right) => left?.sessionId === right?.sessionId
    && left?.turn === right?.turn
    && left?.sessionId != null
    && left?.turn != null;
  const recurrences = Array.isArray(record.recurrences) ? record.recurrences : [];
  if (sameTurn(record.source, source) || recurrences.some(item => sameTurn(item, source))) {
    return { state, record, reinforced: false };
  }
  const now = new Date().toISOString();
  record.recurrences = recurrences;
  record.recurrences.push({
    sessionId: typeof source.sessionId === 'string' ? source.sessionId : '',
    turn: Number.isInteger(source.turn) ? source.turn : null,
    provider: typeof source.provider === 'string' ? source.provider : '',
    model: typeof source.model === 'string' ? source.model : '',
    evidence: typeof source.evidence === 'string' ? source.evidence.slice(0, 240) : '',
    at: now,
  });
  record.lastSeenAt = now;
  state.updatedAt = now;
  await writeStore(state, home);
  return { state, record, reinforced: true };
}

export async function reinforceRecord(recordId, occurrence = {}, home = dshHome()) {
  return withStoreWrite(home, () => reinforceRecordUnlocked(recordId, occurrence, home));
}

/** Confirm, reject, or mark one 初拟 candidate as neutral. */
async function decideRecordUnlocked(recordId, decision, home = dshHome()) {
  const targetStatus = decision === 'confirm'
    ? '用户拍板'
    : decision === 'reject'
      ? '用户否决'
      : decision === 'neutral'
        ? '持中'
        : null;
  if (!targetStatus) {
    throw new XinluoValidationError(t('errDecisionConfirmNeutral'));
  }
  const state = await readStore(home);
  const record = state.records.find(item => item.id === recordId);
  if (!record) throw new XinluoNotFoundError('找不到这一条心迹。');
  if (record.status === targetStatus) return { state, record };
  if (record.status !== '初拟') {
    throw new XinluoValidationError(t('storeAlreadySettled'));
  }
  const now = new Date().toISOString();
  if (decision === 'neutral') {
    const kept = { ...record, status: '持中', neutralAt: now };
    state.records = state.records.filter(item => item.id !== recordId);
    state.neutralRecords = Array.isArray(state.neutralRecords) ? state.neutralRecords : [];
    if (!state.neutralRecords.some(item => item.id === recordId)) state.neutralRecords.push(kept);
    state.neutralRecords = state.neutralRecords.slice(-500);
    state.updatedAt = now;
    await writeStore(state, home);
    return { state, record: kept, decision: 'neutral' };
  }
  record.status = targetStatus;
  record.decidedAt = now;
  state.updatedAt = now;
  await writeStore(state, home);
  return { state, record };
}

export async function decideRecord(recordId, decision, home = dshHome()) {
  return withStoreWrite(home, () => decideRecordUnlocked(recordId, decision, home));
}

function normalizeSettings(parsed) {
  if (parsed?.schema !== SETTINGS_SCHEMA || typeof parsed.autoCandidates !== 'boolean') {
    throw new Error(t('settingsShape'));
  }
  const settings = { ...emptySettings(), ...parsed };
  settings.edgeTypes = defaultEdgeTypes();
  if (parsed.edgeTypes !== undefined) {
    if (parsed.edgeTypes === null || typeof parsed.edgeTypes !== 'object' || Array.isArray(parsed.edgeTypes)) {
      throw new Error(t('settingsEdgeTypesShape'));
    }
    for (const [key, value] of Object.entries(parsed.edgeTypes)) {
      if (!EDGE_TYPE_KEYS.includes(key) || typeof value !== 'boolean') {
        throw new Error(t('settingsEdgeTypeKeyShape', { key }));
      }
      settings.edgeTypes[key] = value;
    }
  }
  if (parsed.renderTheme !== undefined && !RENDER_THEME_KEYS.includes(parsed.renderTheme)) {
    throw new Error(t('settingsRenderThemeShape'));
  }
  settings.renderTheme = parsed.renderTheme ?? 'plum';
  if (parsed.memoryStrictness !== undefined && !MEMORY_STRICTNESS_KEYS.includes(parsed.memoryStrictness)) {
    throw new Error(t('settingsMemoryStrictnessShape'));
  }
  settings.memoryStrictness = parsed.memoryStrictness ?? 'standard';
  if (parsed.language !== undefined && !LANGUAGE_KEYS.includes(parsed.language)) {
    throw new Error(t('settingsLanguageShape'));
  }
  settings.language = parsed.language ?? 'auto';
  // uiLanguage is a client-reported mirror of the active UI language, not a
  // user-facing setting; only zh / en / empty survive normalization.
  settings.uiLanguage = parsed.uiLanguage === 'zh' || parsed.uiLanguage === 'en' ? parsed.uiLanguage : '';
  // nodeStyle was retired when 主题 became a complete set; old files are read without it.
  delete settings.nodeStyle;
  settings.shineScanSignature = typeof parsed.shineScanSignature === 'string'
    ? parsed.shineScanSignature
    : '';
  settings.settingsWarning = '';
  return settings;
}

function settingsRecoveredWarning() {
  return t('settingsRecoveredWarning');
}

function recoveredSettings() {
  return { ...emptySettings(), autoCandidates: false, settingsWarning: settingsRecoveredWarning() };
}

const CORRUPT_SETTINGS_BACKUP_RETENTION = 5;

async function backupCorruptSettings(home, text) {
  try {
    const dir = path.join(resolveStoreDir(home), 'backups');
    await fs.mkdir(dir, { recursive: true });
    const existing = (await fs.readdir(dir)).filter(name => /^settings-corrupt-.*\.json$/.test(name)).sort();
    for (const name of existing) {
      try {
        if (await fs.readFile(path.join(dir, name), 'utf8') === text) return;
      } catch (error) {
        // keep checking newer files
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(dir, `settings-corrupt-${stamp}-${crypto.randomBytes(2).toString('hex')}.json`);
    await fs.writeFile(dest, text, 'utf8');
    const after = (await fs.readdir(dir)).filter(name => /^settings-corrupt-.*\.json$/.test(name)).sort();
    for (const name of after.slice(0, Math.max(0, after.length - CORRUPT_SETTINGS_BACKUP_RETENTION))) {
      await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  } catch (error) {
    console.warn('[xinluo] could not back up corrupt settings:', error?.message ?? error);
  }
}

function backupCorruptSettingsSync(home, text) {
  try {
    const dir = path.join(resolveStoreDir(home), 'backups');
    fsSync.mkdirSync(dir, { recursive: true });
    const existing = fsSync.readdirSync(dir).filter(name => /^settings-corrupt-.*\.json$/.test(name)).sort();
    for (const name of existing) {
      try {
        if (fsSync.readFileSync(path.join(dir, name), 'utf8') === text) return;
      } catch (error) {
        // keep checking newer files
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(dir, `settings-corrupt-${stamp}-${crypto.randomBytes(2).toString('hex')}.json`);
    fsSync.writeFileSync(dest, text, 'utf8');
    const after = fsSync.readdirSync(dir).filter(name => /^settings-corrupt-.*\.json$/.test(name)).sort();
    for (const name of after.slice(0, Math.max(0, after.length - CORRUPT_SETTINGS_BACKUP_RETENTION))) {
      try {
        fsSync.rmSync(path.join(dir, name), { force: true });
      } catch (error) {
        // best effort retention
      }
    }
  } catch (error) {
    console.warn('[xinluo] could not back up corrupt settings:', error?.message ?? error);
  }
}

export async function readSettings(home = dshHome()) {
  const file = resolveSettingsFile(home);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptySettings();
    throw error;
  }
  try {
    return normalizeSettings(JSON.parse(text));
  } catch (error) {
    await backupCorruptSettings(home, text);
    console.warn('[xinluo] settings.json unreadable, recovered with defaults:', error?.message ?? error);
    return recoveredSettings();
  }
}

/** Synchronous read for the sync session-event handler; missing file means defaults. */
export function readSettingsSync(home = dshHome()) {
  let text;
  try {
    text = fsSync.readFileSync(resolveSettingsFile(home), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptySettings();
    throw error;
  }
  try {
    return normalizeSettings(JSON.parse(text));
  } catch (error) {
    backupCorruptSettingsSync(home, text);
    console.warn('[xinluo] settings.json unreadable, recovered with defaults:', error?.message ?? error);
    return recoveredSettings();
  }
}

async function updateSettingsUnlocked(patch, home = dshHome()) {
  const current = await readSettings(home);
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoCandidates')) {
    if (typeof patch.autoCandidates !== 'boolean') {
      throw new XinluoValidationError(t('storeAutoCandidates'));
    }
    current.autoCandidates = patch.autoCandidates;
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'edgeTypes')) {
    if (patch.edgeTypes === null || typeof patch.edgeTypes !== 'object' || Array.isArray(patch.edgeTypes)) {
      throw new XinluoValidationError(t('storeEdgeTypesShape'));
    }
    for (const [key, value] of Object.entries(patch.edgeTypes)) {
      if (!EDGE_TYPE_KEYS.includes(key)) {
        throw new XinluoValidationError(t('storeEdgeTypeUnknown', { key }));
      }
      if (typeof value !== 'boolean') {
        throw new XinluoValidationError(t('storeEdgeTypeValue', { key }));
      }
      current.edgeTypes[key] = value;
    }
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'renderTheme')) {
    if (!RENDER_THEME_KEYS.includes(patch.renderTheme)) {
      throw new XinluoValidationError(t('storeRenderThemeKeys', { keys: RENDER_THEME_KEYS.join(' / ') }));
    }
    current.renderTheme = patch.renderTheme;
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'memoryStrictness')) {
    if (!MEMORY_STRICTNESS_KEYS.includes(patch.memoryStrictness)) {
      throw new XinluoValidationError(t('storeMemoryStrictnessKeys', { keys: MEMORY_STRICTNESS_KEYS.join(' / ') }));
    }
    current.memoryStrictness = patch.memoryStrictness;
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'language')) {
    if (!LANGUAGE_KEYS.includes(patch.language)) {
      throw new XinluoValidationError(t('storeLanguageKeys', { keys: LANGUAGE_KEYS.join(' / ') }));
    }
    current.language = patch.language;
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'uiLanguage')) {
    if (patch.uiLanguage !== '' && patch.uiLanguage !== 'zh' && patch.uiLanguage !== 'en') {
      throw new XinluoValidationError(t('storeUiLanguage'));
    }
    current.uiLanguage = patch.uiLanguage;
  }
  current.updatedAt = new Date().toISOString();
  current.settingsWarning = '';
  await writeJsonFile(resolveSettingsFile(home), current);
  return current;
}

export async function updateSettings(patch, home = dshHome()) {
  return withStoreWrite(home, () => updateSettingsUnlocked(patch, home));
}

/** Remember which sealed-heart snapshot the last successful 照见 scan covered. */
export async function markShineScan(signature, home = dshHome()) {
  return withStoreWrite(home, async () => {
    const current = await readSettings(home);
    current.shineScanSignature = typeof signature === 'string' ? signature : '';
    current.updatedAt = new Date().toISOString();
    current.settingsWarning = '';
    await writeJsonFile(resolveSettingsFile(home), current);
    return current;
  });
}

/** Restore a full backup (xinluo-backup/v1). The current store is backed up first. */
export async function importBackup(payload, home = dshHome()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.schema !== 'xinluo-backup/v1') {
    throw new XinluoValidationError(t('storeImportFormat'));
  }
  let store;
  try {
    store = assertStoreShape(structuredClone(payload.store));
  } catch (error) {
    throw new XinluoValidationError(t('storeImportStoreInvalid', { message: error.message }));
  }
  let settings;
  if (payload.settings !== undefined) {
    try {
      settings = normalizeSettings(structuredClone(payload.settings));
    } catch (error) {
      throw new XinluoValidationError(t('storeImportSettingsInvalid', { message: error.message }));
    }
  }
  return withStoreWrite(home, async () => {
    const storeFile = resolveStoreFile(home);
    const settingsFile = resolveSettingsFile(home);
    let previousStore = null;
    try {
      previousStore = await fs.readFile(storeFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await writeStore(store, home);
    try {
      if (settings) await writeJsonFile(settingsFile, settings);
    } catch (error) {
      try {
        if (previousStore === null) await fs.rm(storeFile, { force: true });
        else await writeJsonFile(storeFile, JSON.parse(previousStore));
      } catch (rollbackError) {
        throw new Error(`导入失败，且未能恢复原心迹档：${rollbackError.message}`);
      }
      throw error;
    }
    return { state: store, settings: settings ?? await readSettings(home) };
  });
}

export function stateView(state) {
  return {
    ...state,
    empty: state.records.length === 0
      && state.collisions.length === 0
      && (state.neutralRecords || []).length === 0
      && (state.retiredRecords || []).length === 0
      && (state.shineCandidates || []).length === 0
      && (state.conclusionCandidates || []).length === 0
      && (state.conclusions || []).length === 0,
  };
}
