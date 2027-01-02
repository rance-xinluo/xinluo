import {
  XinluoValidationError,
  XinluoNotFoundError,
  addRecord,
  addShineOpinion,
  decideConclusionCandidate,
  decideShineCandidate,
  decideRecord,
  dshHome,
  importBackup,
  readStore,
  readSettings,
  registerInducedScope,
  resolveStoreDir,
  stateView,
  updateSettings,
} from './store.js';
import { runScopeInduction } from './induct.js';
import { clearPendingExtractions, createAuxiliaryTask, noteCaptureSwitch } from './capture.js';
import { requestShineScan, runShineRejudge } from './shine.js';
import { t } from './i18n.js';

const JSON_LIMIT = 64 * 1024;
const IMPORT_JSON_LIMIT = 8 * 1024 * 1024;

class BodyTooLargeError extends Error {}

class RequestBoundaryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Defense in depth for the plugin's own HTTP surface. DSH also protects these
 * routes with auth/origin checks, but the plugin must not rely on that alone.
 */
function assertRequestBoundary(req) {
  const site = typeof req.headers?.['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new RequestBoundaryError(403, t('errCrossOrigin'));
  }
  const origin = req.headers?.origin;
  if (origin !== undefined) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch (error) {
      originHost = '';
    }
    const requestHost = typeof req.headers?.host === 'string' ? req.headers.host : '';
    if (!originHost || !requestHost || originHost.toLowerCase() !== requestHost.toLowerCase()) {
      throw new RequestBoundaryError(403, t('errCrossOrigin'));
    }
  }
  if (req.method === 'POST') {
    const type = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      throw new RequestBoundaryError(415, t('errJsonOnly'));
    }
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, limit = JSON_LIMIT) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new BodyTooLargeError(t('errBodyTooLarge'));
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new XinluoValidationError(t('errJsonObject'));
    }
    return parsed;
  } catch (error) {
    if (error instanceof XinluoValidationError) throw error;
    throw new XinluoValidationError(t('errJsonUnparseable'));
  }
}

async function handleState(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD');
    sendJson(res, 405, { ok: false, error: t('errGetOnly') });
    return;
  }
  const state = await readStore();
  const settings = await readSettings();
  sendJson(res, 200, {
    ok: true,
    data: {
      ...stateView(state),
      settings,
      storage: 'dsh',
      dataDir: resolveStoreDir(dshHome()),
    },
  });
}

async function handleAddRecord(ctx, req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  const { state, record } = await addRecord(input);
  requestShineScan(ctx);
  sendJson(res, 200, {
    ok: true,
    data: { state: stateView(state), addedRecordId: record.id },
  });
}

async function handleDecide(ctx, req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new XinluoValidationError(t('errRecordIdMissing'));
  }
  if (!['confirm', 'reject', 'neutral'].includes(input.decision)) {
    throw new XinluoValidationError(t('errDecisionConfirmNeutral'));
  }
  const { state, record } = await decideRecord(input.id.trim(), input.decision);
  if (input.decision === 'confirm') requestShineScan(ctx);
  sendJson(res, 200, {
    ok: true,
    data: { state: stateView(state), recordId: record.id, status: record.status },
  });
}

async function handleShineOpinion(ctx, req, res, taskHandle) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new XinluoValidationError(t('errShineIdMissing'));
  }
  const result = await addShineOpinion(input.id.trim(), input.opinion);
  let state = result.state;
  let candidate = result.candidate;
  let rejudged = false;
  let conclusion = null;
  let rejudgeError = '';
  try {
    const judged = await runShineRejudge(ctx, input.id.trim(), { taskHandle });
    rejudged = true;
    conclusion = judged.conclusion;
    state = judged.state;
  } catch (error) {
    rejudgeError = String(error?.message ?? error);
    console.warn('[xinluo] shine opinion saved, but rejudge failed:', rejudgeError);
    const fresh = await readStore();
    state = fresh;
    candidate = fresh.shineCandidates.find(item => item.id === input.id.trim()) || candidate;
  }
  sendJson(res, 200, {
    ok: true,
    data: {
      state: stateView(state),
      candidate: candidate || null,
      rejudged,
      conclusion: conclusion ? {
        id: conclusion.id,
        kind: conclusion.kind,
        title: conclusion.title,
        summary: conclusion.summary,
      } : null,
      ...(rejudgeError ? { rejudgeError } : {}),
    },
  });
}

