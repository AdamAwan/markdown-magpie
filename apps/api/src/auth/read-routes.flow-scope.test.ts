import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import type { Principal } from "@magpie/auth";
import type { AppContext } from "../context.js";
import { onError } from "../http/errors.js";
import { makeTestContext } from "../test-support/context.js";
import { jobRoutes } from "../features/jobs/routes.js";
import { knowledgeRoutes } from "../features/knowledge/routes.js";
import { maintenanceRunRoutes } from "../features/maintenance-runs/routes.js";
import { questionnaireImportRoutes } from "../features/questionnaire-imports/routes.js";
import { questionnaireRoutes } from "../features/questionnaires/routes.js";
import { questionRoutes } from "../features/questions/routes.js";
import { reconciliationRoutes } from "../features/reconciliations/routes.js";
import { seedPlanRoutes } from "../features/seed/routes.js";
import { snapshotRoutes } from "../features/snapshots/routes.js";
import { sourceSyncRoutes } from "../features/source-sync/routes.js";

// docs/authorization.md AZ30–AZ34: the read:knowledge read routes apply the
// flow-scoped capabilities on top of their scope gate. Lists are filtered to the
// flows the caller may read, a single resource in another flow reads as 404 (not
// 403), and a flow-less resource needs a "*" grant. Jobs are the one deliberate
// exception: their content is REDACTED rather than hidden (AZ34). AZ37 extends
// the same rules to source-sync runs, reconciliation decisions, maintenance runs,
// questionnaires (and their imports) and seed plans.

const SCOPES = ["read:knowledge", "feedback:questions", "manage:jobs", "manage:knowledge"];

function human(roles: string[] | undefined): Principal {
  return { subject: "auth0|tester", scopes: SCOPES, roles, isService: false, payload: {} };
}

function service(): Principal {
  return {
    subject: "svc@clients",
    scopes: SCOPES,
    roles: undefined,
    isService: true,
    payload: { gty: "client-credentials" }
  };
}

const HR_CURATOR = human(["kb-hr-curators"]);
const HR_ASKER = human(["kb-hr-askers"]);
const SUPER = human(["kb-super"]);
const NOBODY = human([]);

function twoFlowCtx(): AppContext {
  const ctx = makeTestContext();
  ctx.knowledgeConfig.flows = [
    { id: "hr", name: "HR", sourceIds: [], destinationId: "hr-kb" },
    { id: "eng", name: "Eng", sourceIds: [], destinationId: "eng-kb" }
  ];
  ctx.knowledgeConfig.roleGrants = {
    "kb-hr-curators": { hr: ["read", "manage"] },
    "kb-hr-askers": { hr: ["ask"] },
    "kb-super": { "*": ["read", "manage", "ask"] }
  };
  return ctx;
}

function appFor(ctx: AppContext, who: Principal): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("authRequired", true);
    c.set("principal", who);
    await next();
  });
  app.route("/jobs", jobRoutes(ctx));
  app.route("/knowledge", knowledgeRoutes(ctx));
  app.route("/questions", questionRoutes(ctx));
  app.route("/snapshots", snapshotRoutes(ctx));
  app.route("/source-sync", sourceSyncRoutes(ctx));
  app.route("/reconciliations", reconciliationRoutes(ctx));
  app.route("/maintenance-runs", maintenanceRunRoutes(ctx));
  app.route("/questionnaires", questionnaireRoutes(ctx));
  app.route("/questionnaire-imports", questionnaireImportRoutes(ctx));
  app.route("/seed-plans", seedPlanRoutes(ctx));
  app.onError(onError);
  return app;
}

async function getJson<T>(app: Hono, path: string): Promise<{ status: number; body: T }> {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as T };
}

