import type {
  CorrectDocumentJobInput,
  DedupeDocumentsJobInput,
  ImproveDocumentJobInput,
  DraftContext,
  DraftMarkdownProposalJobInput,
  DraftMarkdownProposalJobOutput,
  DraftSeedDocumentJobInput,
  GapCandidate,
  OpenPullRequestContext,
  Proposal,
  ProvenanceClaim,
  QuestionLog,
  RepositoryRef,
  SourceDescriptor,
  SplitDocumentJobInput
} from "@magpie/core";
import type { JobView, verifyGapClosureOutputSchema } from "@magpie/jobs";
import { IN_FLIGHT_JOB_STATES, createJob, parseCompletedJobOutput } from "../jobs/service.js";
import { withFlowRunLockWaiting } from "../../scheduling/run-lock.js";
import type { OrchestrationFollowup } from "../../stores/orchestration-followup-store.js";
import { evaluateClosure, proposalTargetPaths } from "./closure-eval.js";
import { fileURLToPath } from "node:url";
import { deleteLocalProposalBranch, mergeLocalProposalBranch, resolveLocalGitTargetBranch } from "@magpie/git";
import { z } from "zod";
import {
  answerQuestionOutputSchema,
  correctDocumentOutputSchema,
  dedupeDocumentsOutputSchema,
  draftMarkdownProposalOutputSchema,
  draftSeedDocumentOutputSchema,
  improveDocumentOutputSchema,
  publishProposalInputSchema,
  publishProposalOutputSchema,
  splitDocumentOutputSchema
} from "@magpie/jobs";
import { PROPOSAL_STATUSES, TERMINAL_PROPOSAL_STATUSES, resolveProposalTargetPath } from "@magpie/core";
import type { AppContext } from "../../context.js";
import type { ProposalListOptions } from "../../stores/proposal-store.js";
import type { GapCandidateScope } from "../../stores/question-log-store.js";
import type { ConfiguredKnowledgeFlow } from "../../stores/knowledge-repositories.js";
import {
  defaultDestinationId,
  destinationSubpath,
  findRepositoryForProposal,
  isFileUrl,
  resolveConfiguredRepositoryLocalPath,
  selectDestinationForProposal,
  selectFlow
} from "../../platform/repositories.js";
import { projectSourceDescriptors } from "../../platform/source-descriptors.js";
import { type AiProviderName } from "../../platform/providers.js";
import type { FanoutBudget } from "../../platform/maintenance-fanout.js";
import { buildAnswerQuestionInput, recordAnswerQuestionLog } from "../../platform/answer-question.js";
import { logger } from "../../logger.js";
import { advisoryNote, collectAdvisoryHeadings, flagAdvisoryDraft } from "./register-check.js";
import { attributionForMergedProposal } from "./change-attribution.js";
import { rejectUnsafeChangeset } from "../../scheduling/changeset.js";

type PublishProposalJobOutput = z.infer<typeof publishProposalOutputSchema>;

export async function list(ctx: AppContext, limit: number, options?: ProposalListOptions): Promise<Proposal[]> {
  const proposals = await ctx.stores.proposals.list(limit, options);
  return proposals.map((proposal) => serveProposal(ctx, proposal));
}

export async function get(ctx: AppContext, id: string): Promise<Proposal | undefined> {
  const proposal = await ctx.stores.proposals.get(id);
  return proposal ? serveProposal(ctx, proposal) : undefined;
}

// Attaches the API-computed (non-persisted) view fields to a proposal before it is
// served: whether its destination is local-git, and the destination's PAT env var
// name when it overrides the host default (so the watcher's PR-poll/comment jobs
// authenticate a repo held by another account).
function serveProposal(ctx: AppContext, proposal: Proposal): Proposal {
  const tokenEnv = selectDestinationForProposal(ctx.repositoryDeps(), proposal)?.tokenEnv;
  return {
    ...proposal,
    localGitDestination: isLocalGitDestination(ctx, proposal),
    ...(tokenEnv ? { destinationTokenEnv: tokenEnv } : {})
  };
}

export async function updateStatus(
  ctx: AppContext,
  id: string,
  status: Proposal["status"]
): Promise<Proposal | undefined> {
  return ctx.stores.proposals.updateStatus(id, status);
}

// The number of failed closure verifications a triggering question tolerates
// before its gap is flagged for a human instead of auto-redrafting.
const CLOSURE_RETRY_CAP = 2;

// How many re-ask JOBS one triggering question gets within a single verification
// (each with its own pg-boss retry budget) before the verification stops
// re-driving it. This bounds INFRASTRUCTURE failure — a re-ask that failed, was
// cancelled, expired in the queue or vanished — and is unrelated to
// CLOSURE_RETRY_CAP, which counts real still_open verdicts. Mirrors the three
// attempts the verify_gap_closure job used to get when it bounded-waited.
const REASK_ATTEMPT_CAP = 3;

type VerifyGapClosureOutput = z.infer<typeof verifyGapClosureOutputSchema>;

// The per-question outcome Phase 1 of verifyGapClosure produces before anything is
// written. A question whose re-ask has not produced an answer yet is `pending` —
// deliberately NOT a still_open *content* verdict (#150): the re-ask may still be
// queued, running, or have failed on infrastructure, and none of those say
// anything about whether the merged document answers the question.
type QuestionOutcome =
  | { kind: "already-closed"; questionId: string }
  | { kind: "settled"; questionId: string }
  | { kind: "missing-log"; questionId: string }
  | { kind: "pending"; questionId: string }
  // Every re-ask this question was allowed has ended without an answer (failed,
  // cancelled, expired, or vanished). Still NOT a content verdict — nothing is
  // known about the merged document — but no longer worth waiting for either:
  // the question is handed to a human instead of being re-asked forever.
  | { kind: "exhausted"; questionId: string; original: QuestionLog; attempts: number }
  | {
      kind: "reasked";
      questionId: string;
      original: QuestionLog;
      reaskedQuestionId: string;
      verdict: "closed" | "still_open";
      confidence: string;
      cited: boolean;
      detail: string;
    };

// What a verify_gap_closure follow-up row carries (see
// stores/orchestration-followup-store.ts): which triggering question the re-ask
// job answers, and the synthetic question log it was recorded under.
const reaskContextSchema = z.object({ questionId: z.string(), reaskedQuestionId: z.string() });

// The slice of a completed re-ask's answer the closure test reads. Persisted on
// the follow-up row once the re-ask completes, so a verification whose siblings
// are still running never depends on the job row surviving retention. `answer`
// is null for a job that completed with an output the answer contract rejects —
// which the closure test scores as still_open, as it always has.
const reaskAnswerSchema = answerQuestionOutputSchema.pick({ confidence: true, citations: true, gaps: true });
const reaskResultSchema = z.object({ answer: reaskAnswerSchema.nullable() });
type ReaskAnswer = z.infer<typeof reaskAnswerSchema>;

// True when a verify_gap_closure job for this proposal is already queued or
// running. The JobBroker interface's create() takes no dedup option (pg-boss's
// own singletonKey only dedups under its non-"standard" queue policies, which
// this catalog does not opt this queue into), so overlap protection is a
// broker query by type + in-flight state + matching proposalId (its whole input
// shape is `{ proposalId }` — see verifyGapClosureInputSchema), the same
// broker-agnostic pattern isTaskRunning uses in
// features/scheduled-tasks/service.ts. This is belt-and-braces against a race
// between two concurrent merge cascades; the primary defence is the transition
// guard in routes.ts (only a genuine draft/branch-pushed/pr-opened → merged
// transition schedules a cascade at all).
async function isVerifyGapClosureInFlight(ctx: AppContext, proposalId: string): Promise<boolean> {
  const jobs = await ctx.jobs.findMatchingJobs({ type: "verify_gap_closure", inFlight: true, input: { proposalId } });
  return jobs.length > 0;
}

// True when a verify_gap_closure job for this proposal exists in ANY state —
// queued, running, or already terminal (completed / failed / cancelled).
// Distinct from isVerifyGapClosureInFlight, which counts only non-terminal
// states: for the durable-cascade marker below we care whether the post-merge
// cascade ever succeeded in *enqueuing* verification at all, not whether it is
// running right now. A verify job that terminally failed exhausted its OWN retry
// budget — that is the verify job's concern, not an orphaned cascade to re-drive.
async function hasAnyVerifyGapClosureJob(ctx: AppContext, proposalId: string): Promise<boolean> {
  const jobs = await ctx.jobs.findMatchingJobs({ type: "verify_gap_closure", input: { proposalId } });
  return jobs.length > 0;
}

// True when a merged proposal's post-merge cascade has NOT durably completed:
// it is merged, still carries triggering questions to verify, has no closure
// verdict yet, and no verify_gap_closure job has ever been enqueued for it. This
// is the orphaned-merge marker (#282). Merge status is persisted synchronously,
// but the cascade that enqueues verify_gap_closure runs either in the
// fire-and-forget BackgroundRunner (manual / local-git merges — lost on an API
// restart) or inside the replayable completeJob side-effect block (GitHub
// PR-poll — where committing status=merged BEFORE the cascade defeats the
// 500-replay guard that keys on status). Either can be interrupted after the
// merge is recorded but before verification is enqueued, leaving the proposal
// permanently `merged` with unset closureStatus and its gaps never verified.
//
// Both the reconciler sweep and the replay-safe PR transition key on this marker
// to re-drive runMergeCascade (which is itself idempotent), rather than on the
// proposal status the transition guard mutates. Keying on job existence (not
// in-flight) means a proposal whose verify job already landed is never re-swept.
export async function mergeCascadeIncomplete(ctx: AppContext, proposal: Proposal): Promise<boolean> {
  if (proposal.status !== "merged" || proposal.closureStatus) {
    return false;
  }
  if ((proposal.triggeringQuestionIds ?? []).length === 0) {
    return false;
  }
  return !(await hasAnyVerifyGapClosureJob(ctx, proposal.id));
}

// The work that must happen once a proposal is merged, shared by the manual
// "Mark merged" endpoint and the pull-request poller: re-index the destination
// knowledge base, then verify (rather than assume) that the merge closed its
// gaps. Gap resolution is no longer blind — it is gated on re-asking the
// triggering questions (see verifyGapClosure), enqueued here as a job so the
// re-asks run through the normal queue-only answer path.
//
// Enqueueing verification is idempotent per proposal: a proposal whose closure
// was already verified (closureStatus set) or whose verification is already
// queued/running is not re-enqueued, so a merge cascade that somehow runs
// twice for the same proposal (a race between callers, rather than the
// ordinary retried-POST case routes.ts already guards against) cannot
// double-enqueue the job and double-count a still-open verdict against
// CLOSURE_RETRY_CAP.
export async function runMergeCascade(
  ctx: AppContext,
  proposal: Proposal
): Promise<{ reindexed: boolean; verificationEnqueued: boolean }> {
  const reindexOutcome = await reindexDestinationForProposal(ctx, proposal);
  const reindexed = reindexOutcome === "reindexed";
  // Seed / clusterless proposals have no triggering questions to re-ask, so there
  // is nothing to verify (and nothing was ever resolved for them).
  const hasTriggers = (proposal.triggeringQuestionIds ?? []).length > 0;
  // A failed re-index is an infrastructure problem, not a content verdict: verifying
  // against an index that lacks the merged doc would deterministically score
  // still_open and burn a CLOSURE_RETRY_CAP strike. Skip verification and leave
  // closureStatus unset so the proposal reads as "unverified" rather than "reopened".
  // (A "skipped" re-index — no destination/repository matched — keeps the old
  // behavior: the index was never going to change, so verification still runs.)
  if (reindexOutcome === "failed") {
    if (hasTriggers && !proposal.closureStatus) {
      logger.warn({ proposalId: proposal.id }, "skipping gap-closure verification: destination reindex failed");
    }
    return { reindexed, verificationEnqueued: false };
  }
  if (!hasTriggers || proposal.closureStatus || (await isVerifyGapClosureInFlight(ctx, proposal.id))) {
    return { reindexed, verificationEnqueued: false };
  }
  await ctx.jobs.create("verify_gap_closure", { proposalId: proposal.id });
  logger.info({ proposalId: proposal.id }, "enqueued gap-closure verification for merged proposal");
  return { reindexed, verificationEnqueued: true };
}

