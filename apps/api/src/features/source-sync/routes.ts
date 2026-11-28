import { Hono } from "hono";
import type { AppContext } from "../../context.js";
import { requireScopes } from "../../auth/middleware.js";
import { can, requirePrivilege } from "../../auth/capabilities.js";
import { rateLimit } from "../../http/rate-limit.js";
import { parseLimit } from "../../platform/paths.js";
import { HttpError } from "../../http/errors.js";
import { readJsonBody } from "../../http/body.js";
import * as sourceSyncService from "./service.js";

export function sourceSyncRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  // A run carries its plan and the drafted changeset (Markdown content), so reads
  // are flow-scoped: only runs in flows the caller can read are listed, and an
  // all-sources run (no flowId) needs a "*" grant (docs/authorization.md AZ37).
  app.get("/runs", requireScopes("read:knowledge"), async (c) => {
    const limit = parseLimit(c.req.query("limit") ?? null, 20);
    const runs = (await sourceSyncService.listRuns(ctx, limit)).filter((run) => can(ctx, c, "read", run.flowId));
    return c.json({ runs });
  });

  // Thin orchestration endpoint the maintenance watcher's source_change_sync
  // runner POSTs. The heavy gather (checkout/diff/candidate retrieval) stays here;
  // the generative step is enqueued and its completion finishes the run. The
  // body is optional; an absent flowId watches every configured git source.
  // Same admin scope as /api/gaps/reconcile.
  app.post("/run", requireScopes("manage:jobs"), requirePrivilege(ctx, "ops"), rateLimit(ctx, "trigger"), async (c) => {
    const payload = await readJsonBody<{ flowId?: string }>(c);
    const runs = await sourceSyncService.triggerSourceSyncRun(ctx, {
      flowId: payload.flowId?.trim() || undefined,
      trigger: "scheduled"
    });
    return c.json({ runIds: runs.map((run) => run.id) });
  });

  app.get("/runs/:id", requireScopes("read:knowledge"), async (c) => {
    const run = await sourceSyncService.getRun(ctx, c.req.param("id"));
    // A run in a flow the caller cannot read reads as absent, not forbidden (AZ30).
    if (!run || !can(ctx, c, "read", run.flowId)) {
      throw new HttpError(404, "source_sync_run_not_found");
    }
    return c.json({ run });
  });

  return app;
}