async function handleShineJudge(ctx, req, res, taskHandle) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new XinluoValidationError(t('errShineIdMissing'));
  }
  const id = input.id.trim();
  try {
    const judged = await runShineRejudge(ctx, id, { taskHandle, blind: true });
    sendJson(res, 200, {
      ok: true,
      data: {
        state: stateView(judged.state),
        rejudged: true,
        conclusion: {
          id: judged.conclusion.id,
          kind: judged.conclusion.kind,
          title: judged.conclusion.title,
          summary: judged.conclusion.summary,
        },
      },
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    console.warn('[xinluo] blind judge failed:', message);
    const fresh = await readStore();
    sendJson(res, 200, {
      ok: true,
      data: {
        state: stateView(fresh),
        rejudged: false,
        conclusion: null,
        rejudgeError: message,
      },
    });
  }
}

async function handleConclusionDecide(ctx, req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new XinluoValidationError(t('errConclusionIdMissing'));
  }
  if (input.decision !== 'confirm' && input.decision !== 'reject') {
    throw new XinluoValidationError(t('errDecisionConfirmReject'));
  }
  const result = await decideConclusionCandidate(input.id.trim(), input.decision);
  if (input.decision === 'confirm') requestShineScan(ctx);
  sendJson(res, 200, { ok: true, data: { ...result, state: stateView(result.state) } });
}

async function handleInductScope(ctx, req, res, taskHandle) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  const taste = typeof input.taste === 'string' ? input.taste.trim() : '';
  const decision = typeof input.decision === 'string' ? input.decision.trim() : '';
  if (!taste) throw new XinluoValidationError(t('errTasteRequired'));
  if (!decision) throw new XinluoValidationError(t('errDecisionRequired'));
  const textList = value => (Array.isArray(value) ? value : [])
    .map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  const draft = {
    taste: taste.slice(0, 100),
    decision: decision.slice(0, 1200),
    alternatives: textList(input.alternatives).slice(0, 8),
    project: typeof input.project === 'string' ? input.project.trim().slice(0, 80) : '',
    domain: typeof input.domain === 'string' ? input.domain.trim().slice(0, 80) : '',
    objects: textList(input.objects).slice(0, 8),
  };
  const state = await readStore();
  let suggestion;
  try {
    suggestion = await runScopeInduction(ctx, state, draft, { taskHandle });
  } catch (error) {
    throw new XinluoValidationError(String(error?.message ?? error));
  }
  const adopted = await registerInducedScope(suggestion);
  sendJson(res, 200, { ok: true, data: { suggestion: adopted.scope, grew: adopted.grew } });
}

async function handleSettings(ctx, req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    sendJson(res, 200, { ok: true, data: { settings: await readSettings() } });
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('allow', 'GET, HEAD, POST');
    sendJson(res, 405, { ok: false, error: t('errGetOrPost') });
    return;
  }
  const input = await readJsonBody(req);
  const settings = await updateSettings(input);
  if (typeof input.autoCandidates === 'boolean') noteCaptureSwitch(settings.autoCandidates);
  if (input.autoCandidates === false) {
    await clearPendingExtractions().catch(() => {});
  } else if (input.autoCandidates === true) {
    requestShineScan(ctx);
  }
  sendJson(res, 200, { ok: true, data: { settings } });
}

/** The client mirrors its active UI language here so 'auto' host text follows it. */
async function handleLocalePush(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  if (input.uiLanguage !== 'zh' && input.uiLanguage !== 'en') {
    throw new XinluoValidationError(t('errUiLanguage'));
  }
  const settings = await updateSettings({ uiLanguage: input.uiLanguage });
  sendJson(res, 200, { ok: true, data: { settings } });
}

async function handleExport(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD');
    sendJson(res, 405, { ok: false, error: t('errGetOnly') });
    return;
  }
  const [store, settings] = await Promise.all([readStore(), readSettings()]);
  const body = JSON.stringify({
    schema: 'xinluo-backup/v1',
    exportedAt: new Date().toISOString(),
    store,
    settings,
  }, null, 2);
  const day = new Date().toISOString().slice(0, 10);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'content-disposition': `attachment; filename="xinluo-backup-${day}.json"`,
    'cache-control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleImport(ctx, req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req, IMPORT_JSON_LIMIT);
  const { state, settings } = await importBackup(input);
  await clearPendingExtractions().catch(() => {});
  noteCaptureSwitch(settings.autoCandidates);
  if (settings.autoCandidates) requestShineScan(ctx);
  sendJson(res, 200, { ok: true, data: { state: stateView(state), settings } });
}

