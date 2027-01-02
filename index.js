import { attachXinluoRoutes } from './lib/routes.js';
import { attachCapture } from './lib/capture.js';
import { registerRecallTool } from './lib/recall.js';
import { registerXinluoActionCards } from './lib/action-cards.js';
import { registerReviewTool } from './lib/review.js';
import { registerThreadTools } from './lib/thread.js';
import { installShineScanner } from './lib/shine.js';
import { installTasteMemorySection } from './lib/memory.js';
import { setHostLanguageResolver, resolveHostLanguage } from './lib/i18n.js';
import { readSettingsSync } from './lib/store.js';

/** Host half: one small HTTP surface, its store, and one data-only 落笔归纳 model call. */
export const inject = ['webServer', 'tools'];

export function apply(ctx) {
  // Host output language: an explicit settings.language wins; 'auto' follows
  // the UI language the client mirrors into settings.uiLanguage, then DSH's
  // stored locale preference (locale.preference in the user-settings doc),
  // then Chinese. The DSH preference is read once per process; the client
  // mirror keeps 'auto' fresh while the panel is in use.
  const settingsService = typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
  let dshPreference = null;
  let preferenceRead = false;
  const readDshPreference = () => {
    if (!preferenceRead) {
      preferenceRead = true;
      try {
        const descriptors = typeof settingsService?.describe === 'function'
          ? settingsService.describe()
          : [];
        const locale = (Array.isArray(descriptors) ? descriptors : []).find(item => item && item.ns === 'locale');
        const preference = locale?.value?.preference;
        if (typeof preference === 'string') dshPreference = preference;
      } catch (error) {
        // Settings service absent or projection failed; fall back silently.
      }
    }
    return dshPreference;
  };
  setHostLanguageResolver(() => resolveHostLanguage(readSettingsSync(), readDshPreference()));
  attachXinluoRoutes(ctx);
  ctx.effect(() => attachCapture(ctx), 'xinluo: auto-candidate capture');
  ctx.effect(() => registerRecallTool(ctx), 'xinluo: read-only recall tool');
  ctx.effect(() => registerReviewTool(ctx), 'xinluo: pending review tool');
  ctx.effect(() => registerThreadTools(ctx), 'xinluo: thread proposal tools');
  ctx.effect(() => {
    const dispose = registerXinluoActionCards(ctx);
    return typeof dispose === 'function' ? dispose : () => {};
  }, 'xinluo: action cards');
  ctx.effect(() => installShineScanner(ctx), 'xinluo: automatic shine scan');
  ctx.effect(() => installTasteMemorySection(ctx), 'xinluo: taste memory');
}