describe("snapshot routes flow scoping (AZ31)", () => {
  async function seeded(): Promise<AppContext> {
    const ctx = twoFlowCtx();
    for (const flowId of ["hr", "eng", undefined]) {
      await ctx.stores.snapshots.write({
        ...(flowId ? { flowId } : {}),
        takenAt: "2026-11-01T00:00:00.000Z",
        catalogRevision: 1,
        gaps: [],
        proposals: [],
        pullRequests: []
      });
    }
    return ctx;
  }

  it("lists only the readable flows' snapshots; the default flow needs a * grant", async () => {
    const ctx = await seeded();
    const scoped = await getJson<{ snapshots: Array<{ flowId?: string }> }>(appFor(ctx, HR_CURATOR), "/snapshots");
    assert.deepEqual(
      scoped.body.snapshots.map((snapshot) => snapshot.flowId),
      ["hr"]
    );
    const all = await getJson<{ snapshots: unknown[] }>(appFor(ctx, SUPER), "/snapshots");
    assert.equal(all.body.snapshots.length, 3);
    const svc = await getJson<{ snapshots: unknown[] }>(appFor(ctx, service()), "/snapshots");
    assert.equal(svc.body.snapshots.length, 3);
  });

  it("reads another flow's (or the default flow's) snapshot as 404", async () => {
    const ctx = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    assert.equal((await app.request("/snapshots/hr")).status, 200);
    assert.equal((await app.request("/snapshots/eng")).status, 404);
    assert.equal((await app.request("/snapshots/default")).status, 404);
    assert.equal((await appFor(ctx, SUPER).request("/snapshots/default")).status, 200);
  });
});