async function handleShineDecide(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { ok: false, error: t('errPostOnly') });
    return;
  }
  const input = await readJsonBody(req);
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new XinluoValidationError(t('errShineIdMissing'));
  }
  if (!['pick-a', 'pick-b', 'reject', 'defer'].includes(input.decision)) {
    throw new XinluoValidationError(t('errDecisionShine'));
  }
  const result = await decideShineCandidate(input.id.trim(), input.decision);
  sendJson(res, 200, {
    ok: true,
    data: {
      state: stateView(result.state),
      decision: result.decision,
      collisionId: result.collision?.id,
      conclusionId: result.conclusion?.id,
      winnerId: result.winnerId,
      loserId: result.loserId,
      retiredIds: result.retiredIds || (result.retiredId ? [result.retiredId] : undefined),
    },
  });
}

function wrap(handler) {
  return async (req, res) => {
    try {
      assertRequestBoundary(req);
      await handler(req, res);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof XinluoValidationError) {
        sendJson(res, 400, { ok: false, error: error.message });
        return;
      }
      if (error instanceof XinluoNotFoundError) {
        sendJson(res, 404, { ok: false, error: error.message });
        return;
      }
      if (error instanceof BodyTooLargeError) {
        sendJson(res, 413, { ok: false, error: error.message });
        return;
      }
      if (error instanceof RequestBoundaryError) {
        sendJson(res, error.status, { ok: false, error: error.message });
        return;
      }
      console.error('[xinluo] request failed', error);
      sendJson(res, 500, { ok: false, error: t('errServer') });
    }
  };
}

/** Register the Host's small, same-origin HTTP surface. Call from a plugin ctx.effect. */
export function attachXinluoRoutes(ctx) {
  let inductionTask = null;
  let rejudgeTask = null;
  ctx.effect(() => {
    inductionTask = createAuxiliaryTask(ctx, {
      id: 'xinluo.induct',
      label: { en: 'Xinluo writing induction', zh: '心络落笔归纳' },
    });
    return () => {
      if (typeof inductionTask === 'function') inductionTask();
    };
  }, 'xinluo: induction auxiliary task');
  ctx.effect(() => {
    rejudgeTask = createAuxiliaryTask(ctx, {
      id: 'xinluo.rejudge',
      label: { en: 'Xinluo comment re-judgment', zh: '心络进一言重判' },
    });
    return () => {
      if (typeof rejudgeTask === 'function') rejudgeTask();
    };
  }, 'xinluo: rejudge auxiliary task');
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/state',
      handler: wrap(handleState),
    }),
    'xinluo: state route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/records',
      handler: wrap((req, res) => handleAddRecord(ctx, req, res)),
    }),
    'xinluo: record route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/decide',
      handler: wrap((req, res) => handleDecide(ctx, req, res)),
    }),
    'xinluo: decide route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/settings',
      handler: wrap((req, res) => handleSettings(ctx, req, res)),
    }),
    'xinluo: settings route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/locale',
      handler: wrap(handleLocalePush),
    }),
    'xinluo: locale route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/export',
      handler: wrap(handleExport),
    }),
    'xinluo: export route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/import',
      handler: wrap((req, res) => handleImport(ctx, req, res)),
    }),
    'xinluo: import route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/shine/decide',
      handler: wrap(handleShineDecide),
    }),
    'xinluo: shine decide route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/shine/opinion',
      handler: wrap((req, res) => handleShineOpinion(ctx, req, res, rejudgeTask)),
    }),
    'xinluo: shine opinion route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/shine/judge',
      handler: wrap((req, res) => handleShineJudge(ctx, req, res, rejudgeTask)),
    }),
    'xinluo: shine judge route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/conclusion/decide',
      handler: wrap((req, res) => handleConclusionDecide(ctx, req, res)),
    }),
    'xinluo: conclusion decide route',
  );
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: '/xinluo/api/scope/induct',
      handler: wrap((req, res) => handleInductScope(ctx, req, res, inductionTask)),
    }),
    'xinluo: scope induction route',
  );
}