// Re-asks each triggering question of a merged proposal and checks whether the
// merged document now answers it (deterministically: a confident answer that
// cites one of the proposal's target docs). All triggering questions must close
// for the gap to resolve; any still-open question reopens the gap (carrying the
// verification detail) so it re-drafts — until the retry cap, past which it is
// flagged for a human.
//
// NON-BLOCKING and RE-ENTRANT. The re-asks are enqueued answer_question jobs a
// provider watcher claims; this function never waits for them. It is called
// twice over a verification's life:
//
//   - as the ORCHESTRATOR (the verify_gap_closure job, `enqueue: true`): enqueue a
//     re-ask for every question that needs one and has none usable, then return
//     `closureStatus: "pending"`;
//   - as the CONTINUATION (each re-ask's completion, `enqueue: false`, via
//     continueGapClosureFromCompletedJob): once every question has an answer,
//     commit the verdicts.
//
// Either call commits if everything is already answered, so the two cannot get
// out of step, and re-running the orchestrator is always safe: it reuses the
// re-asks already in flight or answered instead of paying for new ones.
//
// The whole evaluation runs under a per-proposal lock. Two re-asks of one
// proposal completing at the same instant on two watchers would otherwise both
// see "everything answered" and both commit, double-recording every verdict and
// double-counting a still_open against CLOSURE_RETRY_CAP.
export async function verifyGapClosure(
  ctx: AppContext,
  proposal: Proposal,
  options: { enqueue?: boolean } = {}
): Promise<VerifyGapClosureOutput> {
  return withFlowRunLockWaiting(ctx.pool, "verify_gap_closure", proposal.id, async () => {
    // Re-read the verdict under the lock: the caller's copy predates it, and the
    // entry guard below is only sound against the committed state.
    const committed = await ctx.stores.proposals.get(proposal.id);
    const closureStatus = committed?.closureStatus ?? proposal.closureStatus;
    return verifyGapClosureLocked(ctx, { ...proposal, closureStatus }, options.enqueue ?? true);
  });
}

async function verifyGapClosureLocked(
  ctx: AppContext,
  proposal: Proposal,
  enqueue: boolean
): Promise<VerifyGapClosureOutput> {
  // Entry guard: a proposal already carries a closureStatus once one run has
  // recorded a verdict for it. Re-running would re-ask every triggering
  // question (duplicate LLM spend) and, worse, record a second "still_open" row
  // per question into the unscoped counter countPriorStillOpen sums for
  // CLOSURE_RETRY_CAP — so a single transient failure would count twice toward
  // the cap. This is the last line of defence: even if two verify_gap_closure
  // jobs land for the same proposal (racing enqueues, a duplicate /verify-closure
  // callback, a late re-ask completion), only the first to reach here does the work.
  if (proposal.closureStatus) {
    logger.info(
      { proposalId: proposal.id, closureStatus: proposal.closureStatus },
      "gap-closure verification already recorded for this proposal; skipping re-verification"
    );
    return { proposalId: proposal.id, closureStatus: proposal.closureStatus, perQuestion: [] };
  }

  const questionIds = proposal.triggeringQuestionIds ?? [];
  // Compare in ONE path space: citations carry indexed-subtree-relative paths
  // (subpath stripped), so strip the destination's subpath off the proposal's
  // target paths too. Resolve the destination with the same helper the publisher
  // uses, so both handle an explicit destinationId and the inferred single/subpath
  // match identically.
  const subpath = selectDestinationForProposal(ctx.repositoryDeps(), proposal)?.subpath;
  const targetPaths = proposalTargetPaths(proposal, subpath);

  // Prior-round short-circuit: a run that recorded `closed` verdicts for some
  // questions and then died mid-commit (before setClosureStatus persisted the
  // status the entry guard above keys on) is re-driven from the top. Re-asking a
  // question this proposal already verified closed would burn a fresh
  // answer_question chat call to re-learn a settled verdict — so read the
  // proposal's already-closed questions once and skip their re-asks.
  const alreadyClosed = await ctx.stores.gapClosureVerifications.questionsWithClosedVerdict(proposal.id);

  // The re-asks this verification has already made, grouped by triggering question.
  const reasksByQuestion = new Map<string, OrchestrationFollowup[]>();
  for (const row of await ctx.stores.orchestrationFollowups.listByScope("verify_gap_closure", proposal.id)) {
    const context = reaskContextSchema.safeParse(row.context);
    if (!context.success) {
      continue;
    }
    const bucket = reasksByQuestion.get(context.data.questionId);
    if (bucket) {
      bucket.push(row);
    } else {
      reasksByQuestion.set(context.data.questionId, [row]);
    }
  }

  // PHASE 1 — plan every triggering question. Nothing is written to the closure
  // record here: Phase 1 only reads, and (as the orchestrator) enqueues re-asks.
  const outcomes: QuestionOutcome[] = [];
  for (const questionId of questionIds) {
    outcomes.push(
      await planQuestion(ctx, proposal, questionId, targetPaths, alreadyClosed, {
        reasks: reasksByQuestion.get(questionId) ?? [],
        enqueue
      })
    );
  }

  // PHASE 1b — an unanswered re-ask must never become a content verdict. A re-ask
  // still queued or running, or one that failed (no provider watcher, a provider
  // outage), is NOT evidence the merged doc fails to answer the question:
  // recording still_open for it would wrongly reopen/park a correctly-merged doc
  // and burn a CLOSURE_RETRY_CAP strike (#150). So while ANY question is pending,
  // nothing is committed — not even the questions that already have answers —
  // and the proposal stays unverified. The re-ask's completion resumes here.
  const pending = outcomes.filter((outcome) => outcome.kind === "pending");
  if (pending.length > 0) {
    logger.info(
      { proposalId: proposal.id, pending: pending.length, questions: questionIds.length },
      "gap-closure verification waiting on re-asks; nothing recorded until every one has an answer"
    );
    return { proposalId: proposal.id, closureStatus: "pending", perQuestion: [] };
  }

  // PHASE 2 — commit the settled outcomes. Sequential because the still_open branch's
  // countPriorStillOpen reads rows written by earlier iterations of this same loop.
  const perQuestion: VerifyGapClosureOutput["perQuestion"] = [];
  let needsAttention = false;
  let unverifiable = false;

  for (const outcome of outcomes) {
    const { questionId } = outcome;

    if (outcome.kind === "already-closed") {
      // A prior (crashed) round of THIS verification already recorded a `closed`
      // verdict for this question. Don't re-ask or record a duplicate row; just
      // re-drive the idempotent gap resolution (in case the earlier round died
      // between recording the verdict and resolving the gaps) and carry the closed
      // verdict into the aggregation below.
      await resolveGapsForClosedQuestion(ctx, questionId, proposal);
      perQuestion.push({ questionId, reaskedQuestionId: null, verdict: "closed" });
      continue;
    }

    if (outcome.kind === "missing-log") {
      // The triggering question is gone; we could not re-ask it, so we cannot claim
      // closure. Record it as still-open (no re-ask) and escalate — leaving this
      // silent would freeze the proposal at "reopened" with no gap filed and no
      // signal for a human to act on. This is a PERMANENT condition, not the
      // pending-re-ask case Phase 1b holds on: re-running will never bring the log
      // back, so it is committed as a verdict rather than waited for.
      await ctx.stores.gapClosureVerifications.record({
        proposalId: proposal.id,
        gapClusterId: proposal.gapClusterId,
        questionId,
        verdict: "still_open",
        confidence: "unknown",
        citedMergedDoc: false,
        detail: "triggering question log not found; could not re-ask"
      });
      perQuestion.push({ questionId, reaskedQuestionId: null, verdict: "still_open" });
      needsAttention = true;
      continue;
    }

    if (outcome.kind === "settled") {
      // The gap(s) this proposal set out to close for this question were already
      // resolved or dismissed before verification ran (a sibling's resolveGaps, a
      // reconciler dismissal, or a human). Record a `closed` audit row without
      // re-asking or re-filing — see planQuestion for the full rationale.
      await ctx.stores.gapClosureVerifications.record({
        proposalId: proposal.id,
        gapClusterId: proposal.gapClusterId,
        questionId,
        verdict: "closed",
        confidence: "unknown",
        citedMergedDoc: false,
        detail: "addressed gap already resolved or dismissed before verification ran; re-ask skipped"
      });
      perQuestion.push({ questionId, reaskedQuestionId: null, verdict: "closed" });
      continue;
    }

    if (outcome.kind === "pending") {
      // Unreachable: Phase 1b returns while any outcome is pending, so none reach
      // here. The guard is only to narrow the union to `reasked` for the compiler.
      continue;
    }

    if (outcome.kind === "exhausted") {
      // The re-ask never produced an answer and its attempts are spent. This is an
      // infrastructure outcome, so — the #150 invariant — NO verdict is recorded:
      // no gap_closure_verification row, nothing counted against
      // CLOSURE_RETRY_CAP, no reopened gap that would re-draft a possibly-correct
      // document, and no entry in perQuestion. What it must not be is silent, so
      // the question is PARKED for a human (the same surface a capped still_open
      // lands on) with a note saying verification could not run. Dismissing it
      // accepts the merge; retrying it re-admits the gap.
      unverifiable = true;
      const summary = await reopenSummaryFor(ctx, outcome.original, proposal, questionId);
      await ctx.stores.questionLogs.recordVerificationGap(questionId, {
        summary,
        note:
          `Could not verify: ${outcome.attempts} re-ask attempt(s) ended without an answer ` +
          "(an infrastructure failure, not a verdict on the merged document). " +
          "Dismiss if the merged document answers the question; retry to re-draft.",
        parked: true
      });
      logger.error(
        { proposalId: proposal.id, questionId, attempts: outcome.attempts },
        "gap-closure verification gave up on a re-ask that never answered; question parked for a human (no verdict recorded)"
      );
      continue;
    }

    // outcome.kind === "reasked": a real re-ask that reached a completed answer.
    await ctx.stores.gapClosureVerifications.record({
      proposalId: proposal.id,
      gapClusterId: proposal.gapClusterId,
      questionId,
      reaskedQuestionId: outcome.reaskedQuestionId,
      verdict: outcome.verdict,
      confidence: outcome.confidence,
      citedMergedDoc: outcome.cited,
      detail: outcome.detail
    });
    perQuestion.push({ questionId, reaskedQuestionId: outcome.reaskedQuestionId, verdict: outcome.verdict });

    if (outcome.verdict === "closed") {
      // This question's re-ask confirmed closure: resolve its matching gaps
      // immediately, regardless of siblings' outcomes. This allows per-question
      // resolution even if a sibling is still_open.
      await resolveGapsForClosedQuestion(ctx, questionId, proposal);
    } else {
      // countPriorStillOpen includes the row just recorded, so the Nth *distinct
      // proposal* to fail reads as N. Bound it to since the question's prior
      // verification-lineage gap (if any) was resolved/dismissed, so a question
      // fixed or dismissed by a human starts a fresh retry budget instead of
      // carrying an old, permanently-burned count forward (see
      // countPriorStillOpen's doc comment for the full rationale).
      const sinceReset = verificationLineageResetSince(outcome.original);
      const failures = await ctx.stores.gapClosureVerifications.countPriorStillOpen(questionId, sinceReset);
      const capped = failures >= CLOSURE_RETRY_CAP;
      if (capped) {
        needsAttention = true;
      }
      const summary = await reopenSummaryFor(ctx, outcome.original, proposal, questionId);
      await ctx.stores.questionLogs.recordVerificationGap(questionId, {
        summary,
        note: outcome.detail,
        parked: capped
      });
    }
  }

  // A question that could not be verified at all (re-asks exhausted) always
  // escalates the proposal: it is neither verified_closed nor an ordinary reopen.
  const closureStatus: NonNullable<Proposal["closureStatus"]> = unverifiable
    ? "needs_attention"
    : perQuestion.some((question) => question.verdict === "still_open")
      ? needsAttention
        ? "needs_attention"
        : "reopened"
      : "verified_closed";

  if (closureStatus === "verified_closed") {
    // Verified: now (and only now) resolve the gaps the proposal set out to close.
    await resolveGapsForMergedProposal(ctx, proposal);
  }

  await ctx.stores.proposals.setClosureStatus(proposal.id, closureStatus);
  // The verdict is recorded; the re-ask rows have served their purpose. Dropped
  // only AFTER setClosureStatus so a crash in between re-drives into the entry
  // guard rather than into a fresh round of re-asks.
  await ctx.stores.orchestrationFollowups.deleteScope("verify_gap_closure", proposal.id);
  logger.info(
    { proposalId: proposal.id, closureStatus, questions: perQuestion.length },
    "gap-closure verification complete"
  );
  return { proposalId: proposal.id, closureStatus, perQuestion };
}