describe("knowledge routes flow scoping (AZ32)", () => {
  async function seeded(): Promise<AppContext> {
    const ctx = twoFlowCtx();
    await ctx.stores.knowledgeIndex.indexMarkdownDocuments({
      documents: [{ path: "leave.md", content: "# Rollback policy\nRun the rollback workflow for HR.\n" }],
      repositoryId: "hr-kb"
    });
    await ctx.stores.knowledgeIndex.indexMarkdownDocuments({
      documents: [{ path: "deploy.md", content: "# Rollback policy\nRun the rollback workflow for Eng.\n" }],
      repositoryId: "eng-kb"
    });
    // A repository that is no flow's destination: flow-less, "*" only.
    await ctx.stores.knowledgeIndex.indexMarkdownDocuments({
      documents: [{ path: "misc.md", content: "# Rollback policy\nRun the rollback workflow anywhere.\n" }],
      repositoryId: "loose-kb"
    });
    return ctx;
  }

  function sectionIn(ctx: AppContext, repositoryId: string): string {
    const document = ctx.stores.knowledgeIndex.listDocuments().find((doc) => doc.repositoryId === repositoryId);
    const section = ctx.stores.knowledgeIndex.listSections().find((s) => s.documentId === document?.id);
    assert.ok(section, `a section indexed in ${repositoryId}`);
    return section.id;
  }

  it("filters documents (and their total) to the readable flows' destinations", async () => {
    const ctx = await seeded();
    const scoped = await getJson<{ documents: Array<{ repositoryId: string }>; total: number }>(
      appFor(ctx, HR_CURATOR),
      "/knowledge/documents"
    );
    assert.deepEqual(
      scoped.body.documents.map((doc) => doc.repositoryId),
      ["hr-kb"]
    );
    assert.equal(scoped.body.total, 1);

    const none = await getJson<{ documents: unknown[]; total: number }>(appFor(ctx, NOBODY), "/knowledge/documents");
    assert.deepEqual(none.body, { documents: [], total: 0 });

    const all = await getJson<{ total: number }>(appFor(ctx, SUPER), "/knowledge/documents");
    assert.equal(all.body.total, 3);
  });

  it("scopes search to readable flows; an ask grant also reads the indexed corpus", async () => {
    const ctx = await seeded();
    const repoOf = (id: string) =>
      ctx.stores.knowledgeIndex.getDocument(ctx.stores.knowledgeIndex.getSection(id)?.documentId ?? "")?.repositoryId;
    for (const who of [HR_CURATOR, HR_ASKER]) {
      const res = await getJson<{ sections: Array<{ id: string }> }>(appFor(ctx, who), "/knowledge/search?q=rollback");
      assert.equal(res.status, 200);
      assert.ok(res.body.sections.length > 0);
      assert.deepEqual([...new Set(res.body.sections.map((section) => repoOf(section.id)))], ["hr-kb"]);
    }
    // No readable flow means no results — never an unscoped search.
    const none = await getJson<{ sections: unknown[] }>(appFor(ctx, NOBODY), "/knowledge/search?q=rollback");
    assert.deepEqual(none.body.sections, []);
  });

  it("reads a section outside the readable flows as 404", async () => {
    const ctx = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    assert.equal((await app.request(`/knowledge/sections/${sectionIn(ctx, "hr-kb")}`)).status, 200);
    assert.equal((await app.request(`/knowledge/sections/${sectionIn(ctx, "eng-kb")}`)).status, 404);
    assert.equal((await app.request(`/knowledge/sections/${sectionIn(ctx, "loose-kb")}`)).status, 404);
    assert.equal((await appFor(ctx, SUPER).request(`/knowledge/sections/${sectionIn(ctx, "loose-kb")}`)).status, 200);
  });

  it("limits the citation-usage report to the readable flows' documents", async () => {
    const ctx = await seeded();
    const res = await getJson<{ rows: Array<{ path: string }> }>(
      appFor(ctx, HR_CURATOR),
      "/knowledge/citation-usage?limit=200"
    );
    assert.equal(res.status, 200);
    assert.deepEqual([...new Set(res.body.rows.map((row) => row.path))], ["leave.md"]);
  });

  it("filters repositories (and their total) and the index stats to the readable flows' destinations", async () => {
    const ctx = await seeded();
    for (const who of [HR_CURATOR, HR_ASKER]) {
      const repos = await getJson<{ repositories: Array<{ id: string }>; total: number }>(
        appFor(ctx, who),
        "/knowledge/repositories"
      );
      assert.deepEqual(
        repos.body.repositories.map((repository) => repository.id),
        ["hr-kb"]
      );
      assert.equal(repos.body.total, 1);
      const stats = await getJson<{ repositoryCount: number; documentCount: number; sectionCount: number }>(
        appFor(ctx, who),
        "/knowledge/stats"
      );
      assert.deepEqual(stats.body, { repositoryCount: 1, documentCount: 1, sectionCount: 1 });
    }

    const none = await getJson<{ repositories: unknown[]; total: number }>(
      appFor(ctx, NOBODY),
      "/knowledge/repositories"
    );
    assert.deepEqual(none.body, { repositories: [], total: 0 });
    const noStats = await getJson<{ repositoryCount: number }>(appFor(ctx, NOBODY), "/knowledge/stats");
    assert.deepEqual(noStats.body, { repositoryCount: 0, documentCount: 0, sectionCount: 0 });

    for (const who of [SUPER, service()]) {
      const all = await getJson<{ total: number }>(appFor(ctx, who), "/knowledge/repositories");
      assert.equal(all.body.total, 3);
      const allStats = await getJson<{ repositoryCount: number; documentCount: number }>(
        appFor(ctx, who),
        "/knowledge/stats"
      );
      assert.equal(allStats.body.repositoryCount, 3);
      assert.equal(allStats.body.documentCount, 3);
    }
  });
});

