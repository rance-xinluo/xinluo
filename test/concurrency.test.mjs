import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  addRecord,
  readSettings,
  readStore,
  resolveStoreDir,
  updateSettings,
} from '../lib/store.js';

test('xinluo store: concurrent read-modify-writes do not lose records', async () => {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  const home = await fs.mkdtemp(path.join(scratch, 'xinluo-lock-test-'));
  try {
    const count = 20;
    await Promise.all(Array.from({ length: count }, (_, index) => addRecord({
      taste: [`并发心印 ${index}`],
      domain: '并发测试',
      objects: [`物 ${index}`],
      decision: `第 ${index} 条定见，不能被覆盖。`,
    }, home)));
    const store = await readStore(home);
    assert.equal(store.records.length, count);
    assert.equal(new Set(store.records.map(record => record.taste[0])).size, count);

    const dir = resolveStoreDir(home);
    const backups = (await fs.readdir(path.join(dir, 'backups')))
      .filter(name => /^store-.*\.json$/.test(name));
    assert.ok(backups.length > 0, 'a pre-write backup should exist');
    assert.ok(backups.length <= 20, 'backup retention should be capped at 20');
    const newest = JSON.parse(await fs.readFile(path.join(dir, 'backups', backups.sort().at(-1)), 'utf8'));
    assert.equal(newest.schema, 'xinluo-store/v0');
    assert.ok(newest.records.length < count);
    await assert.rejects(() => fs.access(path.join(dir, '.store-write.lock')));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('xinluo store: concurrent settings patches do not overwrite each other', async () => {
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  const home = await fs.mkdtemp(path.join(scratch, 'xinluo-settings-lock-test-'));
  try {
    await Promise.all([
      updateSettings({ renderTheme: 'stars' }, home),
      updateSettings({ edgeTypes: { taste: false } }, home),
      updateSettings({ autoCandidates: true }, home),
    ]);
    const settings = await readSettings(home);
    assert.equal(settings.renderTheme, 'stars');
    assert.equal(settings.edgeTypes.taste, false);
    assert.equal(settings.autoCandidates, true);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
