import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import type { Principal } from "@magpie/auth";
import { RuntimeConfigHolder } from "../../config-holder.js";
import { makeTestContext } from "../../test-support/context.js";
import type { AppContext } from "../../context.js";
import { onError } from "../../http/errors.js";
import { logger } from "../../logger.js";
import { gapRoutes } from "./routes.js";

// Verifies the gap routes apply flow-scoped authorization (clusters list filtering
// and the manage gate on reconcile). Capability evaluation is unit-tested in
// auth/capabilities.test.ts.

function principal(roles: string[] | undefined): Principal {
  return {
    subject: "auth0|tester",
    scopes: ["read:knowledge", "manage:knowledge", "manage:jobs"],
    roles,
    isService: false,
    payload: {}
  };
}

// A genuine machine-to-machine token: no roles claim, but carrying the POSITIVE
// Auth0 client-credentials marker (gty) that identifies a service identity.
function m2m(): Principal {
  return {
    subject: "svc@clients",
    scopes: ["read:knowledge", "manage:knowledge", "manage:jobs"],
    roles: undefined,
    isService: true,
    payload: { gty: "client-credentials" }
  };
}

function appFor(ctx: AppContext, who: Principal): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("authRequired", true);
    c.set("principal", who);
    c.set("logger", logger);
    await next();
  });
  app.route("/gaps", gapRoutes(ctx));
  app.onError(onError);
  return app;
}

function twoFlowCtx(): AppContext {
  const ctx = makeTestContext();
  ctx.knowledgeConfig.flows = [
    { id: "hr", name: "HR", sourceIds: [], destinationId: "hr-kb" },
    { id: "eng", name: "Eng", sourceIds: [], destinationId: "eng-kb" }
  ];
  ctx.knowledgeConfig.roleGrants = { "kb-hr-curators": { hr: ["read", "manage"] } };
  return ctx;
}

describe("gap routes flow scoping", () => {
  it("filters clusters to flows the principal can read", async () => {
    const ctx = twoFlowCtx();
    const hr = await ctx.stores.gapClusters.createCluster({ flowId: "hr", title: "HR gap", revision: 1 });
    await ctx.stores.gapClusters.createCluster({ flowId: "eng", title: "Eng gap", revision: 1 });

    const res = await appFor(ctx, principal(["kb-hr-curators"])).request("/gaps/clusters");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { clusters: Array<{ id: string }> };
    assert.deepEqual(
      body.clusters.map((cluster) => cluster.id),
      [hr.id]
    );
  });

  it("allows reconcile of a flow the principal can manage", async () => {
    const ctx = twoFlowCtx();
    const res = await appFor(ctx, principal(["kb-hr-curators"])).request("/gaps/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flowId: "hr" })
    });
    assert.equal(res.status, 200);
  });

  it("forbids reconcile of a flow the principal cannot manage", async () => {
    const ctx = twoFlowCtx();
    const res = await appFor(ctx, principal(["kb-hr-curators"])).request("/gaps/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flowId: "eng" })
    });
    assert.equal(res.status, 403);
  });

  it("lets a genuine service/M2M principal (client-credentials marker) reconcile any flow", async () => {
    const ctx = twoFlowCtx();
    const res = await appFor(ctx, m2m()).request("/gaps/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flowId: "eng" })
    });
    assert.equal(res.status, 200);
  });

  it("forbids a human token missing its roles claim (fails closed, not treated as M2M)", async () => {
    const ctx = twoFlowCtx();
    const res = await appFor(ctx, principal(undefined)).request("/gaps/reconcile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flowId: "eng" })
    });
    assert.equal(res.status, 403);
  });
});

// A cluster draft's destination override is held to the cluster's own flow
// (docs/authorization.md AZ38): another flow's destination reads as not-found for a
// single-flow manager, while a wildcard manager may still retarget the draft.
async function hrClusterCtx(): Promise<{ ctx: AppContext; clusterId: string }> {
  const ctx = twoFlowCtx();
  ctx.config = new RuntimeConfigHolder({ aiProvider: "openai-compatible" });
  ctx.knowledgeConfig.roleGrants = {
    "kb-hr-curators": { hr: ["read", "manage"] },
    "kb-admins": { "*": ["read", "manage"] }
  };
  const log = await ctx.stores.questionLogs.record({
    question: "How do I request parental leave?",
    chatProvider: "openai-compatible",
    retrievedSectionIds: [],
    flowId: "hr"
  });
  await ctx.stores.questionLogs.recordManualGap(log.id, "Parental leave process");
  const gapIds = await ctx.stores.questionLogs.gapIdsForSummary("Parental leave process", "hr");
  const cluster = await ctx.stores.gapClusters.createCluster({ flowId: "hr", title: "Leave", revision: 1 });
  await ctx.stores.gapClusters.assignGapToCluster(cluster.id, gapIds[0]);
  return { ctx, clusterId: cluster.id };
}

async function draftCluster(app: Hono, clusterId: string, body: Record<string, unknown>): Promise<Response> {
  return app.request(`/gaps/clusters/${clusterId}/proposal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("cluster draft destination override is held to the flow (AZ38)", () => {
  it("rejects another flow's destination for a single-flow manager", async () => {
    const { ctx, clusterId } = await hrClusterCtx();
    const res = await draftCluster(appFor(ctx, principal(["kb-hr-curators"])), clusterId, {
      destinationId: "eng-kb"
    });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "destination_not_found" });
    assert.equal((await ctx.jobs.list({ type: "draft_markdown_proposal" })).jobs.length, 0);
  });

  it("accepts the flow's own destination", async () => {
    const { ctx, clusterId } = await hrClusterCtx();
    const res = await draftCluster(appFor(ctx, principal(["kb-hr-curators"])), clusterId, {
      destinationId: "hr-kb"
    });
    assert.equal(res.status, 200);
  });

  it("still lets a wildcard manager retarget the draft", async () => {
    const { ctx, clusterId } = await hrClusterCtx();
    const res = await draftCluster(appFor(ctx, principal(["kb-admins"])), clusterId, { destinationId: "eng-kb" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { job: { input: { destinationId?: string } } };
    assert.equal(body.job.input.destinationId, "eng-kb");
  });
});