describe("question routes flow scoping (AZ33)", () => {
  async function seeded(): Promise<{ ctx: AppContext; hr: string; eng: string; unrouted: string }> {
    const ctx = twoFlowCtx();
    const record = async (question: string, flowId?: string) =>
      (
        await ctx.stores.questionLogs.record({
          question,
          chatProvider: "codex",
          retrievedSectionIds: [],
          ...(flowId ? { flowId } : {})
        })
      ).id;
    return {
      ctx,
      hr: await record("HR question?", "hr"),
      eng: await record("Eng question?", "eng"),
      unrouted: await record("Unrouted question?")
    };
  }

  it("filters the list and both totals to readable flows", async () => {
    const { ctx, hr } = await seeded();
    const scoped = await getJson<{ questions: Array<{ id: string }>; total: number; matching: number }>(
      appFor(ctx, HR_CURATOR),
      "/questions?q=question"
    );
    assert.deepEqual(
      scoped.body.questions.map((question) => question.id),
      [hr]
    );
    assert.equal(scoped.body.total, 1);
    assert.equal(scoped.body.matching, 1);

    const all = await getJson<{ total: number }>(appFor(ctx, SUPER), "/questions");
    assert.equal(all.body.total, 3);
    const none = await getJson<{ questions: unknown[]; total: number }>(appFor(ctx, NOBODY), "/questions");
    assert.equal(none.body.total, 0);
  });

  it("reads another flow's (or an unrouted) question as 404", async () => {
    const { ctx, hr, eng, unrouted } = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    assert.equal((await app.request(`/questions/${hr}`)).status, 200);
    assert.equal((await app.request(`/questions/${eng}`)).status, 404);
    assert.equal((await app.request(`/questions/${unrouted}`)).status, 404);
  });

  it("lets an asker give feedback in its flow but 404s other flows' questions", async () => {
    const { ctx, hr, eng } = await seeded();
    const feedback = (id: string) =>
      appFor(ctx, HR_ASKER).request(`/questions/${id}/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ feedback: "helpful" })
      });
    assert.equal((await feedback(hr)).status, 200);
    assert.equal((await feedback(eng)).status, 404);
    const flag = await appFor(ctx, HR_CURATOR).request(`/questions/${eng}/gap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ summary: "missing" })
    });
    assert.equal(flag.status, 404);
  });

  it("filters parked questions to readable flows", async () => {
    const { ctx, hr, eng } = await seeded();
    for (const id of [hr, eng]) {
      await ctx.stores.questionLogs.recordVerificationGap(id, { summary: "still open", note: "n", parked: true });
    }
    const res = await getJson<{ questions: Array<{ questionId: string }> }>(
      appFor(ctx, HR_CURATOR),
      "/questions/parked"
    );
    assert.deepEqual(
      res.body.questions.map((question) => question.questionId),
      [hr]
    );
  });
});

describe("job read routes flow scoping (AZ34)", () => {
  async function seeded(): Promise<{ ctx: AppContext; hrDraft: string; engDraft: string; hrAnswer: string }> {
    const ctx = twoFlowCtx();
    const hrDraft = (await ctx.jobs.create("source_change_sync", { flowId: "hr" })).id;
    const engDraft = (await ctx.jobs.create("source_change_sync", { flowId: "eng" })).id;
    const hrAnswer = (
      await ctx.jobs.create("answer_question", {
        provider: "codex",
        question: "q?",
        flows: [],
        requestedFlowId: "hr",
        expectedOutput: "answer_result"
      })
    ).id;
    await ctx.jobs.complete(hrAnswer, { result: { answer: "a", flowId: "hr" }, executor: "w" });
    return { ctx, hrDraft, engDraft, hrAnswer };
  }

  interface JobBody {
    id: string;
    input: Record<string, unknown>;
    output?: unknown;
    redacted?: boolean;
  }

  it("shows a readable flow's job in full and redacts another flow's", async () => {
    const { ctx, hrDraft, engDraft } = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    const own = await getJson<{ job: JobBody }>(app, `/jobs/${hrDraft}`);
    assert.equal(own.body.job.input.flowId, "hr");
    assert.equal(own.body.job.redacted, undefined);

    const other = await getJson<{ job: JobBody }>(app, `/jobs/${engDraft}`);
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.job.input, {});
    assert.equal(other.body.job.redacted, true);
  });

  it("redacts list rows without dropping them, so the total stays exact", async () => {
    const { ctx } = await seeded();
    const res = await getJson<{ jobs: JobBody[]; total: number }>(appFor(ctx, NOBODY), "/jobs");
    assert.equal(res.body.total, 3);
    assert.equal(res.body.jobs.length, 3);
    assert.ok(res.body.jobs.every((job) => job.redacted === true && Object.keys(job.input).length === 0));
    assert.ok(res.body.jobs.every((job) => job.output === undefined));
  });

  it("lets an asker read (and wait on) its flow's answer job", async () => {
    const { ctx, hrAnswer, engDraft } = await seeded();
    const app = appFor(ctx, HR_ASKER);
    const waited = await getJson<{ job: JobBody }>(app, `/jobs/${hrAnswer}/wait`);
    assert.equal(waited.status, 200);
    assert.deepEqual(waited.body.job.output, { result: { answer: "a", flowId: "hr" }, executor: "w" });
    // An ask grant does not open non-answer jobs.
    const draft = await getJson<{ job: JobBody }>(app, `/jobs/${engDraft}`);
    assert.equal(draft.body.job.redacted, true);
  });

  it("shows every job in full to a service principal and a * reader", async () => {
    const { ctx, engDraft } = await seeded();
    for (const who of [service(), SUPER]) {
      const res = await getJson<{ job: JobBody }>(appFor(ctx, who), `/jobs/${engDraft}`);
      assert.equal(res.body.job.input.flowId, "eng");
    }
  });
});

