import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  normalizeLanguage, resolveHostLanguage, setHostLanguageResolver,
  hostLanguage, translate, t,
} from '../lib/i18n.js';
import { emptySettings, updateSettings, readSettings } from '../lib/store.js';

test('xinluo i18n: language normalization and auto resolution', () => {
  assert.equal(normalizeLanguage('zh'), 'zh');
  assert.equal(normalizeLanguage('zh-CN'), 'zh');
  assert.equal(normalizeLanguage('en'), 'en');
  assert.equal(normalizeLanguage('en-US'), 'en');
  assert.equal(normalizeLanguage('auto'), null);
  assert.equal(normalizeLanguage(''), null);
  assert.equal(normalizeLanguage('fr'), null);
  assert.equal(normalizeLanguage(undefined), null);

  // explicit setting wins over everything
  assert.equal(resolveHostLanguage({ language: 'en', uiLanguage: 'zh' }, 'zh'), 'en');
  assert.equal(resolveHostLanguage({ language: 'zh', uiLanguage: 'en' }, 'en'), 'zh');
  // auto: client mirror first, then DSH preference, then zh
  assert.equal(resolveHostLanguage({ language: 'auto', uiLanguage: 'en' }, 'zh'), 'en');
  assert.equal(resolveHostLanguage({ language: 'auto', uiLanguage: '' }, 'en-US'), 'en');
  assert.equal(resolveHostLanguage({ language: 'auto', uiLanguage: '' }, ''), 'zh');
  assert.equal(resolveHostLanguage({}, null), 'zh');
  assert.equal(resolveHostLanguage(undefined, undefined), 'zh');
});

test('xinluo i18n: translate interpolation and fallback', () => {
  setHostLanguageResolver(() => 'en');
  assert.equal(hostLanguage(), 'en');
  assert.equal(t('errUiLanguage'), 'uiLanguage accepts only zh or en.');
  assert.equal(translate('zh', 'errUiLanguage'), 'uiLanguage 只接受 zh 或 en。');
  assert.equal(translate('en', 'missingKey'), 'missingKey');
  setHostLanguageResolver(null);
  assert.equal(hostLanguage(), 'zh');
});

test('xinluo i18n: settings persist language and uiLanguage', async () => {
  const oldHome = process.env.DSH_HOME;
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  const home = await fs.mkdtemp(path.join(scratch, 'xinluo-i18n-'));
  process.env.DSH_HOME = home;
  try {
    const defaults = emptySettings();
    assert.equal(defaults.language, 'auto');
    assert.equal(defaults.uiLanguage, '');

    let settings = await updateSettings({ language: 'en', uiLanguage: 'zh' }, home);
    assert.equal(settings.language, 'en');
    assert.equal(settings.uiLanguage, 'zh');
    settings = await readSettings(home);
    assert.equal(settings.language, 'en');
    assert.equal(settings.uiLanguage, 'zh');

    settings = await updateSettings({ language: 'auto', uiLanguage: '' }, home);
    assert.equal(settings.language, 'auto');
    assert.equal(settings.uiLanguage, '');

    await assert.rejects(() => updateSettings({ language: 'fr' }, home), /language/);
    await assert.rejects(() => updateSettings({ uiLanguage: 'de' }, home), /uiLanguage/);

    // a corrupt settings.json fails closed to defaults; a foreign uiLanguage
    // value normalizes away without throwing
    const file = path.join(home, 'xinluo', 'settings.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    raw.uiLanguage = 'de-DE';
    raw.language = 'bogus';
    await fs.writeFile(file, JSON.stringify(raw), 'utf8');
    const recovered = await readSettings(home);
    assert.equal(recovered.language, 'auto');
    assert.equal(recovered.autoCandidates, false, 'corrupt settings fail closed');
    assert.equal(recovered.uiLanguage, '');
    raw.language = 'auto';
    await fs.writeFile(file, JSON.stringify(raw), 'utf8');
    const sanitized = await readSettings(home);
    assert.equal(sanitized.uiLanguage, '');
    assert.equal(sanitized.language, 'auto');
  } finally {
    process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  }
});