// The continuation: a completed answer_question job that is a gap-closure re-ask
// resumes its proposal's verification. Called from the completion dispatcher
// (completeJob) for every completed answer job; the follow-up row is what tells a
// re-ask apart from a live ask, so this is a no-op for everything else. Never
// enqueues — a completion only ever commits what has arrived.
export async function continueGapClosureFromCompletedJob(ctx: AppContext, job: JobView | undefined): Promise<void> {
  if (!job || job.type !== "answer_question") {
    return;
  }
  const followup = await ctx.stores.orchestrationFollowups.get(job.id);
  if (!followup || followup.orchestrator !== "verify_gap_closure") {
    return;
  }
  const proposal = await ctx.stores.proposals.get(followup.scopeKey);
  if (!proposal) {
    return;
  }
  await verifyGapClosure(ctx, proposal, { enqueue: false });
}

// THE SWEEPER'S ENTRY POINT. Re-drives a verification that has stalled: a merged
// proposal with no verdict whose re-asks were enqueued but whose continuation
// will never fire by itself. Called for each such proposal on every reconcile
// tick (gap-reconciler's sweepStalledGapClosureVerifications). Every stuck path
// ends here:
//   - the re-ask COMPLETED but its completion-side continuation was lost (the
//     watcher exhausted its complete() retries, the API restarted, the lock wait
//     timed out three times) → its persisted answer is read off the job and the
//     verdict committed;
//   - the re-ask FAILED terminally, was CANCELLED, EXPIRED/dead-lettered inside
//     the queue without failJob ever running, or is simply GONE → a replacement
//     is enqueued, up to REASK_ATTEMPT_CAP per question, after which the question
//     is parked and the proposal marked needs_attention.
// A re-ask still queued or running is left alone. It is exactly the orchestrator
// call (verifyGapClosure, enqueue: true) — re-entrant, locked per proposal, and
// bound by the same rule that only a `completed` re-ask is ever a verdict.
//
// Returns false (and does nothing) for a proposal that is not a stalled
// verification: not merged, already has a verdict, or has no re-ask rows — the
// last being a cascade that never started, which is mergeCascadeIncomplete's
// business (#282), not this sweep's.
export async function redriveStalledGapClosure(ctx: AppContext, proposal: Proposal): Promise<boolean> {
  if (proposal.status !== "merged" || proposal.closureStatus) {
    return false;
  }
  if ((proposal.triggeringQuestionIds ?? []).length === 0) {
    return false;
  }
  const reasks = await ctx.stores.orchestrationFollowups.listByScope("verify_gap_closure", proposal.id);
  if (reasks.length === 0) {
    return false;
  }
  const result = await verifyGapClosure(ctx, proposal);
  return result.closureStatus !== "pending";
}

// A gap-closure re-ask that failed TERMINALLY (its own pg-boss retry budget is
// spent). Nothing is recorded — an infrastructure failure is never a verdict
// (#150) — so the proposal simply stays unverified, exactly as it did when a
// verify_gap_closure job exhausted its retries. Nothing is re-enqueued from here
// (a failure hook that re-asks would loop as fast as the provider fails): the
// next reconcile tick's sweep (redriveStalledGapClosure) replaces the re-ask, up
// to REASK_ATTEMPT_CAP. Retrying the failed job from the Jobs console also works.
export async function noteGapClosureReaskFailed(ctx: AppContext, job: JobView, reason: string): Promise<void> {
  if (job.type !== "answer_question") {
    return;
  }
  const followup = await ctx.stores.orchestrationFollowups.get(job.id);
  if (!followup || followup.orchestrator !== "verify_gap_closure") {
    return;
  }
  logger.error(
    { proposalId: followup.scopeKey, jobId: job.id, err: reason },
    "gap-closure re-ask failed terminally; no verdict recorded. " +
      "The next reconcile tick re-asks it (bounded), or retry the job to resume verification sooner"
  );
}

// Plans one triggering question WITHOUT writing a verdict: this is Phase 1 of
// verifyGapClosure. It classifies the question (already-closed / missing-log /
// settled) or resolves its re-ask, and — key to #150 — reports a re-ask that has
// not reached a completed answer as `pending` rather than folding it into a
// still_open content verdict. The caller commits the returned outcomes only once
// none are pending.
async function planQuestion(
  ctx: AppContext,
  proposal: Proposal,
  questionId: string,
  targetPaths: Set<string>,
  alreadyClosed: Set<string>,
  reask: { reasks: OrchestrationFollowup[]; enqueue: boolean }
): Promise<QuestionOutcome> {
  if (alreadyClosed.has(questionId)) {
    logger.info(
      { proposalId: proposal.id, questionId },
      "gap-closure verification: question already verified closed in a prior round; skipping re-ask"
    );
    return { kind: "already-closed", questionId };
  }

  const original = await ctx.stores.questionLogs.get(questionId);
  if (!original) {
    logger.warn(
      { proposalId: proposal.id, questionId },
      "gap-closure verification: triggering question log not found; escalating to needs_attention"
    );
    return { kind: "missing-log", questionId };
  }

  // Settled-gap short-circuit: the gap(s) this proposal set out to close for this
  // question may already be resolved or dismissed by the time verification runs — a
  // sibling proposal's cross-proposal resolveGaps, a reconciler critic dismissal, or
  // a human. Re-asking then costs a full answer_question chat call to learn nothing
  // (and a still_open verdict would re-file an OPEN verification gap over the settled
  // one — resurrecting a deliberately dismissed gap into candidacy). A deterministic
  // DB read replaces that LLM call: report `settled` and the caller records a
  // `closed` audit row. Falls through to a re-ask when the proposal's summaries name
  // none of this question's gaps (nothing to reason about).
  if (addressedGapsAllSettled(original, proposal)) {
    logger.info(
      { proposalId: proposal.id, questionId },
      "gap-closure verification: addressed gap already resolved/dismissed; skipping re-ask"
    );
    return { kind: "settled", questionId };
  }

  let state = await resolveReasks(ctx, reask.reasks);
  if (state.kind === "none" && reask.enqueue) {
    if (reask.reasks.length >= REASK_ATTEMPT_CAP) {
      // Every allowed re-ask ended without an answer. Stop re-driving; the caller
      // escalates to a human rather than buying a fourth attempt or going quiet.
      return { kind: "exhausted", questionId, original, attempts: reask.reasks.length };
    }
    // Enqueue, then look at the new re-ask straight away. This is what closes the
    // window between createJob and register: a re-ask that completes in between
    // finds no row, so its completion-side continuation does nothing — but the
    // job is `completed` by the time we read it back here (the dispatcher persists
    // before it runs continuations), so its answer is picked up in this same call.
    state = await resolveReasks(ctx, [await enqueueReask(ctx, proposal, original)]);
  }
  if (state.kind !== "answered") {
    // In flight, or (as a continuation) nothing usable and not ours to enqueue.
    return { kind: "pending", questionId };
  }

  const answer = state.answer ?? undefined;
  const { verdict, cited } = evaluateClosure(answer, targetPaths);
  const detail = buildVerificationDetail(answer, targetPaths, cited);
  return {
    kind: "reasked",
    questionId,
    original,
    reaskedQuestionId: state.reaskedQuestionId,
    verdict,
    confidence: answer?.confidence ?? "unknown",
    cited,
    detail
  };
}

// Enqueues one re-ask and registers the follow-up row that ties its completion
// back to this proposal's verification. A fresh question log (purpose
// "verification") is recorded for it; answer_question completion fills in its
// answer, confidence and citations against the now-updated index. Created
// directly rather than through the maintenance fan-out budget, as before: a
// re-ask is an answer_question job like any other.
async function enqueueReask(
  ctx: AppContext,
  proposal: Proposal,
  original: QuestionLog
): Promise<OrchestrationFollowup> {
  const reasked = await recordAnswerQuestionLog(ctx, original.question, "verification");
  const requestedFlowId = resolveVerificationFlowId(ctx, proposal, original);
  const input = buildAnswerQuestionInput(ctx, {
    questionLogId: reasked.id,
    question: original.question,
    requestedFlowId
  });
  const job = await createJob(ctx, "answer_question", input);
  return ctx.stores.orchestrationFollowups.register({
    jobId: job.id,
    orchestrator: "verify_gap_closure",
    scopeKey: proposal.id,
    context: { questionId: original.id, reaskedQuestionId: reasked.id }
  });
}

// Where one question's re-asks stand. Newest first, the first re-ask with a
// completed answer wins; failing that, any re-ask still queued/running means
// wait; failing that there is nothing usable (`none`) and the orchestrator
// enqueues a new one.
//
// ONLY a job in state `completed` yields an answer. A failed or cancelled re-ask
// yields nothing at all — never a verdict (#150) — and its row is left pending
// rather than written off, so an operator retrying that very job still has its
// answer read.
async function resolveReasks(
  ctx: AppContext,
  reasks: OrchestrationFollowup[]
): Promise<
  { kind: "answered"; answer: ReaskAnswer | null; reaskedQuestionId: string } | { kind: "in-flight" } | { kind: "none" }