describe("source-sync run reads flow scoping (AZ37)", () => {
  async function seeded(): Promise<{ ctx: AppContext; hr: string; eng: string; allSources: string }> {
    const ctx = twoFlowCtx();
    const run = async (flowId?: string) =>
      (
        await ctx.stores.sourceSync.createRun({
          ...(flowId ? { flowId } : {}),
          sourceId: "src",
          trigger: "scheduled",
          status: "completed",
          toSha: "abc",
          changedFileCount: 1,
          candidateCount: 1
        })
      ).id;
    return { ctx, hr: await run("hr"), eng: await run("eng"), allSources: await run() };
  }

  it("lists only readable flows' runs; an all-sources run needs a * grant", async () => {
    const { ctx, hr } = await seeded();
    const scoped = await getJson<{ runs: Array<{ id: string }> }>(appFor(ctx, HR_CURATOR), "/source-sync/runs");
    assert.deepEqual(
      scoped.body.runs.map((run) => run.id),
      [hr]
    );
    const none = await getJson<{ runs: unknown[] }>(appFor(ctx, NOBODY), "/source-sync/runs");
    assert.deepEqual(none.body.runs, []);
    for (const who of [SUPER, service()]) {
      const all = await getJson<{ runs: unknown[] }>(appFor(ctx, who), "/source-sync/runs");
      assert.equal(all.body.runs.length, 3);
    }
  });

  it("reads another flow's (or an all-sources) run as 404", async () => {
    const { ctx, hr, eng, allSources } = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    assert.equal((await app.request(`/source-sync/runs/${hr}`)).status, 200);
    assert.equal((await app.request(`/source-sync/runs/${eng}`)).status, 404);
    assert.equal((await app.request(`/source-sync/runs/${allSources}`)).status, 404);
    for (const who of [SUPER, service()]) {
      assert.equal((await appFor(ctx, who).request(`/source-sync/runs/${allSources}`)).status, 200);
    }
  });
});

