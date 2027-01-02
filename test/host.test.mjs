import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { apply } from '../index.js';
import { addCandidates, addRecord, addShineCandidate, resolveStoreFile } from '../lib/store.js';

test('xinluo host: empty state, seal one 心迹, read it back, reject bad input', async () => {
  const oldHome = process.env.DSH_HOME;
  const scratch = path.join(os.tmpdir(), 'xinluo-tests');
  await fs.mkdir(scratch, { recursive: true });
  const home = await fs.mkdtemp(path.join(scratch, 'xinluo-test-'));
  process.env.DSH_HOME = home;

  const routes = new Map();
  const cleanups = [];
  const registeredTools = [];
  const fakeCtx = {
    effect(fn) {
      cleanups.push(fn());
    },
    on() {
      return () => {};
    },
    tools: {
      register(tool) {
        registeredTools.push(tool.name);
        return () => {};
      },
    },
    webServer: {
      register(route) {
        assert.equal(routes.has(route.path), false, 'route must be unique');
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  apply(fakeCtx);
  assert.deepEqual(registeredTools, [
    'xinluo_recall', 'xinluo_review', 'xinluo_thread_link', 'xinluo_thread_conclude', 'xinluo_thread_new_shine',
  ]);
  assert.deepEqual([...routes.keys()].sort(), [
    '/xinluo/api/conclusion/decide',
    '/xinluo/api/decide',
    '/xinluo/api/export',
    '/xinluo/api/import',
    '/xinluo/api/locale',
    '/xinluo/api/records',
    '/xinluo/api/scope/induct',
    '/xinluo/api/settings',
    '/xinluo/api/shine/decide',
    '/xinluo/api/shine/judge',
    '/xinluo/api/shine/opinion',
    '/xinluo/api/state',
  ]);

  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const route = routes.get(pathname);
      if (!route) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      await route.handler(req, res);
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error?.stack ?? error));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const initial = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(initial.ok, true);
    assert.equal(initial.data.empty, true);
    assert.equal(initial.data.storage, 'dsh');
    assert.equal(initial.data.records.length, 0);
    assert.equal(initial.data.collisions.length, 0);
    assert.equal(initial.data.settings.autoCandidates, false, 'auto-draft is off by default');
    assert.deepEqual(initial.data.settings.edgeTypes, {
      collision: true, object: true, taste: true, source: true,
    });
    assert.equal(initial.data.settings.renderTheme, 'plum');
    assert.equal(initial.data.settings.language, 'auto', 'host output language follows the system by default');
    assert.equal(initial.data.settings.uiLanguage, '');
    assert.equal(Object.prototype.hasOwnProperty.call(initial.data.settings, 'nodeStyle'), false);
    assert.match(initial.data.dataDir, /xinluo$/);
    const exportedResponse = await fetch(`${base}/xinluo/api/export`);
    assert.equal(exportedResponse.status, 200);
    assert.match(exportedResponse.headers.get('content-disposition') ?? '', /xinluo-backup-.*\.json/);
    const exported = await exportedResponse.json();
    assert.equal(exported.schema, 'xinluo-backup/v1');
    assert.equal(exported.store.records.length, 0);
    assert.equal(exported.settings.renderTheme, 'plum');

    const created = await fetch(`${base}/xinluo/api/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        taste: '先看过程，再看结论',
        domain: '心络',
        objects: ['节点详情', '碰撞年轮'],
        decision: '点击一枚心印，先看它的切磋年轮。',
        alternatives: ['只看静态决策卡'],
      }),
    });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.state.records.length, 1);
    const record = body.data.state.records[0];
    assert.equal(body.data.addedRecordId, record.id);
    assert.deepEqual(record.taste, ['先看过程，再看结论']);
    assert.equal(record.domain, '心络');
    assert.deepEqual(record.objects, ['节点详情', '碰撞年轮']);
    assert.equal(record.decision, '点击一枚心印，先看它的切磋年轮。');
    assert.deepEqual(record.alternatives, ['只看静态决策卡']);
    assert.equal(record.status, '用户拍板');
    assert.deepEqual(record.ledgerRefs, []);
    assert.deepEqual(record.collisionIds, []);
    assert.deepEqual(record.recurrences, []);

    const onDisk = JSON.parse(await fs.readFile(resolveStoreFile(home), 'utf8'));
    assert.equal(onDisk.schema, 'xinluo-store/v0');
    assert.equal(onDisk.records.length, 1);

    const again = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(again.data.empty, false);
    assert.equal(again.data.records[0].id, record.id);

    const settingsResponse = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoCandidates: true }),
    });
    assert.equal(settingsResponse.status, 200);
    const settingsBody = await settingsResponse.json();
    assert.equal(settingsBody.data.settings.autoCandidates, true);
    const withSettings = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(withSettings.data.settings.autoCandidates, true);

    const edgeSettingsResponse = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ edgeTypes: { taste: false } }),
    });
    assert.equal(edgeSettingsResponse.status, 200);
    const edgeSettings = await edgeSettingsResponse.json();
    assert.equal(edgeSettings.data.settings.edgeTypes.taste, false);
    assert.equal(edgeSettings.data.settings.edgeTypes.object, true);
    assert.equal(edgeSettings.data.settings.autoCandidates, true);
    const edgeReadback = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(edgeReadback.data.settings.edgeTypes.taste, false);
    assert.equal(edgeReadback.data.settings.edgeTypes.collision, true);

    const localeResponse = await fetch(`${base}/xinluo/api/locale`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uiLanguage: 'en' }),
    });
    assert.equal(localeResponse.status, 200);
    assert.equal((await localeResponse.json()).data.settings.uiLanguage, 'en');
    const localeReadback = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(localeReadback.data.settings.uiLanguage, 'en');
    const localeBad = await fetch(`${base}/xinluo/api/locale`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uiLanguage: 'fr' }),
    });
    assert.equal(localeBad.status, 400);
    const languageResponse = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: 'en' }),
    });
    assert.equal(languageResponse.status, 200);
    assert.equal((await languageResponse.json()).data.settings.language, 'en');
    const languageReadback = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(languageReadback.data.settings.language, 'en');
    const languageBad = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: 'fr' }),
    });
    assert.equal(languageBad.status, 400);
    const themeResponse = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ renderTheme: 'vivid' }),
    });
    assert.equal(themeResponse.status, 200);
    assert.equal((await themeResponse.json()).data.settings.renderTheme, 'vivid');
    const themeReadback = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(themeReadback.data.settings.renderTheme, 'vivid');
    const rippleResponse = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ renderTheme: 'ripple' }),
    });
    assert.equal(rippleResponse.status, 200);
    assert.equal((await rippleResponse.json()).data.settings.renderTheme, 'ripple');
    for (const theme of ['board', 'stars', 'taiji']) {
      const nextThemeResponse = await fetch(`${base}/xinluo/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ renderTheme: theme }),
      });
      assert.equal(nextThemeResponse.status, 200);
      assert.equal((await nextThemeResponse.json()).data.settings.renderTheme, theme);
    }
    const badTheme = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ renderTheme: 'neon' }),
    });
    assert.equal(badTheme.status, 400);
    assert.match((await badTheme.json()).error, /taiji/, 'theme error should list all seven themes');
    const legacyNodeStyleResponse = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeStyle: 'plum' }),
    });
    assert.equal(legacyNodeStyleResponse.status, 200);
    assert.equal('nodeStyle' in (await legacyNodeStyleResponse.json()).data.settings, false);
    const badEdgeType = await fetch(`${base}/xinluo/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ edgeTypes: { nope: true } }),
    });
    assert.equal(badEdgeType.status, 400);

    const added = await addCandidates([
      {
        input: {
          taste: '别把品味存成模型的缓存', domain: 'DSH 插件', objects: ['心络存储'],
          decision: '一份存储、一套 schema。', alternatives: ['按模型分库'],
        },
        source: { sessionId: 's-1', turn: 1, provider: 'p', model: 'm', evidence: '模型只当提案者' },
      },
      {
        input: {
          taste: '状态先于条目', domain: '心络', objects: ['待落印'],
          decision: '初拟先审阅，不直接成为约束。', alternatives: ['自动落印'],
        },
        source: { sessionId: 's-1', turn: 1, provider: 'p', model: 'm', evidence: '用户落印才算' },
      },
    ]);
    assert.equal(added.added, 2);
    const pending = added.state.records.filter(item => item.status === '初拟');
    assert.equal(pending.length, 2);
    const confirmed = await fetch(`${base}/xinluo/api/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pending[0].id, decision: 'confirm' }),
    });
    assert.equal(confirmed.status, 200);
    assert.equal((await confirmed.json()).data.status, '用户拍板');
    const extraRecord = await addRecord({
      taste: '另一枚用于照见的心印', domain: '心络', objects: ['照见候选'],
      decision: '照见组合要换成独立的一对。', alternatives: [],
    }, home);
    const shineCandidate = await addShineCandidate({
      title: '先看过程，还是先有答案',
      recordIds: [record.id, extraRecord.record.id],
      note: 'AI 判词：同题互斥，不能同真。',
    });
    assert.equal(shineCandidate.created, true);
    const shineCandidateState = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(shineCandidateState.data.shineCandidates.length, 1);
    const shineDeferred = await fetch(`${base}/xinluo/api/shine/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shineCandidate.candidate.id, decision: 'defer' }),
    });
    assert.equal(shineDeferred.status, 200);
    const shineDeferredBody = await shineDeferred.json();
    assert.equal(shineDeferredBody.data.decision, 'defer');
    assert.equal(shineDeferredBody.data.state.shineCandidates.length, 1);
    assert.ok(shineDeferredBody.data.state.shineCandidates[0].deferredAt);
    const shineOpinion = await fetch(`${base}/xinluo/api/shine/opinion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shineCandidate.candidate.id, opinion: '先分清语境，再谈听谁的。' }),
    });
    assert.equal(shineOpinion.status, 200);
    assert.equal((await shineOpinion.json()).data.candidate.userOpinion, '先分清语境，再谈听谁的。');
    const shineConfirmed = await fetch(`${base}/xinluo/api/shine/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shineCandidate.candidate.id, decision: 'pick-a' }),
    });
    assert.equal(shineConfirmed.status, 200);
    const shineConfirmedBody = await shineConfirmed.json();
    assert.equal(shineConfirmedBody.data.decision, 'pick-a');
    assert.equal(shineConfirmedBody.data.state.shineCandidates.length, 0);
    assert.equal(shineConfirmedBody.data.state.collisions.length, 1);
    assert.ok(shineConfirmedBody.data.state.collisions.some(collision => collision.note === 'AI 判词：同题互斥，不能同真。'));
    assert.equal(shineConfirmedBody.data.state.conclusions.length, 1);
    assert.equal(shineConfirmedBody.data.state.conclusions[0].kind, 'pick-a');
    assert.equal(shineConfirmedBody.data.state.conclusions[0].winnerId, record.id);
    assert.equal(shineConfirmedBody.data.state.conclusions[0].loserId, extraRecord.record.id);
    assert.equal(shineConfirmedBody.data.winnerId, record.id);
    assert.equal(shineConfirmedBody.data.loserId, extraRecord.record.id);
    assert.equal(shineConfirmedBody.data.state.records.some(item => item.id === extraRecord.record.id), false);
    assert.equal(shineConfirmedBody.data.state.retiredRecords.some(item => item.id === extraRecord.record.id), true);
    assert.match(shineConfirmedBody.data.state.retiredRecords[0].retiredReason, /取正论/);
    const chosenCollision = shineConfirmedBody.data.state.collisions
      .find(collision => collision.note === 'AI 判词：同题互斥，不能同真。');
    assert.equal(chosenCollision.conclusionId, shineConfirmedBody.data.conclusionId);
    assert.equal(chosenCollision.winnerId, record.id);
    assert.equal(chosenCollision.loserId, extraRecord.record.id);
    const rejected = await fetch(`${base}/xinluo/api/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: pending[1].id, decision: 'reject' }),
    });
    assert.equal(rejected.status, 200);
    assert.equal((await rejected.json()).data.status, '用户否决');
    const neutralAdded = await addCandidates([
      {
        input: { taste: '持中候选', domain: '心络', objects: ['持中'], decision: '这次是中性意见。' },
        source: { sessionId: 's-neutral', turn: 1 },
      },
    ], home);
    const neutralId = neutralAdded.state.records.find(record => record.status === '初拟').id;
    const neutralResponse = await fetch(`${base}/xinluo/api/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: neutralId, decision: 'neutral' }),
    });
    assert.equal(neutralResponse.status, 200);
    const neutralBody = await neutralResponse.json();
    assert.equal(neutralBody.data.status, '持中');
    const neutralState = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(neutralState.data.records.some(record => record.id === neutralId), false);
    assert.equal(neutralState.data.neutralRecords.some(record => record.id === neutralId), true);
    const missing = await fetch(`${base}/xinluo/api/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'not-there', decision: 'confirm' }),
    });
    assert.equal(missing.status, 404);

    const bad = await fetch(`${base}/xinluo/api/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taste: '', domain: '心络', decision: '', objects: [] }),
    });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.ok, false);
    assert.match(badBody.error, /心印/);

    const wrongMethod = await fetch(`${base}/xinluo/api/records`);
    assert.equal(wrongMethod.status, 405);

    const crossOriginGet = await fetch(`${base}/xinluo/api/state`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossOriginGet.status, 403);
    const crossSiteGet = await fetch(`${base}/xinluo/api/state`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteGet.status, 403);
    const textPost = await fetch(`${base}/xinluo/api/records`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ taste: '跨源', domain: '接口', decision: '不该写进来。', objects: ['首页'] }),
    });
    assert.equal(textPost.status, 415);
    const foreignPost = await fetch(`${base}/xinluo/api/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ taste: '跨源', domain: '接口', decision: '不该写进来。', objects: ['首页'] }),
    });
    assert.equal(foreignPost.status, 403);
    const sameOriginPost = await fetch(`${base}/xinluo/api/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: base },
      body: JSON.stringify({ id: 'not-there', decision: 'confirm' }),
    });
    assert.equal(sameOriginPost.status, 404, 'a same-origin JSON write should reach the handler');

    const imported = await fetch(`${base}/xinluo/api/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exported),
    });
    assert.equal(imported.status, 200);
    const importedBody = await imported.json();
    assert.equal(importedBody.ok, true);
    assert.equal(importedBody.data.state.records.length, 0, 'import restores the backup archive');
    const afterImport = await fetch(`${base}/xinluo/api/state`).then(response => response.json());
    assert.equal(afterImport.data.records.length, 0);
    const badImport = await fetch(`${base}/xinluo/api/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schema: 'something-else' }),
    });
    assert.equal(badImport.status, 400);
    assert.equal(routes.has('/xinluo/api/state'), true);
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    await Promise.all(cleanups.map(cleanup => Promise.resolve(cleanup?.()).catch(() => {})));
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