> {
  let inFlight = false;
  for (const row of [...reasks].reverse()) {
    const context = reaskContextSchema.safeParse(row.context);
    if (!context.success) {
      continue;
    }
    const { reaskedQuestionId } = context.data;
    if (row.status === "settled") {
      const stored = reaskResultSchema.safeParse(row.result);
      if (stored.success) {
        return { kind: "answered", answer: stored.data.answer, reaskedQuestionId };
      }
      continue;
    }
    const job = await ctx.jobs.get(row.jobId);
    if (!job) {
      continue;
    }
    if (job.state === "completed") {
      const parsed = parseCompletedJobOutput(answerQuestionOutputSchema, job.output);
      // `gaps` rides along for the closure test's auto-gap guard: a substantive
      // partial answer ships at "medium" while still declaring a gap, so
      // confidence alone no longer proves the question was answered gap-free.
      const answer: ReaskAnswer | null = parsed
        ? { confidence: parsed.confidence, citations: parsed.citations, ...(parsed.gaps ? { gaps: parsed.gaps } : {}) }
        : null;
      await ctx.stores.orchestrationFollowups.settle(row.jobId, { answer });
      return { kind: "answered", answer, reaskedQuestionId };
    }
    if (IN_FLIGHT_JOB_STATES.has(job.state)) {
      inFlight = true;
    }
  }
  return inFlight ? { kind: "in-flight" } : { kind: "none" };
}

// Resolves the flow to pin the gap-closure re-ask to. The candidate (the
// proposal's recorded flowId, falling back to the original question's) may
// name a flow that has since been deleted or renamed from the (user-editable)
// knowledge config — unlike the ask path, which rejects an unknown flow with a
// 400 before ever enqueueing (see resolveRequestedFlow in features/ask/service.ts),
// there is no caller here to reject, so a stale id is silently dropped instead.
// Pinning retrieval to a flow that no longer exists would otherwise make
// resolveRepositoryScope fail the re-ask with unknown_flow, which reads as a
// false still_open verdict and can wrongly park a gap needs_attention even
// though the merged doc fully answers it. Dropping the id falls back to
// auto-routing across the currently configured flows instead.
function resolveVerificationFlowId(ctx: AppContext, proposal: Proposal, original: QuestionLog): string | undefined {
  const candidate = proposal.flowId ?? original.flowId;
  if (!candidate) {
    return undefined;
  }
  if (!ctx.knowledgeConfig.flows.some((flow) => flow.id === candidate)) {
    logger.warn(
      { proposalId: proposal.id, flowId: candidate },
      "dropping stale requestedFlowId for gap-closure re-ask; falling back to auto-routing"
    );
    return undefined;
  }
  return candidate;
}

// True when every gap this proposal set out to close FOR THIS QUESTION is already
// resolved or dismissed — i.e. there is no open work left to verify. Keys on the
// proposal's recorded summaries (splitGapSummaries) the same way reopenSummaryFor's
// fallback does, and ignores a parked gap (an escalation awaiting a human, not a
// gap the merge was meant to close). Returns false when the proposal's summaries
// match none of this question's gaps: there is nothing to reason about, so the
// caller re-asks as before rather than silently claiming closure. Lets
// verifyGapClosure skip a wasted re-ask (and avoid re-filing an open gap over a
// settled/dismissed one) when the gap has already been settled by another
// proposal, a reconciler dismissal, or a human.
function addressedGapsAllSettled(
  original: { gaps?: Array<{ summary: string; parkedAt?: string; resolvedAt?: string; dismissedAt?: string }> },
  proposal: Proposal
): boolean {
  const proposalSummaries = new Set(splitGapSummaries(proposal.gapSummary));
  const addressed = (original.gaps ?? []).filter((gap) => !gap.parkedAt && proposalSummaries.has(gap.summary));
  return addressed.length > 0 && addressed.every((gap) => gap.resolvedAt || gap.dismissedAt);
}

// The gap summary a reopened verification gap is filed under, for the specific
// triggering question that failed. It must be the summary of the gap the proposal
// actually addressed FOR THIS QUESTION — not merely the question's oldest open gap
// (which may be an unrelated older gap that loads first) nor element [0] of the
// proposal's newline-joined display blob (which belongs to whichever gap sorted
// first, not necessarily this question's). Filing it correctly is what lets the
// reopened gap dedup with its existing row and be resolved by a later same-scope
// proposal, and keeps an unrelated draft from inheriting this failure note.
//
// Primary: the proposal's persisted cluster carries the structured
// question→summary association (membership rows → each gap's (questionId,
// summary)), so resolve THIS question's summary from there. Fallback (no cluster,
// or the cluster no longer holds a gap for this question): intersect this
// question's own open-gap summaries with the proposal's recorded summaries, so we
// pick the open gap the proposal set out to close rather than the oldest. Final
// fallback: the question text.
async function reopenSummaryFor(
  ctx: AppContext,
  original: {
    question: string;
    gaps?: Array<{ summary: string; parkedAt?: string; resolvedAt?: string; dismissedAt?: string }>;
  },
  proposal: Proposal,
  questionId: string
): Promise<string> {
  if (proposal.gapClusterId) {
    const memberships = await ctx.stores.gapClusters.listMembershipsForCluster(proposal.gapClusterId);
    const pairs = await ctx.stores.questionLogs.gapPairsForIds(memberships.map((membership) => membership.gapId));
    const clusterGap = pairs.find((pair) => pair.questionId === questionId);
    if (clusterGap) {
      return clusterGap.summary;
    }
  }

  const proposalSummaries = new Set(splitGapSummaries(proposal.gapSummary));
  const addressedGap = (original.gaps ?? []).find(
    (gap) => !gap.resolvedAt && !gap.dismissedAt && !gap.parkedAt && proposalSummaries.has(gap.summary)
  );
  return addressedGap?.summary ?? original.question;
}

// The retry-cap reset boundary for this question, if any: recordVerificationGap
// keeps at most one LIVE 'verification' gap row per question, updating it in place
// on every reopen — but resolved/dismissed rows are retained (never deleted), so a
// question can carry several such rows over its lifetime, one per past lineage.
//
// Key on the most recent *settled* (resolved OR dismissed) verification row, NOT
// merely on "is the most recent row settled". A human retry settles the parked row
// AND re-files a fresh live one (retryParkedGap, #158), so right after a retry the
// most-recent row is live again — keying on "most recent row settled" would then
// return undefined and let countPriorStillOpen sum the whole all-time history,
// insta-re-parking on the next failure. Because at most one live row exists per
// lineage, the most recent SETTLED row is always the previous lineage's end, so its
// timestamp correctly bounds countPriorStillOpen to the current lineage. Returns
// undefined only when no settled verification row exists (first-ever lineage).
function verificationLineageResetSince(original: {
  gaps?: Array<{ source: string; resolvedAt?: string; dismissedAt?: string }>;
}): string | undefined {
  const lineageGap = [...(original.gaps ?? [])]
    .reverse()
    .find((gap) => gap.source === "verification" && (gap.resolvedAt || gap.dismissedAt));
  const resetTimestamps = [lineageGap?.resolvedAt, lineageGap?.dismissedAt].filter((value): value is string =>
    Boolean(value)
  );
  return resetTimestamps.length > 0 ? resetTimestamps.sort().at(-1) : undefined;
}

// A compact, human-readable note for a failed closure: what merged and how the
// re-ask fell short. Stored on the reopened gap so a re-draft sees why. `cited`
// is the caller's already-computed citesMergedDoc result (via evaluateClosure),
// so this never recomputes it and can't drift from the actual verdict.
function buildVerificationDetail(
  answer: { confidence: string; citations: Array<{ path: string }>; gaps?: Array<{ source: string }> } | undefined,
  targetPaths: Set<string>,
  cited: boolean
): string {
  // proposalTargetPaths always includes the (required, truthy) targetPath, so
  // this set is non-empty.
  const merged = [...targetPaths].join(", ");
  if (!answer) {
    return `Merged ${merged}, but the re-asked question did not complete (no answer to verify).`;
  }
  const citedPaths = answer.citations.map((citation) => citation.path);
  // Names the auto-gap case explicitly: a confident, citing answer can now fail
  // closure solely because it still declared a whole-question gap, and without
  // this clause the note would read as if it should have closed.
  const raisedGap = (answer.gaps ?? []).some((gap) => gap.source === "auto");
  return (
    `Merged ${merged}. Re-asking still returned confidence "${answer.confidence}"` +
    (cited
      ? " and did cite the merged doc"
      : ` and did not cite the merged doc (cited: ${citedPaths.join(", ") || "nothing"})`) +
    (raisedGap ? " but still declared a knowledge gap" : "") +
    "; the gap is not yet closed."
  );
}

// Resolves the gaps for a single question whose verdict is closed: precisely the
// rows whose question and summary match the proposal's recorded gap summaries, so
// unrelated gaps on a multi-topic question are left untouched. Returns the number
// of gaps newly resolved.
async function resolveGapsForClosedQuestion(ctx: AppContext, questionId: string, proposal: Proposal): Promise<number> {
  const summaries = splitGapSummaries(proposal.gapSummary);
  if (summaries.length === 0) {
    return 0;
  }

  const resolved = await ctx.stores.questionLogs.resolveGaps([questionId], summaries, proposal.id);
  return resolved;
}

// Resolves the gaps a merged proposal closed: precisely the rows whose question
// and summary the proposal recorded, so unrelated gaps on a multi-topic question
// are left untouched. Returns the number of gaps newly resolved.
async function resolveGapsForMergedProposal(ctx: AppContext, proposal: Proposal): Promise<number> {
  const questionIds = proposal.triggeringQuestionIds ?? [];
  const summaries = splitGapSummaries(proposal.gapSummary);
  if (questionIds.length === 0 || summaries.length === 0) {
    return 0;
  }

  const resolved = await ctx.stores.questionLogs.resolveGaps(questionIds, summaries, proposal.id);
  logger.info({ proposalId: proposal.id, resolved }, "resolved gaps closed by merged proposal");
  return resolved;
}

// Pulls the destination's default branch (where the PR merged) and re-indexes it
// so the merged document is immediately searchable. Best-effort: a failure here
// must not undo the merge, so it is logged and reported rather than thrown.
// "skipped" (nothing matched, so nothing to re-index) is distinct from "failed"
// (the re-index was attempted and errored): runMergeCascade withholds gap-closure
// verification only for the latter.
type ReindexOutcome = "reindexed" | "skipped" | "failed";

