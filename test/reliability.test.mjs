import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// Shorten the lease window before importing the store so the test stays fast.
process.env.XINLUO_STORE_LOCK_STALE_MS = '200';
const {
  acquireStoreLease, addRecord, addShineCandidate, decideConclusionCandidate, importBackup,
  proposeConclusion, readSettings, readSettingsSync, readStore, resolveStoreDir, resolveSettingsFile, resolveStoreFile,
  updateSettings, writeStore,
} = await import('../lib/store.js');

async function makeHome(prefix) {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  return fs.mkdtemp(path.join(scratch, prefix));
}

test('store lease: heartbeat protects a live slow writer, dead stale locks are taken over, release is owner-fenced', async () => {
  const home = await makeHome('xinluo-lease-test-');
  try {
    const dir = resolveStoreDir(home);
    const lockFile = path.join(dir, '.store-write.lock');
    const release = await acquireStoreLease(home);
    const owner = JSON.parse(await fs.readFile(lockFile, 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.equal(typeof owner.token, 'string');

    await new Promise(resolve => setTimeout(resolve, 350));
    const info = await fs.stat(lockFile);
    assert.ok(Date.now() - info.mtimeMs < 200, 'heartbeat should keep the lock fresh during a slow write');

    let secondAcquired = false;
    const secondPromise = acquireStoreLease(home).then(async (releaseSecond) => {
      secondAcquired = true;
      return releaseSecond;
    });
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(secondAcquired, false, 'a live owner must not lose its lease even past the stale window');
    await release();
    const releaseSecond = await secondPromise;
    assert.equal(secondAcquired, true);
    await releaseSecond();

    // A lock left behind by a dead process can be taken over once stale.
    await fs.writeFile(lockFile, JSON.stringify({
      pid: 999999, token: 'dead-owner', startedAt: new Date().toISOString(),
    }), 'utf8');
    const past = new Date(Date.now() - 5000);
    await fs.utimes(lockFile, past, past);
    const releaseThird = await acquireStoreLease(home);
    assert.equal(JSON.parse(await fs.readFile(lockFile, 'utf8')).pid, process.pid);
    await releaseThird();

    // Release must not delete a lock token that is no longer ours.
    const releaseFourth = await acquireStoreLease(home);
    await fs.writeFile(lockFile, JSON.stringify({
      pid: process.pid, token: 'another-writer', startedAt: new Date().toISOString(),
    }), 'utf8');
    await releaseFourth();
    const stillThere = JSON.parse(await fs.readFile(lockFile, 'utf8'));
    assert.equal(stillThere.token, 'another-writer', 'a fenced-out release must leave the other writer alone');
    await fs.rm(lockFile, { force: true });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('settings: auto-draft defaults off, explicit on/off is preserved, legacy nodeStyle is ignored', async () => {
  const home = await makeHome('xinluo-settings-default-test-');
  try {
    assert.equal((await readSettings(home)).autoCandidates, false);
    assert.equal(readSettingsSync(home).autoCandidates, false);
    await updateSettings({ autoCandidates: true }, home);
    assert.equal((await readSettings(home)).autoCandidates, true);
    assert.equal(readSettingsSync(home).autoCandidates, true);
    await updateSettings({ autoCandidates: false }, home);
    assert.equal((await readSettings(home)).autoCandidates, false);
    assert.equal(readSettingsSync(home).autoCandidates, false);

    const file = resolveSettingsFile(home);
    await fs.writeFile(file, JSON.stringify({
      schema: 'xinluo-settings/v0',
      autoCandidates: false,
      edgeTypes: { collision: true, object: true, taste: false, source: true },
      renderTheme: 'ink',
      nodeStyle: 'plum',
      updatedAt: '2026-12-27T00:00:00.000Z',
    }), 'utf8');
    const legacy = await readSettings(home);
    assert.equal(legacy.autoCandidates, false);
    assert.equal(legacy.renderTheme, 'ink');
    assert.equal(legacy.edgeTypes.taste, false);
    assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'nodeStyle'), false);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('a corrupt store is backed up by hash and restored from the latest valid backup', async () => {
  const home = await makeHome('xinluo-store-corrupt-test-');
  try {
    const first = (await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。', alternatives: [] }, home)).record;
    await addRecord({ taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。', alternatives: [] }, home);
    const storeFile = path.join(resolveStoreDir(home), 'store.json');
    const backupDir = path.join(resolveStoreDir(home), 'backups');
    await fs.writeFile(storeFile, '{corrupted', 'utf8');
    const recovered = await readStore(home);
    assert.equal(recovered.records.length, 1);
    assert.equal(recovered.records[0].id, first.id, 'recovery must use the previous good snapshot');
    const backups = await fs.readdir(backupDir);
    const corrupt = backups.filter(name => name.startsWith('store-corrupt-'));
    assert.equal(corrupt.length, 1, 'the unreadable file is kept once under backups');
    assert.equal(await fs.readFile(path.join(backupDir, corrupt[0]), 'utf8'), '{corrupted');
    const restored = JSON.parse(await fs.readFile(storeFile, 'utf8'));
    assert.equal(restored.records.length, 1, 'the good snapshot is written back to store.json');
    await readStore(home);
    assert.equal((await fs.readdir(backupDir)).filter(name => name.startsWith('store-corrupt-')).length, 1);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('settings: a corrupt settings file is backed up, recovered fail-closed, and can be saved again', async () => {
  const home = await makeHome('xinluo-settings-corrupt-test-');
  try {
    const file = resolveSettingsFile(home);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{corrupted', 'utf8');
    const recovered = await readSettings(home);
    assert.equal(recovered.autoCandidates, false, 'recovered settings must not auto-enable model calls');
    assert.match(recovered.settingsWarning, /损坏/);
    const backupDir = path.join(resolveStoreDir(home), 'backups');
    const backups = (await fs.readdir(backupDir)).filter(name => name.startsWith('settings-corrupt-'));
    assert.ok(backups.length >= 1, 'the corrupt file should be kept in backups');
    assert.equal(await fs.readFile(path.join(backupDir, backups[0]), 'utf8'), '{corrupted');

    const syncRecovered = readSettingsSync(home);
    assert.equal(syncRecovered.autoCandidates, false);
    assert.match(syncRecovered.settingsWarning, /损坏/);

    for (let index = 0; index < 5; index += 1) await readSettings(home);
    const afterRepeats = (await fs.readdir(backupDir)).filter(name => name.startsWith('settings-corrupt-'));
    assert.equal(afterRepeats.length, 1, 'reading the same corrupt file must not pile up duplicate backups');
    await fs.writeFile(file, '{another-corrupt', 'utf8');
    await readSettings(home);
    const afterDifferent = (await fs.readdir(backupDir)).filter(name => name.startsWith('settings-corrupt-'));
    assert.equal(afterDifferent.length, 2);
    for (let index = 0; index < 8; index += 1) {
      await fs.writeFile(file, `{corrupt-${index}`, 'utf8');
      await readSettings(home);
    }
    const afterMany = (await fs.readdir(backupDir)).filter(name => name.startsWith('settings-corrupt-'));
    assert.ok(afterMany.length <= 5, 'corrupt settings backups must be capped');

    const saved = await updateSettings({ autoCandidates: true, renderTheme: 'ink' }, home);
    assert.equal(saved.autoCandidates, true);
    assert.equal(saved.renderTheme, 'ink');
    assert.equal(saved.settingsWarning, '');
    const reread = await readSettings(home);
    assert.equal(reread.autoCandidates, true);
    assert.equal(reread.renderTheme, 'ink');
    assert.equal(reread.settingsWarning, '');
    assert.equal((await readStore(home)).records.length, 0);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('dismissed shine pairs cool off after the cooldown instead of being blocked forever', async () => {
  const home = await makeHome('xinluo-dismiss-cooldown-test-');
  try {
    const a = (await addRecord({ taste: '先看过程', domain: '验收', objects: ['首页'], decision: '先摆事实。' }, home)).record;
    const b = (await addRecord({ taste: '先给答案', domain: '验收', objects: ['首页'], decision: '先给答案。' }, home)).record;
    const created = await addShineCandidate({ title: '先看过程还是先给答案', recordIds: [a.id, b.id], note: '相左' }, home);
    assert.equal(created.created, true);
    const dissolved = await proposeConclusion({
      shineId: created.candidate.id, kind: 'dissolve', summary: '两者其实并不互斥。', title: '解除照见',
    }, home);
    await decideConclusionCandidate(dissolved.conclusion.id, 'confirm', home);
    const blocked = await addShineCandidate({ title: '再来一次', recordIds: [a.id, b.id], note: '相左' }, home);
    assert.equal(blocked.created, false);
    assert.equal(blocked.skipped, 'dismissed');
    const state = await readStore(home);
    state.dismissedShines[0].dismissedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    await writeStore(state, home);
    const later = await addShineCandidate({ title: '冷却后重提', recordIds: [b.id, a.id], note: '相左' }, home);
    assert.equal(later.created, true, 'a dismissed pair may be proposed again after the cooldown');
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('import rejects malformed record entries before touching the current store or settings', async () => {
  const home = await makeHome('xinluo-import-shape-test-');
  try {
    await addRecord({ taste: '先留白', domain: '首页', objects: ['首页'], decision: '首页要留白。' }, home);
    await updateSettings({ autoCandidates: true, renderTheme: 'plum' }, home);
    const beforeStore = await fs.readFile(resolveStoreFile(home), 'utf8');
    const beforeSettings = await fs.readFile(resolveSettingsFile(home), 'utf8');
    const backup = {
      schema: 'xinluo-backup/v1',
      store: { schema: 'xinluo-store/v0', records: [null, { id: 'broken-no-status' }], collisions: [] },
      settings: { schema: 'xinluo-settings/v0', autoCandidates: false },
    };
    await assert.rejects(() => importBackup(backup, home), /备份里的心迹库不合法/);
    assert.equal(await fs.readFile(resolveStoreFile(home), 'utf8'), beforeStore);
    assert.equal(await fs.readFile(resolveSettingsFile(home), 'utf8'), beforeSettings);
    assert.equal((await readStore(home)).records.length, 1);
    assert.equal((await readSettings(home)).autoCandidates, true);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('import restores the previous store if writing the imported settings fails', async () => {
  const home = await makeHome('xinluo-import-rollback-test-');
  try {
    await addRecord({ taste: '先留白', domain: '首页', objects: ['首页'], decision: '首页要留白。' }, home);
    const beforeStore = await fs.readFile(resolveStoreFile(home), 'utf8');
    await fs.rm(resolveSettingsFile(home), { force: true });
    await fs.mkdir(resolveSettingsFile(home), { recursive: true });
    const backup = {
      schema: 'xinluo-backup/v1',
      store: { schema: 'xinluo-store/v0', records: [], collisions: [] },
      settings: { schema: 'xinluo-settings/v0', autoCandidates: false },
    };
    await assert.rejects(() => importBackup(backup, home));
    assert.equal(await fs.readFile(resolveStoreFile(home), 'utf8'), beforeStore,
      'a failed settings write must not leave the imported store in place');
    assert.equal((await readStore(home)).records.length, 1);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
