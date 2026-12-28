import {
  decideRecord, decideShineCandidate, XinluoNotFoundError, XinluoValidationError,
} from './store.js';
import { requestShineScan } from './shine.js';

/** One action kind covers both 照见候选 and 初拟候选; `details.type` selects the store path. */
export const XINLUO_ACTION = 'xinluo-decision';

const DETAILS_SCHEMA = {
  safeParse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { success: false };
    const type = value.type === 'shine' || value.type === 'draft' ? value.type : null;
    const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : null;
    if (!type || !id) return { success: false };
    return { success: true, data: { type, id } };
  },
};

export function parseXinluoCardDetails(value) {
  const parsed = DETAILS_SCHEMA.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function refused(reason) {
  return { status: 'refused', reason };
}

function settled(decision) {
  return { status: 'settled', decision };
}

/** True for a phase after which this card should not act again. */
function terminalPhase(type, phase) {
  if (type === 'draft') return phase === 'sealed' || phase === 'dropped' || phase === 'neutral';
  return phase === 'sealed' || phase === 'dismissed';
}

/**
 * Attach the Xinluo card kind to DSH's Action Cards service (0.4+).
 * Returns a disposer, or null when the service / required action-cards runtime is absent.
 */
export function registerXinluoActionCards(ctx) {
  const actionCards = typeof ctx.get === 'function' ? ctx.get('actionCards') : undefined;
  if (!actionCards || typeof actionCards.register !== 'function') return null;

  const record = (agent, proposal, phase, data) => {
    const fields = Object.fromEntries(Object.entries(data || {}).filter(([, value]) => value !== undefined));
    const decision = {
      cardId: proposal.cardId,
      action: XINLUO_ACTION,
      phase,
      ...(Object.keys(fields).length ? { data: fields } : {}),
    };
    actionCards.record(agent, decision);
    return settled(decision);
  };

  const kind = {
    action: XINLUO_ACTION,
    details: DETAILS_SCHEMA,
    verbs: {
      'pick-a': { writes: true },
      'pick-b': { writes: true },
      reject: { writes: true },
      defer: { writes: true },
      discuss: { writes: true },
      seal: { writes: true },
      drop: { writes: true },
      neutral: { writes: true },
    },
    openPhases: [],
    statusGuidance: 'A Xinluo card decision was applied to the local Xinluo store. Treat it as settled; do not replay it.',
    statusFields: ['type', 'id', 'verb'],
    async act(agent, proposal, verb) {
      const { type, id } = proposal.details;
      const view = typeof actionCards.view === 'function' && agent?.session
        ? actionCards.view(agent.session)
        : undefined;
      const previous = view?.decisions?.[proposal.cardId];
      if (previous && terminalPhase(type, previous.phase)) return settled(previous);

      if (type === 'shine') {
        if (verb === 'discuss') {
          return record(agent, proposal, 'discussing', { type, id, verb });
        }
        if (!['pick-a', 'pick-b', 'reject', 'defer'].includes(verb)) return refused('unavailable');
        try {
          await decideShineCandidate(id, verb);
        } catch (error) {
          if (error instanceof XinluoNotFoundError || error instanceof XinluoValidationError) {
            return refused('unavailable');
          }
          return refused('failed');
        }
        const phase = verb === 'pick-a' || verb === 'pick-b'
          ? 'sealed'
          : verb === 'reject' ? 'dismissed' : 'suspended';
        return record(agent, proposal, phase, { type, id, verb });
      }

      if (type === 'draft') {
        if (verb !== 'seal' && verb !== 'drop' && verb !== 'neutral') return refused('unavailable');
        try {
          await decideRecord(id, verb === 'seal' ? 'confirm' : verb === 'drop' ? 'reject' : 'neutral');
        } catch (error) {
          if (error instanceof XinluoNotFoundError || error instanceof XinluoValidationError) {
            return refused('unavailable');
          }
          return refused('failed');
        }
        if (verb === 'seal') requestShineScan(ctx);
        const phase = verb === 'seal' ? 'sealed' : verb === 'drop' ? 'dropped' : 'neutral';
        return record(agent, proposal, phase, { type, id, verb });
      }

      return refused('unavailable');
    },
  };

  const dispose = actionCards.register(kind);
  return () => {
    if (typeof dispose === 'function') dispose();
  };
}