describe("reconciliation and maintenance-run lists flow scoping (AZ37)", () => {
  async function seeded(): Promise<AppContext> {
    const ctx = twoFlowCtx();
    for (const flowId of ["hr", "eng", undefined]) {
      await ctx.stores.reconciliations.record({
        ...(flowId ? { flowId } : {}),
        kind: "merge",
        rationale: `rationale for ${flowId ?? "default"}`,
        confirmed: true,
        applied: true,
        clusterIds: []
      });
      await ctx.stores.maintenanceRuns.record({
        ...(flowId ? { flowId } : {}),
        taskType: "correctness_patrol",
        trigger: "scheduled",
        status: "completed",
        summary: "checked",
        details: { findings: [`finding in ${flowId ?? "default"}`] }
      });
    }
    return ctx;
  }

  it("returns only the readable flows' reconciliation decisions", async () => {
    const ctx = await seeded();
    const scoped = await getJson<{ decisions: Array<{ flowId?: string }> }>(
      appFor(ctx, HR_CURATOR),
      "/reconciliations"
    );
    assert.deepEqual(
      scoped.body.decisions.map((decision) => decision.flowId),
      ["hr"]
    );
    const none = await getJson<{ decisions: unknown[] }>(appFor(ctx, NOBODY), "/reconciliations");
    assert.deepEqual(none.body.decisions, []);
    for (const who of [SUPER, service()]) {
      const all = await getJson<{ decisions: unknown[] }>(appFor(ctx, who), "/reconciliations");
      assert.equal(all.body.decisions.length, 3);
    }
  });

  it("returns only the readable flows' maintenance runs, even when another flow is asked for", async () => {
    const ctx = await seeded();
    const scoped = await getJson<{ runs: Array<{ flowId?: string }> }>(appFor(ctx, HR_CURATOR), "/maintenance-runs");
    assert.deepEqual(
      scoped.body.runs.map((run) => run.flowId),
      ["hr"]
    );
    const other = await getJson<{ runs: unknown[] }>(appFor(ctx, HR_CURATOR), "/maintenance-runs?flowId=eng");
    assert.deepEqual(other.body.runs, []);
    const none = await getJson<{ runs: unknown[] }>(appFor(ctx, NOBODY), "/maintenance-runs");
    assert.deepEqual(none.body.runs, []);
    for (const who of [SUPER, service()]) {
      const all = await getJson<{ runs: unknown[] }>(appFor(ctx, who), "/maintenance-runs");
      assert.equal(all.body.runs.length, 3);
    }
  });
});

