import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import type { Principal } from "@magpie/auth";
import { RuntimeConfigHolder } from "../../config-holder.js";
import { makeTestContext } from "../../test-support/context.js";
import type { AppContext } from "../../context.js";
import { onError } from "../../http/errors.js";
import { proposalRoutes } from "./routes.js";

// Exercises the flow-scoped authorization wiring on the proposal routes. The
// capability evaluation itself is unit-tested in auth/capabilities.test.ts; here we
// verify the routes apply it (list filtering, cross-flow hiding, service bypass).

function principal(roles: string[] | undefined): Principal {
  return {
    subject: "auth0|tester",
    scopes: ["read:knowledge", "manage:knowledge"],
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
    scopes: ["read:knowledge", "manage:knowledge"],
    roles: undefined,
    isService: true,
    payload: { gty: "client-credentials" }
  };
}

function appFor(ctx: AppContext, who: Principal): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    // Stand in for requireAuth having verified a token.
    c.set("authRequired", true);
    c.set("principal", who);
    await next();
  });
  app.route("/proposals", proposalRoutes(ctx));
  // Mirror buildApp so thrown HttpErrors map to their status codes.
  app.onError(onError);
  return app;
}

async function seedTwoFlows(): Promise<{ ctx: AppContext; hrId: string; engId: string }> {
  const ctx = makeTestContext();
  ctx.knowledgeConfig.roleGrants = { "kb-hr-curators": { hr: ["read", "manage"] } };
  const hr = await ctx.stores.proposals.create({
    title: "HR draft",
    targetPath: "hr/leave.md",
    markdown: "# Leave",
    rationale: "r",
    evidence: [],
    flowId: "hr"
  });
  const eng = await ctx.stores.proposals.create({
    title: "Eng draft",
    targetPath: "eng/deploy.md",
    markdown: "# Deploy",
    rationale: "r",
    evidence: [],
    flowId: "eng"
  });
  return { ctx, hrId: hr.id, engId: eng.id };
}

describe("proposal routes flow scoping", () => {
  it("filters the list to flows the principal can read", async () => {
    const { ctx, hrId } = await seedTwoFlows();
    const res = await appFor(ctx, principal(["kb-hr-curators"])).request("/proposals");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { proposals: Array<{ id: string; flowId?: string }> };
    assert.deepEqual(
      body.proposals.map((p) => p.id),
      [hrId]
    );
  });

  it("reports a proposal in another flow as not-found (no cross-flow enumeration)", async () => {
    const { ctx, engId } = await seedTwoFlows();
    const res = await appFor(ctx, principal(["kb-hr-curators"])).request(`/proposals/${engId}`);
    assert.equal(res.status, 404);
  });

  it("serves a proposal in the principal's own flow", async () => {
    const { ctx, hrId } = await seedTwoFlows();
    const res = await appFor(ctx, principal(["kb-hr-curators"])).request(`/proposals/${hrId}`);
    assert.equal(res.status, 200);
  });

  it("lets a genuine service/M2M principal (client-credentials marker) see every flow", async () => {
    const { ctx } = await seedTwoFlows();
    const res = await appFor(ctx, m2m()).request("/proposals");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { proposals: unknown[] };
    assert.equal(body.proposals.length, 2);
  });

  it("hides every flow from a human token missing its roles claim (fails closed)", async () => {
    const { ctx } = await seedTwoFlows();
    const res = await appFor(ctx, principal(undefined)).request("/proposals");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { proposals: unknown[] };
    assert.equal(body.proposals.length, 0);
  });

  it("is inactive when no grants are configured (role-aware principal sees all)", async () => {
    const { ctx } = await seedTwoFlows();
    ctx.knowledgeConfig.roleGrants = {};
    const res = await appFor(ctx, principal(["kb-hr-curators"])).request("/proposals");
    const body = (await res.json()) as { proposals: unknown[] };
    assert.equal(body.proposals.length, 2);
  });
});

// Drafting from gaps: `manage` on a flow covers only that flow's own sources and
// destination (docs/authorization.md AZ38). Overrides naming another flow's private
// source or destination are rejected as not-found; a wildcard manager may still
// steer a draft anywhere; an empty source list never widens grounding.
async function draftCtx(): Promise<AppContext> {
  const ctx = makeTestContext();
  ctx.config = new RuntimeConfigHolder({ aiProvider: "openai-compatible" });
  ctx.knowledgeConfig.sources = [
    { id: "hr-src", name: "HR handbook", kind: "local", path: "/srv/hr" },
    { id: "hr-policies", name: "HR policies", kind: "local", path: "/srv/hr-policies" },
    { id: "eng-private-src", name: "Eng private", kind: "local", path: "/srv/eng" }
  ];
  ctx.knowledgeConfig.destinations = [
    { id: "hr-kb", name: "HR KB", kind: "local", path: "/srv/hr-kb" },
    { id: "eng-kb", name: "Eng KB", kind: "local", path: "/srv/eng-kb" }
  ];
  ctx.knowledgeConfig.flows = [
    { id: "hr", name: "HR", sourceIds: ["hr-src", "hr-policies"], destinationId: "hr-kb" },
    { id: "eng", name: "Eng", sourceIds: ["eng-private-src"], destinationId: "eng-kb" }
  ];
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
  return ctx;
}