async function reindexDestinationForProposal(ctx: AppContext, proposal: Proposal): Promise<ReindexOutcome> {
  // The knowledge change log's attribution hint: this is the one re-index caller
  // that knows WHY the corpus is changing, so its entries can name the cause
  // instead of reading as "external". Resolved before the try: the helper never
  // throws (it degrades to "external"), so it cannot turn a good re-index into a
  // "failed" outcome and suppress gap-closure verification.
  const attribution = await attributionForMergedProposal(ctx, proposal);
  try {
    if (ctx.knowledgeConfig.destinations.length > 0) {
      const destination = selectDestinationForProposal(ctx.repositoryDeps(), proposal);
      if (!destination) {
        logger.warn({ proposalId: proposal.id }, "no destination matched merged proposal; skipping re-index");
        return "skipped";
      }

      // For a git destination this also fetches and fast-forwards the checkout,
      // bringing in the just-merged commit before we re-index.
      const localPath = await resolveConfiguredRepositoryLocalPath(destination, ctx.knowledgeConfig.checkoutRoot);
      await ctx.stores.knowledgeIndex.indexLocalRepository({
        localPath,
        repositoryId: destination.id,
        name: destination.name,
        attribution
      });
    } else {
      const repository = await findRepositoryForProposal(ctx.repositoryDeps(), proposal);
      if (!repository) {
        logger.warn({ proposalId: proposal.id }, "no repository matched merged proposal; skipping re-index");
        return "skipped";
      }

      await ctx.stores.knowledgeIndex.indexLocalRepository({
        localPath: repository.localPath,
        repositoryId: repository.id,
        name: repository.name,
        attribution
      });
    }

    logger.info({ proposalId: proposal.id }, "re-indexed destination after merging proposal");
    // Await the embedding pass so the verification re-asks retrieve with the vector
    // leg, not just keywords. trigger() logs and swallows embed failures, so a failed
    // embed degrades retrieval without failing the cascade.
    await ctx.embedder.trigger();
    return "reindexed";
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    logger.warn({ proposalId: proposal.id, err: message }, "re-index after merging proposal failed");
    return "failed";
  }
}

// True when the proposal's configured destination is a local-git (file://)
// repository — the case where the console offers a real Merge instead of the
// hosted "Mark Merged". Config-only (no git/network), cheap enough per list item.
export function isLocalGitDestination(ctx: AppContext, proposal: Proposal): boolean {
  if (ctx.knowledgeConfig.destinations.length === 0) {
    return false;
  }
  const destination = selectDestinationForProposal(ctx.repositoryDeps(), proposal);
  return isFileUrl(destination?.url);
}

export type MergeLocalProposalResult =
  | { ok: true; proposal: Proposal }
  | {
      ok: false;
      code: "proposal_not_mergeable" | "not_local_git_destination" | "merge_conflict";
      message: string;
    };

// Merges a branch-pushed local-git proposal into its destination's default
// branch, then marks it merged. The git merge is injected so tests exercise the
// orchestration without shelling out. On merge failure the proposal is left at
// branch-pushed so git state and magpie state never disagree; the caller runs
// the (slow) re-index cascade after this returns ok.
export async function mergeLocalProposal(
  ctx: AppContext,
  proposal: Proposal,
  merge: typeof mergeLocalProposalBranch = mergeLocalProposalBranch
): Promise<MergeLocalProposalResult> {
  if (proposal.status !== "branch-pushed" || !proposal.publication?.branchName) {
    return {
      ok: false,
      code: "proposal_not_mergeable",
      message: "Only a branch-pushed proposal with a published branch can be merged locally."
    };
  }

  const destination = selectDestinationForProposal(ctx.repositoryDeps(), proposal);
  if (!destination || !isFileUrl(destination.url)) {
    return {
      ok: false,
      code: "not_local_git_destination",
      message: "This proposal's destination is not a local-git (file://) repository."
    };
  }

  const repoPath = fileURLToPath(destination.url);
  const defaultBranch = await resolveLocalGitTargetBranch(repoPath, destination.branch);

  try {
    await merge({ repoPath, branchName: proposal.publication.branchName, defaultBranch });
  } catch (error) {
    return {
      ok: false,
      code: "merge_conflict",
      message: error instanceof Error ? error.message : "git merge failed"
    };
  }

  const merged = await ctx.stores.proposals.updateStatus(proposal.id, "merged");
  if (!merged) {
    return { ok: false, code: "proposal_not_mergeable", message: "Proposal not found." };
  }
  return { ok: true, proposal: merged };
}

export type RejectLocalProposalResult =
  | { ok: true; proposal: Proposal }
  | {
      ok: false;
      code: "proposal_not_rejectable" | "not_local_git_destination";
      message: string;
    };

// Bins (rejects) a local-git proposal — the local mirror of a GitHub pull request
// closed without merging (see applyPullRequestTransition): mark the proposal
// `rejected` and freeze its gap cluster so it is not re-drafted. Rejection is
// allowed from any non-terminal status, so an unwanted proposal can be binned
// early (draft/ready) without first being published to a review branch. When a
// review branch WAS pushed (branch-pushed), it is also deleted; otherwise there is
// nothing to clean up. The branch delete is injected so tests exercise the
// orchestration without shelling out. Marking rejected + freezing is the
// authoritative state and happens first; a failed branch delete is logged but does
// not fail the rejection (the leftover branch is stale and harmless), mirroring how
// the merge path treats its post-merge branch cleanup as best-effort.
export async function rejectLocalProposal(
  ctx: AppContext,
  proposal: Proposal,
  deleteBranch: typeof deleteLocalProposalBranch = deleteLocalProposalBranch
): Promise<RejectLocalProposalResult> {
  if (TERMINAL_PROPOSAL_STATUSES.includes(proposal.status)) {
    return {
      ok: false,
      code: "proposal_not_rejectable",
      message: "A merged, rejected, or superseded proposal cannot be rejected."
    };
  }

  const destination = selectDestinationForProposal(ctx.repositoryDeps(), proposal);
  if (!destination || !isFileUrl(destination.url)) {
    return {
      ok: false,
      code: "not_local_git_destination",
      message: "This proposal's destination is not a local-git (file://) repository."
    };
  }

  const rejected = await ctx.stores.proposals.updateStatus(proposal.id, "rejected");
  if (!rejected) {
    return { ok: false, code: "proposal_not_rejectable", message: "Proposal not found." };
  }
  if (rejected.gapClusterId) {
    await ctx.stores.gapClusters.freezeCluster(rejected.gapClusterId);
  }

  // Only a published proposal has a review branch to delete; a draft/ready bin has none.
  if (proposal.publication?.branchName) {
    try {
      const repoPath = fileURLToPath(destination.url);
      await deleteBranch({
        repoPath,
        branchName: proposal.publication.branchName,
        defaultBranch: await resolveLocalGitTargetBranch(repoPath, destination.branch)
      });
    } catch (error) {
      logger.warn(
        { proposalId: proposal.id, err: error instanceof Error ? error.message : String(error) },
        "reject: branch delete failed (proposal already rejected and frozen)"
      );
    }
  }

  return { ok: true, proposal: rejected };
}

type PublishValidationError = {
  ok: false;
  code: "proposal_repository_not_found" | "proposal_repository_not_git";
  message: string;
};

// Resolves and validates the Git repository a proposal would publish into. This
// is the shared pre-flight that both the publish enqueue path and the
// execution-context endpoint run, so an invalid publish fails fast with the same
// status before any job is enqueued or handed to the watcher.
async function resolvePublishRepository(
  ctx: AppContext,
  proposal: Proposal
): Promise<{ ok: true; repository: RepositoryRef } | PublishValidationError> {
  const repository = await findRepositoryForProposal(ctx.repositoryDeps(), proposal);
  if (!repository) {
    return {
      ok: false,
      code: "proposal_repository_not_found",
      message: "No indexed Git repository matches this proposal target path."
    };
  }

  if (repository.git?.scope === "not-git" || !repository.git?.workTreeRoot) {
    return {
      ok: false,
      code: "proposal_repository_not_git",
      message: "The matched repository is not a Git checkout."
    };
  }

  // Carry the destination's per-repo PAT env var NAME onto the ref (the index does
  // not track it), so the execution context tells the watcher which token to use
  // when it pushes the branch and opens the PR for a repo held by another account.
  const tokenEnv = selectDestinationForProposal(ctx.repositoryDeps(), proposal)?.tokenEnv;
  return { ok: true, repository: tokenEnv ? { ...repository, tokenEnv } : repository };
}

// Enqueues a publish_proposal job for a "ready" proposal after re-running the
// same repository pre-flight the synchronous publish used. Git execution now
// happens in the Task 7 watcher runner (which fetches the execution context and
// reuses the pure branch-name / PR-body helpers exported here); the API only
// validates and enqueues, so an unpublishable proposal still fails fast with the
// original 404/409 codes before any job exists.
export async function requestProposalPublication(
  ctx: AppContext,
  proposal: Proposal
): Promise<{ ok: true; job: JobView } | PublishValidationError> {
  const resolved = await resolvePublishRepository(ctx, proposal);
  if (!resolved.ok) {
    return resolved;
  }

  const job = await enqueuePublishProposal(ctx, proposal);
  return { ok: true, job };
}

// How many times a stale proposal's PR is auto-regenerated before it is left for a
// human. A conflict that survives this many fresh-base redrafts is structural (the
// target path moved, the folder was deleted) — regenerating again won't help.
export const REGENERATION_CAP = 3;

// Drives auto-regeneration of an already-published proposal whose PR the watcher
// reported as conflicting (its base moved and the merge no longer applies). Called
// per conflicting PR from the refresh_flow_snapshot completion. All guards live here
// so the completion handler stays a thin loop. On a clean pass it enqueues a
// draft_markdown_proposal keyed to the existing proposal; the completion handler for
// that job updates the proposal in place and re-publishes onto the same branch.
export async function maybeRegenerateStaleProposal(ctx: AppContext, proposalId: string): Promise<void> {
  const proposal = await ctx.stores.proposals.get(proposalId);
  if (!proposal) {
    return;
  }
  // Only a published, still-open proposal can be stale.
  if (proposal.status !== "pr-opened" && proposal.status !== "branch-pushed") {
    return;
  }
  // Never rewrite content under a reviewer who already approved the PR — the
  // reconcile gate's non-touchable rule. Surface it instead of regenerating.
  if (proposal.reviewDecision === "approved") {
    logger.info({ proposalId }, "stale PR is approved — leaving for a human rather than regenerating");
    return;
  }
  // Bounded retry: after the cap the conflict is structural; stop and surface it.
  if ((proposal.regenerationCount ?? 0) >= REGENERATION_CAP) {
    logger.warn(
      { proposalId, regenerationCount: proposal.regenerationCount },
      "stale PR hit the regeneration cap — leaving for a human"
    );
    return;
  }
  // A multi-file changeset (dedupe/split) publishes through a different path that
  // does not force-push from the fresh base; regenerating it here is out of scope.
  if (proposal.changeset && proposal.changeset.length > 0) {
    return;
  }
  // Idempotent: don't stack a second regeneration while one is already in flight.
  if (await hasInflightRegeneration(ctx, proposalId)) {
    return;
  }

  const input = await buildRegenerationDraftInput(ctx, proposal);
  const job = await ctx.jobs.create("draft_markdown_proposal", input);
  logger.info({ jobId: job.id, proposalId }, "enqueued regeneration draft for stale proposal PR");
}

// True when a draft_markdown_proposal keyed to this proposal is still queued or
// running, so we never enqueue a duplicate regeneration for the same PR.
async function hasInflightRegeneration(ctx: AppContext, proposalId: string): Promise<boolean> {
  const jobs = await ctx.jobs.findMatchingJobs({
    type: "draft_markdown_proposal",
    inFlight: true,
    input: { regenerateProposalId: proposalId } satisfies Partial<DraftMarkdownProposalJobInput>
  });
  return jobs.length > 0;
}