describe("questionnaire and import reads flow scoping (AZ37)", () => {
  async function seeded(): Promise<{ ctx: AppContext; hr: string; eng: string; engImport: string; hrImport: string }> {
    const ctx = twoFlowCtx();
    const questionnaire = async (flowId: string) =>
      (await ctx.stores.questionnaires.create({ name: `${flowId} batch`, flowId, questions: [] })).id;
    const upload = async (flowId: string) =>
      (
        await ctx.stores.questionnaireImports.create({
          flowId,
          name: `${flowId} upload`,
          filename: "q.csv",
          format: "csv",
          sheets: [{ name: "Sheet1", rows: [["Question"], ["Why?"]] }]
        })
      ).id;
    return {
      ctx,
      hr: await questionnaire("hr"),
      eng: await questionnaire("eng"),
      hrImport: await upload("hr"),
      engImport: await upload("eng")
    };
  }

  it("lists only the readable flows' questionnaires", async () => {
    const { ctx, hr } = await seeded();
    const scoped = await getJson<{ questionnaires: Array<{ id: string }> }>(appFor(ctx, HR_CURATOR), "/questionnaires");
    assert.deepEqual(
      scoped.body.questionnaires.map((questionnaire) => questionnaire.id),
      [hr]
    );
    const none = await getJson<{ questionnaires: unknown[] }>(appFor(ctx, NOBODY), "/questionnaires");
    assert.deepEqual(none.body.questionnaires, []);
    for (const who of [SUPER, service()]) {
      const all = await getJson<{ questionnaires: unknown[] }>(appFor(ctx, who), "/questionnaires");
      assert.equal(all.body.questionnaires.length, 2);
    }
  });

  it("reads another flow's questionnaire or import as 404 on every route, not 403", async () => {
    const { ctx, hr, eng, hrImport, engImport } = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    const post = (path: string, body: unknown = {}) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    assert.equal((await app.request(`/questionnaires/${hr}`)).status, 200);
    assert.equal((await app.request(`/questionnaires/${eng}`)).status, 404);
    assert.equal((await app.request(`/questionnaires/${eng}/export?format=md`)).status, 404);
    assert.equal((await post(`/questionnaires/${eng}/items/missing/approve`)).status, 404);
    assert.equal((await post(`/questionnaires/${eng}/approve-reused`)).status, 404);

    assert.equal((await app.request(`/questionnaire-imports/${hrImport}`)).status, 200);
    assert.equal((await app.request(`/questionnaire-imports/${engImport}`)).status, 404);
    const confirmation = {
      sheets: [
        {
          sheetIndex: 0,
          include: true,
          mapping: {
            sheetIndex: 0,
            role: "questions",
            headerRow: 0,
            questionColumn: 0,
            answerColumn: null,
            responseTypeColumn: null,
            sectionHeadingColumn: null,
            confidence: "high",
            reason: "header row"
          }
        }
      ]
    };
    assert.equal((await post(`/questionnaire-imports/${engImport}/confirm`, confirmation)).status, 404);
    assert.equal((await app.request(`/questionnaire-imports/${engImport}`, { method: "DELETE" })).status, 404);

    for (const who of [SUPER, service()]) {
      assert.equal((await appFor(ctx, who).request(`/questionnaires/${eng}`)).status, 200);
      assert.equal((await appFor(ctx, who).request(`/questionnaire-imports/${engImport}`)).status, 200);
    }
  });

  it("still answers 403 when the caller can read the questionnaire but not manage it", async () => {
    const ctx = twoFlowCtx();
    ctx.knowledgeConfig.roleGrants = { ...ctx.knowledgeConfig.roleGrants, "kb-hr-readers": { hr: ["read"] } };
    const hr = (await ctx.stores.questionnaires.create({ name: "hr batch", flowId: "hr", questions: [] })).id;
    const res = await appFor(ctx, human(["kb-hr-readers"])).request(`/questionnaires/${hr}/approve-reused`, {
      method: "POST"
    });
    assert.equal(res.status, 403);
  });
});

describe("seed plan reads flow scoping (AZ37)", () => {
  async function seeded(): Promise<{ ctx: AppContext; hr: string; eng: string }> {
    const ctx = twoFlowCtx();
    const plan = async (flowId: string) =>
      (
        await ctx.stores.seedPlans.create({
          flowId,
          origin: "manual",
          charterProposed: false,
          personaProposed: false,
          items: [],
          rationale: "r",
          outlineJobId: `outline-${flowId}`,
          sourceHash: "h"
        })
      ).id;
    return { ctx, hr: await plan("hr"), eng: await plan("eng") };
  }

  it("reads a plan the caller cannot manage as 404 on every route, not 403", async () => {
    const { ctx, hr, eng } = await seeded();
    const app = appFor(ctx, HR_CURATOR);
    const post = (path: string, body: unknown = {}) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    assert.equal((await app.request(`/seed-plans/${hr}`)).status, 200);
    assert.equal((await app.request(`/seed-plans/${eng}`)).status, 404);
    assert.equal(
      (
        await app.request(`/seed-plans/${eng}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ charter: "x" })
        })
      ).status,
      404
    );
    assert.equal((await post(`/seed-plans/${eng}/approve`)).status, 404);
    assert.equal((await post(`/seed-plans/${eng}/revise`, { instruction: "tighten it" })).status, 404);
    assert.equal((await post(`/seed-plans/${eng}/dismiss`)).status, 404);
    // An ask grant is no manage grant: hidden too.
    assert.equal((await appFor(ctx, HR_ASKER).request(`/seed-plans/${hr}`)).status, 404);

    for (const who of [SUPER, service()]) {
      assert.equal((await appFor(ctx, who).request(`/seed-plans/${eng}`)).status, 200);
    }
  });
});
