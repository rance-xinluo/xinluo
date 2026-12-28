import { attachXinluoRoutes } from './lib/routes.js';
import { attachCapture } from './lib/capture.js';
import { registerRecallTool } from './lib/recall.js';
import { registerXinluoActionCards } from './lib/action-cards.js';
import { registerReviewTool } from './lib/review.js';
import { registerThreadTools } from './lib/thread.js';
import { installShineScanner } from './lib/shine.js';
import { installTasteMemorySection } from './lib/memory.js';

/** Host half: one small HTTP surface, its store, and one data-only 落笔归纳 model call. */
export const inject = ['webServer', 'tools'];

export function apply(ctx) {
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