// The publish_proposal job still queued or running for this proposal, if any —
// the "publish already requested" signal enqueuePublishProposal dedupes on.
async function findInflightPublishJob(ctx: AppContext, proposalId: string): Promise<JobView | undefined> {
  const [job] = await ctx.jobs.findMatchingJobs({
    type: "publish_proposal",
    inFlight: true,
    input: { proposalId } satisfies Partial<z.infer<typeof publishProposalInputSchema>>
  });
  return job;
}

// Rebuilds the drafter input for a regeneration straight from the stored proposal —
// its gaps, evidence, target path, and flow — re-collecting source context against
// the CURRENT base so the redraft reflects whatever moved on main. Deliberately does
// not depend on the gaps still being open candidates (a published proposal's gaps
// may have aged out), unlike the first-draft path.
async function buildRegenerationDraftInput(
  ctx: AppContext,
  proposal: Proposal
): Promise<DraftMarkdownProposalJobInput & { provider: AiProviderName }> {
  const deps = ctx.repositoryDeps();
  const flow = selectFlow(deps, proposal.flowId);
  const sourceIds = flow?.sourceIds;
  // Descriptor projection is cheap and always fresh, so the redraft references
  // whatever moved on the base since publish once the watcher resolves them.
  const sources = projectSourceDescriptors(deps, sourceIds);
  const logs = (
    await Promise.all((proposal.triggeringQuestionIds ?? []).map((id) => ctx.stores.questionLogs.get(id)))
  ).filter((log): log is NonNullable<typeof log> => Boolean(log));
  return {
    gapSummaries: splitGapSummaries(proposal.gapSummary),
    triggeringQuestions: logs.map((log) => log.question),
    evidence: proposal.evidence,
    sources,
    destinationId: proposal.destinationId,
    // Keep the target path stable so the regenerated doc lands on the same file and
    // the derived branch name (and its open PR) stays put.
    targetPath: proposal.targetPath,
    triggeringQuestionIds: proposal.triggeringQuestionIds,
    gapClusterId: proposal.gapClusterId,
    regenerateProposalId: proposal.id,
    provider: ctx.config.get().aiProvider,
    expectedOutput: "markdown_proposal"
  };
}

// The single place the publish destination is decided: a file:// destination
// routes to the local-git publish queue (push only, no PR — a token-less watcher
// can serve it), anything else to github. Shared by the manual/scheduled publish
// path here and the source-sync fold in scheduling/fold.ts, so both route
// identically. isLocalGitDestination is config-only (no git/network).
export async function enqueuePublishProposal(
  ctx: AppContext,
  proposal: Proposal,
  options: { regenerate?: boolean } = {}
): Promise<JobView> {
  // One publish per proposal in flight. The proposal record itself carries no
  // trace of a queued publish (it stays `ready` until the watcher reports back),
  // so nothing upstream can guard this: a double click, a re-selected bulk
  // publish, or a replayed completion side effect would each stack another git
  // push of the same branch. Reuse the queued job instead — the same idempotent
  // shape as the orchestrators' in-flight reuse keys.
  const existing = await findInflightPublishJob(ctx, proposal.id);
  if (existing) {
    logger.info({ jobId: existing.id, proposalId: proposal.id }, "reusing in-flight publish_proposal job");
    return existing;
  }

  const destination = isLocalGitDestination(ctx, proposal) ? "local-git" : "github";
  const job = await ctx.jobs.create("publish_proposal", {
    proposalId: proposal.id,
    destination,
    ...(options.regenerate ? { regenerate: true } : {})
  });
  logger.info(
    { jobId: job.id, proposalId: proposal.id, destination, regenerate: Boolean(options.regenerate) },
    "enqueued publish_proposal job"
  );
  return job;
}

type ExecutionContextRepository = Pick<
  RepositoryRef,
  "id" | "localPath" | "remoteUrl" | "defaultBranch" | "git" | "tokenEnv"
>;

// The non-generative, credential-free view the Task 7 publication runner fetches
// before executing git: the proposal record plus exactly the repository fields it
// needs to push a branch and open a PR. Runs the same repository resolution +
// validation as the publish path, so it returns the same 404/409 conditions.
export async function getProposalExecutionContext(
  ctx: AppContext,
  proposalId: string
): Promise<
  | { ok: true; proposal: Proposal; repository: ExecutionContextRepository }
  | { ok: false; code: "proposal_not_found"; message: string }
  | PublishValidationError
> {
  const proposal = await ctx.stores.proposals.get(proposalId);
  if (!proposal) {
    return { ok: false, code: "proposal_not_found", message: "Proposal not found." };
  }

  const resolved = await resolvePublishRepository(ctx, proposal);
  if (!resolved.ok) {
    return resolved;
  }

  const { id, localPath, remoteUrl, defaultBranch, git, tokenEnv } = resolved.repository;
  return { ok: true, proposal, repository: { id, localPath, remoteUrl, defaultBranch, git, tokenEnv } };
}

// Drafts ONE proposal from one or more gap candidates. The reviewer (via the
// clustering UI) decides which gaps belong together, so this accepts either a
// single `summary` (legacy /from-gap) or a `summaries` array (a confirmed
// cluster from /from-gaps). Evidence and triggering questions are unioned across
// every gap in the cluster so the drafter sees the full picture once.
// Core of "draft one proposal from a confirmed cluster of gap summaries",
// independent of HTTP so the scheduled gap-to-PR task can reuse it. Enqueues a
// draft_markdown_proposal job; the proposal lands later via the job completion
// machinery (createProposalFromCompletedJob). The job carries source *references*
// (projectSourceDescriptors), which the watcher resolves to a traversable checkout.

// In-flight statuses whose proposals a new draft should be aware of: an open PR
// (pr-opened) plus the earlier stages that have no PR yet but are still work the
// drafter shouldn't duplicate. Terminal statuses (merged/rejected/superseded)
// are excluded — that work is settled.
const IN_FLIGHT_PROPOSAL_STATUSES: ReadonlyArray<Proposal["status"]> = ["draft", "ready", "branch-pushed", "pr-opened"];

// Reads the flow's on-disk snapshot and returns its in-flight proposals / open
// pull requests as drafting context. Deliberately off the network — it uses only
// the PR state the fetch job already downloaded — so the reconciler stays offline
// during drafting (see the fetch/process split). Returns [] when no snapshot
// exists yet, so callers degrade gracefully to no open-PR context. Pass
// excludeClusterId to drop the cluster's own in-flight proposal so a draft never
// sees its own PR.
export async function collectOpenPullRequestContext(
  ctx: AppContext,
  flowId: string | undefined,
  options: { excludeClusterId?: string } = {}
): Promise<OpenPullRequestContext[]> {
  const snapshot = await ctx.stores.snapshots.read(flowId);
  if (!snapshot) {
    return [];
  }
  // A PR the snapshot already knows is merged or closed is not "currently open",
  // so drop it even if a stale snapshot still records the proposal as pr-opened.
  const closedProposalIds = new Set(
    snapshot.pullRequests.filter((pr) => pr.merged || pr.state === "closed").map((pr) => pr.proposalId)
  );
  // Target paths aren't carried in the snapshot; recover them from the proposal
  // store (local DB, not the host) so the drafter can see what each PR touches.
  const storedById = new Map((await ctx.stores.proposals.list(500)).map((proposal) => [proposal.id, proposal]));

  const result: OpenPullRequestContext[] = [];
  for (const proposal of snapshot.proposals) {
    if (!IN_FLIGHT_PROPOSAL_STATUSES.includes(proposal.status)) {
      continue;
    }
    if (options.excludeClusterId && proposal.gapClusterId === options.excludeClusterId) {
      continue;
    }
    if (closedProposalIds.has(proposal.id)) {
      continue;
    }
    const stored = storedById.get(proposal.id);
    result.push({
      title: proposal.title ?? stored?.title ?? "(untitled proposal)",
      url: proposal.pullRequestUrl ?? stored?.publication?.pullRequestUrl,
      targetPath: stored?.targetPath,
      status: proposal.status
    });
  }
  return result;
}

// Distils the inputs handed to the drafter into the compact, inspectable record
// kept on the proposal. Records the source identities (name + git url / local
// path / internet url) that grounded the draft — not their file bodies, which the
// agent read directly and which are large.
function buildDraftContext(parts: {
  gapSummaries: string[];
  sources?: SourceDescriptor[];
  evidence: Proposal["evidence"];
  openPullRequests?: OpenPullRequestContext[];
}): DraftContext {
  return {
    gapSummaries: parts.gapSummaries,
    sourceFiles: (parts.sources ?? []).map((source) => ({
      sourceName: source.name,
      path: source.kind === "local" ? source.path : undefined,
      url: source.kind === "git" || source.kind === "internet" ? source.url : undefined
    })),
    evidenceCount: parts.evidence.length,
    openPullRequests: parts.openPullRequests ?? []
  };
}

