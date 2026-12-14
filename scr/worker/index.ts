import mediaWorker, { MediaCoalescerDO, RateLimiterDO } from "../../worker/mediaWorker.ts";
import type { ExecutionContextLike, ScheduledEventLike, WorkerEnv } from "../../worker/cfTypes.ts";
import { handleEdgeRequest, type AppEdgeEnv } from "./edgeRouter.ts";
import { TvCastDO } from "./tvCastEdge.ts";

export { MediaCoalescerDO, RateLimiterDO, TvCastDO };

export default {
  async fetch(request: Request, env: AppEdgeEnv, ctx: ExecutionContextLike): Promise<Response> {
    return handleEdgeRequest(request, env, ctx);
  },

  async scheduled(event: ScheduledEventLike, env: AppEdgeEnv, ctx: ExecutionContextLike): Promise<void> {
    if (!env.MEDIA_CACHE_BUCKET) return;
    await mediaWorker.scheduled(event, env as WorkerEnv, ctx);
  }
};