interface DraftResponse {
  error?: string;
  job?: { input: { sources: Array<{ id: string }>; destinationId?: string; flowId?: string } };
}

async function postDraft(app: Hono, body: Record<string, unknown>): Promise<{ status: number; body: DraftResponse }> {
  const res = await app.request("/proposals/from-gaps", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ summaries: ["Parental leave process"], flowId: "hr", ...body })
  });
  return { status: res.status, body: (await res.json()) as DraftResponse };
}

async function draftJobCount(ctx: AppContext): Promise<number> {
  return (await ctx.jobs.list({ type: "draft_markdown_proposal" })).jobs.length;
}

describe("draft-from-gaps source/destination overrides are held to the flow (AZ38)", () => {
  it("rejects another flow's source for a single-flow manager, enqueuing nothing", async () => {
    const ctx = await draftCtx();
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), {
      sourceIds: ["eng-private-src"]
    });
    assert.equal(status, 404);
    assert.equal(body.error, "source_not_found");
    assert.equal(await draftJobCount(ctx), 0);
  });

  it("rejects a mix of own and foreign sources (no partial grounding on the foreign one)", async () => {
    const ctx = await draftCtx();
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), {
      sourceIds: ["hr-src", "eng-private-src"]
    });
    assert.equal(status, 404);
    assert.equal(body.error, "source_not_found");
  });

  it("rejects an unknown source identically to a foreign one (no enumeration)", async () => {
    const ctx = await draftCtx();
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), {
      sourceIds: ["no-such-source"]
    });
    assert.equal(status, 404);
    assert.equal(body.error, "source_not_found");
  });

  it("rejects another flow's destination for a single-flow manager", async () => {
    const ctx = await draftCtx();
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), {
      destinationId: "eng-kb"
    });
    assert.equal(status, 404);
    assert.equal(body.error, "destination_not_found");
    assert.equal(await draftJobCount(ctx), 0);
  });

  it("accepts overrides inside the manager's own flow", async () => {
    const ctx = await draftCtx();
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), {
      sourceIds: ["hr-policies"],
      destinationId: "hr-kb"
    });
    assert.equal(status, 202);
    assert.deepEqual(
      body.job?.input.sources.map((source) => source.id),
      ["hr-policies"]
    );
    assert.equal(body.job?.input.destinationId, "hr-kb");
    assert.equal(body.job?.input.flowId, "hr");
  });

  it("still lets a wildcard manager steer a draft at another flow's configuration", async () => {
    const ctx = await draftCtx();
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-admins"])), {
      sourceIds: ["eng-private-src"],
      destinationId: "eng-kb"
    });
    assert.equal(status, 202);
    assert.deepEqual(
      body.job?.input.sources.map((source) => source.id),
      ["eng-private-src"]
    );
    assert.equal(body.job?.input.destinationId, "eng-kb");
  });

  it("lets a service principal (scope-only carve-out) override freely", async () => {
    const ctx = await draftCtx();
    const { status } = await postDraft(appFor(ctx, m2m()), { destinationId: "eng-kb" });
    assert.equal(status, 202);
  });

  it("grounds an empty sourceIds list on the flow's own sources, never other flows'", async () => {
    const ctx = await draftCtx();
    // eng-private-src sits outside hr; the old empty-list fallback took the first
    // three configured sources of ANY flow, which included it.
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), { sourceIds: [] });
    assert.equal(status, 202);
    assert.deepEqual(
      body.job?.input.sources.map((source) => source.id),
      ["hr-src", "hr-policies"]
    );
  });

  it("grounds a flow with no sources on nothing rather than on the first configured sources", async () => {
    const ctx = await draftCtx();
    ctx.knowledgeConfig.flows = ctx.knowledgeConfig.flows.map((flow) =>
      flow.id === "hr" ? { ...flow, sourceIds: [] } : flow
    );
    const { status, body } = await postDraft(appFor(ctx, principal(["kb-hr-curators"])), {});
    assert.equal(status, 202);
    assert.deepEqual(body.job?.input.sources, []);
  });
});