export async function draftFromGaps(
  ctx: AppContext,
  rawSummaries: string[],
  overrides: {
    targetPath?: string;
    // The flow to draft into. When named, the gap candidates are resolved within
    // that flow only (see candidateScope).
    flowId?: string;
    // Where the requested summaries are resolved. Defaults to the named flowId
    // when one is given, else every flow — an unscoped call that only a wildcard
    // manager may make (the route's assertCan enforces that). The cluster path
    // passes it explicitly so the un-routed/default flow stays scoped too.
    candidateScope?: GapCandidateScope;
    // Caller-supplied grounding/target overrides. Unless crossFlowOverrides is set
    // they must be the resolved flow's own configuration (docs/authorization.md
    // AZ38); anything else returns source_not_found / destination_not_found.
    sourceIds?: string[];
    destinationId?: string;
    // Whether sourceIds/destinationId may name configuration outside the resolved
    // flow. Only a caller holding `manage` on "*" (or a permissive carve-out — auth
    // off, no grants configured, a service principal) may; the routes compute it
    // with `can(ctx, c, "manage", undefined)`. Defaults to false (fail closed).
    crossFlowOverrides?: boolean;
    // The flow's in-flight proposals / open PRs to make the drafter aware of.
    // Optional and defaults to none, so the on-demand HTTP path stays unchanged.
    openPullRequests?: OpenPullRequestContext[];
    // The cluster this draft belongs to, threaded onto the job so the completed
    // proposal links back to it. Absent on the on-demand path.
    gapClusterId?: string;
    // The maintenance fan-out budget (#288b). Present only on the autonomous
    // gap→PR path (the reconciler): the draft enqueue admits through it, and a
    // shed returns { ok:false, code:"capacity" } so the caller defers the cluster.
    // Absent on the on-demand HTTP path, which enqueues unconditionally.
    admission?: { budget: FanoutBudget };
  } = {}
) {
  const uniqueRequested = [...new Set(rawSummaries.map((value) => value.trim()).filter((value) => value.length > 0))];

  if (uniqueRequested.length === 0) {
    return { ok: false as const, code: "gap_summary_required" };
  }

  // Resolve the requested summaries directly (uncapped — never the capped display
  // window) and only within the requested scope, so a draft for one flow can never
  // pull another flow's gaps or the questions that raised them. Candidates come
  // back strongest first; under the "all" scope the strongest flow wins a summary
  // raised in several.
  const scope: GapCandidateScope =
    overrides.candidateScope ?? (overrides.flowId ? { kind: "flow", flowId: overrides.flowId } : { kind: "all" });
  const candidates = await ctx.stores.questionLogs.findGapCandidates(uniqueRequested, scope);
  const matched = uniqueRequested
    .map((summary) => candidates.find((candidate) => candidate.summary === summary))
    .filter((candidate): candidate is GapCandidate => Boolean(candidate));

  if (matched.length === 0) {
    return { ok: false as const, code: "gap_candidate_not_found" };
  }

  const gapSummaries = matched.map((candidate) => candidate.summary);
  const questionIds = [...new Set(matched.flatMap((candidate) => candidate.questionIds))];
  const label = gapSummaries.length === 1 ? `gap "${gapSummaries[0]}"` : `${gapSummaries.length} clustered gaps`;

  const logs = (await Promise.all(questionIds.map((id) => ctx.stores.questionLogs.get(id)))).filter(
    (log): log is NonNullable<typeof log> => Boolean(log)
  );
  const evidence = dedupeCitations(logs.flatMap((log) => log.answer?.citations ?? []));
  // When this is a re-draft after a failed gap-closure verification, the reopened
  // gaps carry a `note` explaining why the last merge did not answer the question.
  // Surface those (for the gaps actually being drafted, still open) so the drafter
  // sees why it is being resubmitted and can address the specific shortfall.
  const gapSummarySet = new Set(gapSummaries);
  const resubmissionNotes = [
    ...new Set(
      logs.flatMap((log) =>
        (log.gaps ?? [])
          .filter(
            (gap) =>
              gap.note &&
              !gap.resolvedAt &&
              !gap.dismissedAt &&
              gap.source === "verification" &&
              gapSummarySet.has(gap.summary)
          )
          .map((gap) => gap.note as string)
      )
    )
  ];
  const deps = ctx.repositoryDeps();
  // Prefer an explicit override; otherwise inherit the flow the matched gaps came
  // from. Candidates within a cluster share a flow (clustering is per-flow), so
  // this routes the draft to that flow's destination + sources even on the
  // autonomous gap-to-PR path, which passes no override.
  const flow = selectFlow(deps, overrides.flowId ?? derivedFlowId(matched));
  const targets = resolveDraftTargets(flow, overrides);
  if (!targets.ok) {
    return targets;
  }
  const sourceIds = targets.sourceIds ?? flow?.sourceIds;
  const destinationId = targets.destinationId ?? (flow?.destinationId || defaultDestinationId(deps));
  logger.info(
    {
      label,
      flowId: flow?.id ?? "none",
      destinationId: destinationId ?? "none",
      provider: ctx.config.get().aiProvider
    },
    "drafting proposal"
  );
  const sources = projectSourceDescriptors(deps, sourceIds);
  if (sources.length === 0) {
    logger.warn(
      { label },
      "drafting proposal with no resolvable source references attached — model will likely produce a placeholder; check that the flow has git/local/internet/agent sources configured"
    );
  } else {
    logger.debug({ sourceCount: sources.length }, "proposal draft source references ready");
  }
  // Drafting is enqueue-only: the watcher runs the generative work and the
  // proposal lands later via createProposalFromCompletedJob. The configured
  // provider is passed through as-is (the @magpie/jobs contract validates it).
  const input: DraftMarkdownProposalJobInput & { provider: AiProviderName } = {
    gapSummaries,
    triggeringQuestions: logs.map((log) => log.question),
    evidence,
    // Omit entirely when this is not a resubmission, so a first-time draft's
    // prompt input carries no empty noise.
    resubmissionNotes: resubmissionNotes.length ? resubmissionNotes : undefined,
    sources,
    // Omit the key entirely when there's nothing in flight, so the serialised
    // prompt input carries no empty noise.
    openPullRequests: overrides.openPullRequests?.length ? overrides.openPullRequests : undefined,
    destinationId,
    targetPath: overrides.targetPath?.trim() || undefined,
    gapClusterId: overrides.gapClusterId,
    // Attribution only — lets read-time cost rollups credit this draft's spend to
    // the flow (and its gap→PR schedule). Uses the resolved flow so the autonomous
    // path attributes too; omitted when no flow resolved.
    flowId: flow?.id,
    provider: ctx.config.get().aiProvider,
    expectedOutput: "markdown_proposal"
  };

  const jobInput = {
    ...input,
    triggeringQuestionIds: questionIds
  };
  // Autonomous (reconciler) path: admit through the fan-out budget; a shed defers
  // this cluster to a later tick. On-demand HTTP path: enqueue unconditionally.
  if (overrides.admission) {
    const result = await overrides.admission.budget.admit("draft_markdown_proposal", jobInput);
    if (!result.ok) {
      logger.info({ label, reason: result.reason }, "draft_markdown_proposal deferred by maintenance fan-out budget");
      return { ok: false as const, code: "capacity" as const };
    }
    logger.info({ jobId: result.job.id, label }, "enqueued draft_markdown_proposal job");
    return { ok: true as const, job: result.job };
  }
  const job = await ctx.jobs.create("draft_markdown_proposal", jobInput);

  logger.info({ jobId: job.id, label }, "enqueued draft_markdown_proposal job");
  return { ok: true as const, job };
}

// The flow a set of matched gap candidates agree on, or undefined when they span
// several flows or none carry one. Used to default a draft's destination/sources
// to the flow that surfaced the gaps when the caller gives no explicit override.
function derivedFlowId(candidates: GapCandidate[]): string | undefined {
  const flowIds = new Set(candidates.map((candidate) => candidate.flowId).filter(Boolean));
  return flowIds.size === 1 ? [...flowIds][0] : undefined;
}

// Normalises a draft's caller-supplied source/destination overrides and holds them
// to the resolved flow's own configuration (docs/authorization.md AZ38). An absent
// or blank override is "no override" — the flow's own sources/destination apply —
// so an empty sourceIds list can never widen grounding beyond the flow. Unless
// crossFlowOverrides is set, every named source must be one of the flow's
// sourceIds and a named destination must be the flow's destination; an id that is
// outside the flow and an id that does not exist at all are rejected identically
// (404-style codes), so another flow's configuration is not enumerable. With no
// resolved flow, a restricted caller can name nothing.
function resolveDraftTargets(
  flow: ConfiguredKnowledgeFlow | undefined,
  overrides: { sourceIds?: string[]; destinationId?: string; crossFlowOverrides?: boolean }
):
  | { ok: true; sourceIds: string[] | undefined; destinationId: string | undefined }
  | { ok: false; code: "source_not_found" | "destination_not_found" } {
  const requestedSources = [...new Set((overrides.sourceIds ?? []).map((id) => id.trim()).filter(Boolean))];
  const sourceIds = requestedSources.length > 0 ? requestedSources : undefined;
  const destinationId = overrides.destinationId?.trim() || undefined;
  if (!overrides.crossFlowOverrides) {
    const flowSources = new Set(flow?.sourceIds ?? []);
    if (sourceIds?.some((id) => !flowSources.has(id))) {
      return { ok: false, code: "source_not_found" };
    }
    if (destinationId !== undefined && destinationId !== flow?.destinationId) {
      return { ok: false, code: "destination_not_found" };
    }
  }
  return { ok: true, sourceIds, destinationId };
}

// Stored on the proposal as a human-readable record of which gaps it closes.
function joinGapSummaries(summaries: string[]): string {
  return summaries.join("\n");
}

// Inverse of joinGapSummaries: recovers the individual gap summaries a proposal
// closes from its stored newline-joined record.
export function splitGapSummaries(gapSummary: string | undefined): string[] {
  return (gapSummary ?? "")
    .split("\n")
    .map((summary) => summary.trim())
    .filter((summary) => summary.length > 0);
}

// #213: a draft's contract is to OMIT source-uncovered points from the document
// body and report them in uncoveredPoints. This folds that report into the
// reviewer-visible rationale — the natural surfacing a proposal already has (web
// console + PR body) — and warns so the omission is operator-visible. Deliberately
// NOT synthetic gap rows: the gap pipeline is demand-driven (question logs), and
// fabricating demand from a drafter's self-report is a product decision out of
// scope here. Empty/absent reports return the rationale unchanged.
function foldUncoveredPointsIntoRationale(
  job: JobView,
  output: { targetPath: string; rationale: string; uncoveredPoints?: string[] }
): string {
  const points = (output.uncoveredPoints ?? []).map((point) => point.trim()).filter((point) => point.length > 0);
  if (points.length === 0) {
    return output.rationale;
  }
  logger.warn(
    { jobId: job.id, jobType: job.type, targetPath: output.targetPath, uncoveredPoints: points },
    "draft reported source-uncovered points; omitted from the document body and recorded on the proposal rationale"
  );
  return `${output.rationale}\n\nNot covered by the sources (omitted from the document): ${points.join("; ")}.`;
}

// #214: drafts must report per-claim provenance. Absence is tolerated (the
// field is optional end-to-end; review + the verify patrol enforce quality)
// but warned, so silent regressions in drafter behaviour are operator-visible.
function warnMissingProvenance(job: JobView, output: { targetPath: string; provenance?: ProvenanceClaim[] }): void {
  if (!output.provenance || output.provenance.length === 0) {
    logger.warn(
      { jobId: job.id, jobType: job.type, targetPath: output.targetPath },
      "draft completed without per-claim provenance; proposal will carry none"
    );
  }
}

