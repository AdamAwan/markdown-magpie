import type { GapCandidate, PersistedGapCluster } from "@magpie/core";
import type { AppContext } from "../../context.js";
import type { FanoutBudget } from "../../platform/maintenance-fanout.js";
import { collectOpenPullRequestContext, draftFromGaps } from "../proposals/service.js";
import { reconcileGaps as runReconcileGaps } from "../../scheduling/gap-reconciler.js";

export async function listCandidates(ctx: AppContext, limit: number): Promise<GapCandidate[]> {
  return ctx.stores.questionLogs.listGapCandidates(limit);
}

// Runs one gap→PR reconcile tick for a configured flow (clustering, then drafting
// and publication enqueue — or, when the cluster set needs re-judging, enqueueing
// the reshape AI job, whose completion drafts). Never waits on a job.
// This is the thin endpoint the maintenance watcher's process_gaps_to_pull_requests
// runner POSTs; the heavy orchestration stays here in the API.
export async function reconcileFlow(ctx: AppContext, flowId: string): Promise<void> {
  await runReconcileGaps(ctx, flowId);
}

// Fast read over the persisted clusters the reconciler maintains — no model call.
// Each active cluster is enriched with its gap summaries/question ids and the
// proposal (if any) linked to it, matching the SuggestedGapCluster fields the UI
// already renders plus the persisted lineage fields.
export async function listClusters(ctx: AppContext, limit: number): Promise<PersistedGapCluster[]> {
  const clusters = await ctx.stores.gapClusters.listActiveClusters();
  const proposals = await ctx.stores.proposals.list(500);
  const proposalByCluster = new Map(proposals.filter((p) => p.gapClusterId).map((p) => [p.gapClusterId as string, p]));

  const result: PersistedGapCluster[] = [];
  for (const cluster of clusters.slice(0, limit)) {
    const memberships = await ctx.stores.gapClusters.listMembershipsForCluster(cluster.id);
    // Show only still-open gaps: a reshape can leave a resolved gap as an active
    // member until the next reconcile prunes it, but it must not surface here.
    const gapIds = await ctx.stores.questionLogs.listUnresolvedGapIds(memberships.map((m) => m.gapId));
    const { summaries, questionIds } = await ctx.stores.questionLogs.gapDetailsForIds(gapIds);
    const proposal = proposalByCluster.get(cluster.id);
    result.push({
      id: cluster.id,
      title: cluster.title,
      summaries,
      questionIds,
      count: questionIds.length,
      rationale: cluster.rationale,
      flowId: cluster.flowId,
      status: "active",
      proposalId: proposal?.id,
      proposalStatus: proposal?.status,
      lastReconciledAt: cluster.updatedAt
    });
  }
  return result;
}

// Drafts one proposal from a persisted cluster. The cluster's own flow routes the
// draft, so the caller only supplies optional target/destination overrides; a
// destination override must be the cluster flow's own unless crossFlowOverrides is
// set (docs/authorization.md AZ38 — enforced in draftFromGaps).
// Drafting is enqueue-only: the proposal is created later by the AI-job completion
// path, which links it back to its cluster.
export async function draftFromCluster(
  ctx: AppContext,
  clusterId: string,
  overrides: { targetPath?: string; destinationId?: string; crossFlowOverrides?: boolean },
  // The maintenance fan-out budget (#288b), passed only by the reconciler's
  // autonomous drafting path. When present the draft enqueue admits through it and
  // a shed returns { ok:false, code:"capacity" }; the on-demand path omits it.
  admission?: { budget: FanoutBudget }
) {
  const cluster = await ctx.stores.gapClusters.getCluster(clusterId);
  if (!cluster || cluster.status !== "active") {
    return { ok: false as const, code: "cluster_not_found" };
  }
  const memberships = await ctx.stores.gapClusters.listMembershipsForCluster(clusterId);
  // Draft only the cluster's still-open gaps, so a partially-resolved cluster
  // never re-raises content a merged proposal already covered.
  const unresolvedGapIds = await ctx.stores.questionLogs.listUnresolvedGapIds(memberships.map((m) => m.gapId));
  const { summaries } = await ctx.stores.questionLogs.gapDetailsForIds(unresolvedGapIds);
  // Give the drafter this flow's in-flight proposals / open PRs (from the
  // snapshot) so it can build on or avoid duplicating them. Exclude this
  // cluster's own proposal so a draft never sees its own PR.
  const openPullRequests = await collectOpenPullRequestContext(ctx, cluster.flowId, {
    excludeClusterId: clusterId
  });
  const outcome = await draftFromGaps(ctx, summaries, {
    flowId: cluster.flowId,
    // Clustering is per-flow, so resolve the cluster's gaps within its own flow —
    // including the un-routed/default flow, which has no flowId to name.
    candidateScope: { kind: "flow", flowId: cluster.flowId },
    targetPath: overrides.targetPath,
    destinationId: overrides.destinationId,
    crossFlowOverrides: overrides.crossFlowOverrides,
    openPullRequests,
    gapClusterId: clusterId,
    ...(admission ? { admission } : {})
  });
  if (!outcome.ok) {
    return outcome;
  }
  // Drafting is enqueue-only: the proposal is created later by the job-completion
  // path, which links it back to its cluster. Nothing to link synchronously here.
  return outcome;
}