function dedupeCitations(citations: Proposal["evidence"]): Proposal["evidence"] {
  const seen = new Set<string>();
  const result: Proposal["evidence"] = [];
  for (const citation of citations) {
    const key = citation.sectionId || `${citation.path}#${citation.anchor}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(citation);
  }
  return result;
}

export async function createProposalFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "draft_markdown_proposal" || !isDraftMarkdownProposalJobOutput(output)) {
    return undefined;
  }

  const input = job.input as Partial<DraftMarkdownProposalJobInput> & {
    triggeringQuestionIds?: string[];
  };

  warnMissingProvenance(job, output);
  // The spread below carries output.provenance (with the rest of the draft
  // output) into the created proposal via ProposalInput.
  const withReport: DraftMarkdownProposalJobOutput = {
    ...output,
    rationale: foldUncoveredPointsIntoRationale(job, output)
  };

  // A regeneration updates an already-published proposal in place and re-publishes,
  // rather than creating a new draft. Returns undefined so the caller's at-draft fold
  // hook is skipped — this proposal is already in flight, not a fresh draft.
  if (input.regenerateProposalId) {
    await applyRegeneratedProposal(ctx, input.regenerateProposalId, withReport);
    return undefined;
  }

  return ctx.stores.proposals.create(
    flagAdvisoryDraft(
      {
        ...withReport,
        targetPath: resolveProposalTargetPath(
          destinationSubpath(ctx.repositoryDeps(), input.destinationId),
          output.title
        ),
        evidence: input.evidence ?? [],
        gapSummary: input.gapSummaries ? joinGapSummaries(input.gapSummaries) : undefined,
        triggeringQuestionIds: input.triggeringQuestionIds,
        destinationId: input.destinationId,
        gapClusterId: input.gapClusterId,
        jobId: job.id,
        draftContext: buildDraftContext({
          gapSummaries: input.gapSummaries ?? [],
          sources: input.sources,
          evidence: input.evidence ?? [],
          openPullRequests: input.openPullRequests
        })
      },
      { jobId: job.id, jobType: job.type }
    )
  );
}

// Applies a completed regeneration draft to its already-published proposal: refresh
// the markdown/rationale, bump the regeneration counter, and re-publish. Title and
// targetPath are intentionally kept as-is (not taken from the redraft output) so the
// derived branch name and its open PR stay stable and the publisher force-pushes the
// fresh-base commit onto the existing branch instead of opening a new PR.
async function applyRegeneratedProposal(
  ctx: AppContext,
  proposalId: string,
  output: DraftMarkdownProposalJobOutput
): Promise<void> {
  const headings = collectAdvisoryHeadings(output.markdown);
  let rationale = output.rationale;
  if (headings.length > 0) {
    logger.warn(
      { proposalId, advisoryHeadings: headings },
      "regenerated draft contains advisory-style headings; flagged on the proposal rationale (not blocked)"
    );
    rationale = `${rationale}\n\n${advisoryNote(headings)}`;
  }
  const updated = await ctx.stores.proposals.recordRegeneration(proposalId, output.markdown, rationale);
  if (!updated) {
    logger.warn({ proposalId }, "regeneration draft completed but its proposal is gone — skipping re-publish");
    return;
  }
  await enqueuePublishProposal(ctx, updated, { regenerate: true });
  logger.info(
    { proposalId, regenerationCount: updated.regenerationCount },
    "regenerated stale proposal against fresh base — re-publishing onto existing branch"
  );
}

// Completion handler for correct_document jobs: a verify-lens repair landed, so
// create a draft Proposal for it. flowId is carried first-class so the gate and the
// per-flow outbox treat it as same-flow; the title is prefixed for PR-stream triage.
// The store de-dupes by jobId, so a re-delivered completion returns the same proposal
// rather than drafting a duplicate.
export async function createCorrectiveProposalFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "correct_document") {
    return undefined;
  }
  const parsed = correctDocumentOutputSchema.safeParse(output);
  if (!parsed.success) {
    return undefined;
  }
  const input = job.input as Partial<CorrectDocumentJobInput>;
  if (!input.path) {
    return undefined;
  }
  // #214 phase 3: a correction is a provenance event for its own diff.
  warnMissingProvenance(job, { targetPath: input.path, provenance: parsed.data.provenance });
  return ctx.stores.proposals.create(
    flagAdvisoryDraft(
      {
        title: `Verify: correct unprovable claims in ${input.path}`,
        targetPath: input.path,
        markdown: parsed.data.markdown,
        rationale: parsed.data.rationale,
        evidence: [],
        provenance: parsed.data.provenance,
        flowId: input.flowId,
        destinationId: input.destinationId,
        jobId: job.id
      },
      { jobId: job.id, jobType: job.type }
    )
  );
}

// Completion handler for draft_seed_document jobs: a seed draft landed, so create a
// clusterless draft Proposal carrying flowId first-class (so the gate and the per-flow
// outbox treat it as same-flow). The model chooses the title/targetPath; the path is
// resolved under the destination subpath like a gap draft. De-duped by jobId, so a
// re-delivered completion returns the same proposal rather than drafting a duplicate.
export async function createSeedProposalFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "draft_seed_document") {
    return undefined;
  }
  const parsed = draftSeedDocumentOutputSchema.safeParse(output);
  if (!parsed.success) {
    return undefined;
  }
  const input = job.input as Partial<DraftSeedDocumentJobInput>;
  if (!input.flowId) {
    return undefined;
  }
  warnMissingProvenance(job, parsed.data);
  return ctx.stores.proposals.create(
    flagAdvisoryDraft(
      {
        title: parsed.data.title,
        targetPath: resolveProposalTargetPath(
          destinationSubpath(ctx.repositoryDeps(), input.destinationId),
          parsed.data.targetPath || parsed.data.title
        ),
        markdown: parsed.data.markdown,
        rationale: foldUncoveredPointsIntoRationale(job, parsed.data),
        evidence: [],
        provenance: parsed.data.provenance,
        flowId: input.flowId,
        destinationId: input.destinationId,
        jobId: job.id,
        // Read back off the stored input so the plan view can show per-item
        // drafting/publication progress (triggeringQuestionIds precedent).
        seedPlanId: input.seedPlanId
      },
      { jobId: job.id, jobType: job.type }
    )
  );
}

// Completion handler for dedupe_documents jobs: a dedupe-lens scan landed. When it
// found a real duplicate, create a draft Proposal carrying the pairwise changeset and
// its flowId (so the gate and per-flow outbox treat it as same-flow). The primary doc
// (survivor) supplies targetPath + markdown for display/branch/PR. Silent when the scan
// found no duplicate or returned a malformed changeset. Idempotent on jobId.
export async function createDedupeProposalFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "dedupe_documents") {
    return undefined;
  }
  const parsed = dedupeDocumentsOutputSchema.safeParse(output);
  if (!parsed.success) {
    return undefined;
  }
  const { duplicate, changeset, primaryPath, rationale } = parsed.data;
  if (!duplicate || !changeset || !primaryPath) {
    return undefined;
  }
  // The survivor must have a concrete body to publish and display; a changeset that
  // names a primary it does not actually write is malformed — skip it.
  const primaryWrite = changeset.find((change) => change.path === primaryPath);
  if (!primaryWrite || primaryWrite.content === undefined) {
    return undefined;
  }
  const otherPath = changeset.find((change) => change.path !== primaryPath)?.path ?? "a neighbour";
  const input = job.input as Partial<DedupeDocumentsJobInput>;
  // Model-chosen paths: a dedupe may only touch the reviewed document and the
  // neighbours it was given, and every path must pass the destination policy.
  const offeredPaths = new Set(
    [input.path, ...(input.neighbours ?? []).map((neighbour) => neighbour.path)].filter(
      (offered): offered is string => typeof offered === "string"
    )
  );
  if (rejectUnsafeChangeset(job, changeset, offeredPaths)) {
    return undefined;
  }
  return ctx.stores.proposals.create({
    title: `Dedupe: reconcile ${primaryPath} with ${otherPath}`,
    targetPath: primaryPath,
    markdown: primaryWrite.content,
    changeset,
    rationale,
    evidence: [],
    flowId: input.flowId,
    destinationId: input.destinationId,
    jobId: job.id
  });
}

// Completion handler for split_document jobs: a split-lens scan landed. Split is the
// inverse of dedupe: one broad source document becomes a parent plus focused docs,
// optionally cleaning up supplied neighbours. The changeset is constrained so the
// model may only update/delete the source and supplied neighbours, while genuinely
// new paths must be writes.
export async function createSplitProposalFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "split_document") {
    return undefined;
  }
  const parsed = splitDocumentOutputSchema.safeParse(output);
  if (!parsed.success) {
    return undefined;
  }
  const input = job.input as Partial<SplitDocumentJobInput>;
  if (!input.path) {
    return undefined;
  }
  const { split, changeset, primaryPath, rationale } = parsed.data;
  if (!split || !changeset || !primaryPath || primaryPath !== input.path) {
    return undefined;
  }

  const primaryWrite = changeset.find((change) => change.path === primaryPath);
  if (!primaryWrite || primaryWrite.content === undefined) {
    return undefined;
  }
  // A split may create NEW paths, so there is no offered-path allowlist here —
  // but every path (new or existing, write or delete) must pass the policy.
  if (rejectUnsafeChangeset(job, changeset)) {
    return undefined;
  }

  const allowedExistingPaths = new Set([input.path, ...(input.neighbours ?? []).map((neighbour) => neighbour.path)]);
  const indexedExistingPaths = new Set(ctx.stores.knowledgeIndex.listDocuments().map((document) => document.path));
  for (const change of changeset) {
    if (allowedExistingPaths.has(change.path)) {
      continue;
    }
    if (indexedExistingPaths.has(change.path)) {
      return undefined;
    }
    if (change.delete || change.content === undefined) {
      return undefined;
    }
  }

  return ctx.stores.proposals.create({
    title: `Split: reorganise ${primaryPath}`,
    targetPath: primaryPath,
    markdown: primaryWrite.content,
    changeset,
    rationale,
    evidence: [],
    flowId: input.flowId,
    destinationId: input.destinationId,
    jobId: job.id
  });
}

// Completion handler for improve_document jobs: an improve-patrol scan landed. It
// creates a single-file, clusterless editorial-growth proposal only when the model
// explicitly improved the document and returned a changed full body. Idempotent on
// jobId, like the other patrol proposal flows.
export async function createImproveProposalFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "improve_document") {
    return undefined;
  }
  const parsed = improveDocumentOutputSchema.safeParse(output);
  if (!parsed.success || !parsed.data.improved || !parsed.data.markdown) {
    return undefined;
  }
  const input = job.input as Partial<ImproveDocumentJobInput>;
  if (!input.path || parsed.data.markdown.trim() === input.content?.trim()) {
    return undefined;
  }
  // #214 phase 3: only a materialised improvement is a provenance event — the
  // improved: false and unchanged-body exits above ground no new claims and
  // must never warn as missing-provenance drafts.
  warnMissingProvenance(job, { targetPath: input.path, provenance: parsed.data.provenance });
  return ctx.stores.proposals.create(
    flagAdvisoryDraft(
      {
        title: `Improve: expand ${input.path}`,
        targetPath: input.path,
        markdown: parsed.data.markdown,
        rationale: parsed.data.rationale,
        evidence: [],
        provenance: parsed.data.provenance,
        flowId: input.flowId,
        destinationId: input.destinationId,
        jobId: job.id
      },
      { jobId: job.id, jobType: job.type }
    )
  );
}
// Completion handler for publish_proposal jobs: records the validated git
// publication the watcher performed (branch, commit, optional remote/PR url) onto
// the linked proposal. Re-completing the same job writes the same payload again,
// while a later republish refreshes the stored branch tip.
export async function recordPublicationFromCompletedJob(
  ctx: AppContext,
  job: JobView | undefined,
  output: unknown
): Promise<Proposal | undefined> {
  if (!job || job.type !== "publish_proposal" || !isPublishProposalJobOutput(output)) {
    return undefined;
  }

  const existing = await ctx.stores.proposals.get(output.proposalId);
  if (!existing) {
    return undefined;
  }

  // A no-op publish: the generated content already matched the base, so no branch
  // was pushed. There is nothing to review or merge, so settle the proposal as
  // superseded (terminal, hidden from the inbox) instead of recording a published
  // branch that does not exist.
  if (output.noChange) {
    logger.info(
      { proposalId: output.proposalId },
      "publish_proposal completed as a no-op (content already in the base); superseding the proposal"
    );
    return ctx.stores.proposals.updateStatus(output.proposalId, "superseded");
  }

  return ctx.stores.proposals.recordPublication(output.proposalId, {
    provider: "local-git",
    branchName: output.branchName,
    commitSha: output.commitSha,
    remoteUrl: output.remoteUrl,
    pullRequestUrl: output.pullRequestUrl,
    publishedAt: output.publishedAt
  });
}

// Derives the guard from the single source of truth so a new status (e.g. the
// once-missing "superseded") is recognised automatically — otherwise the list's
// ?status= filter silently ignores any value omitted here.
export function isProposalStatus(value: unknown): value is Proposal["status"] {
  return typeof value === "string" && (PROPOSAL_STATUSES as readonly string[]).includes(value);
}

function isPublishProposalJobOutput(value: unknown): value is PublishProposalJobOutput {
  return publishProposalOutputSchema.safeParse(value).success;
}

function isDraftMarkdownProposalJobOutput(value: unknown): value is DraftMarkdownProposalJobOutput {
  return draftMarkdownProposalOutputSchema.safeParse(value).success;
}
