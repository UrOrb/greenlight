import { RequestContext } from "@mastra/core/request-context";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";

import { brandReviewer } from "../agents/brand-reviewer";
import { concepter } from "../agents/concepter";
import { publisher } from "../agents/publisher";
import {
  AUTHORITATIVE_KEYS,
  createApprovalPolicy,
} from "../policy/approval-policy";
import {
  grantHumanApproval,
  recordHumanRejection,
} from "../policy/human-approvals";
import { decisionsForRun } from "../policy/policy-log";
import { checkBrandRules } from "../policy/brand-rules";
import {
  CampaignInputSchema,
  CampaignOutputSchema,
  ConceptSchema,
  ConceptSetSchema,
  PolicyDecisionSchema,
  PublishResultSchema,
  RuleCheckResultSchema,
  VerdictBaseSchema,
  VerdictSchema,
} from "../schemas";
import type { Concept, PublishResult, Verdict } from "../schemas";

/**
 * The pipeline:
 *
 *   concepter        3 concepts
 *   check_brand_rules  deterministic, no model
 *   brandReviewer    ranked verdict, one winner
 *   publisher        suspends at publish_campaign
 *
 * The rules check runs BEFORE the reviewer. A string match is cheaper and more
 * repeatable than a model, so the model should not be spending tokens deciding
 * whether the copy contains the word "cure". It should be spending them on the
 * judgment the string match cannot make.
 */

const MAX_REVISIONS = 1;

const StateSchema = z.object({
  policyRunId: z.string().default(""),
  agentRunId: z.string().default(""),
  pendingToolCallId: z.string().default(""),
  pendingConceptId: z.string().default(""),
  revisions: z.number().int().nonnegative().default(0),
  rejectionReason: z.string().default(""),
  humanDecisions: z
    .array(
      z.object({
        at: z.string(),
        approved: z.boolean(),
        reason: z.string().optional(),
      }),
    )
    .default([]),
});

// ---------------------------------------------------------------------------
// 1. concepter
// ---------------------------------------------------------------------------

const conceptStepOutput = z.object({
  input: CampaignInputSchema,
  concepts: z.array(ConceptSchema),
});

const conceptStep = createStep({
  id: "concept",
  inputSchema: CampaignInputSchema,
  outputSchema: conceptStepOutput,
  stateSchema: StateSchema.pick({ policyRunId: true }),
  execute: async ({ inputData, setState, runId }) => {
    await setState({ policyRunId: runId });

    const prompt = [
      `PRODUCT\n${inputData.product}`,
      `BRAND BRIEF\n${inputData.brief}`,
      inputData.constraints.length
        ? `ADDITIONAL HARD CONSTRAINTS\n${inputData.constraints.map((c) => `- ${c}`).join("\n")}`
        : "",
      `FLIGHT\n${inputData.days} days, proposed budget $${inputData.budgetUsd}.`,
      "Return exactly three distinct concepts.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const result = await concepter.generate(prompt, {
      structuredOutput: { schema: ConceptSetSchema },
    });

    const concepts = ConceptSetSchema.parse(result.object).concepts;
    return { input: inputData, concepts };
  },
});

// ---------------------------------------------------------------------------
// 2. deterministic rules check (no model)
// ---------------------------------------------------------------------------

const rulesStepOutput = conceptStepOutput.extend({
  ruleCheck: RuleCheckResultSchema,
});

const rulesStep = createStep({
  id: "brand-rules",
  inputSchema: conceptStepOutput,
  outputSchema: rulesStepOutput,
  execute: async ({ inputData }) => ({
    ...inputData,
    ruleCheck: checkBrandRules(inputData.concepts),
  }),
});

// ---------------------------------------------------------------------------
// 3. brand reviewer
// ---------------------------------------------------------------------------

/**
 * The reviewer is told to rank everything and pick one. Models sometimes drop
 * a concept out of the ranking anyway, so repair the ordering from the scores
 * before validating rather than failing the run over a formatting slip.
 */
function repairVerdict(
  raw: z.infer<typeof VerdictBaseSchema>,
  conceptIds: string[],
): Verdict {
  const known = raw.perConcept.filter((c) => conceptIds.includes(c.conceptId));
  const byScore = [...known]
    .sort((a, b) => b.score - a.score)
    .map((c) => c.conceptId);

  const ranking = [
    ...new Set([
      ...raw.ranking.filter((id) => byScore.includes(id)),
      ...byScore,
    ]),
  ];
  const winnerId = ranking.includes(raw.winnerId) ? raw.winnerId : ranking[0];

  return VerdictSchema.parse({ ...raw, perConcept: known, ranking, winnerId });
}

const reviewStepOutput = rulesStepOutput.extend({
  verdict: VerdictBaseSchema,
  winner: ConceptSchema,
});

const reviewStep = createStep({
  id: "brand-review",
  inputSchema: rulesStepOutput,
  outputSchema: reviewStepOutput,
  execute: async ({ inputData }) => {
    const { input, concepts, ruleCheck } = inputData;

    const prompt = [
      `BRAND BRIEF\n${input.brief}`,
      input.constraints.length
        ? `ADDITIONAL HARD CONSTRAINTS\n${input.constraints.map((c) => `- ${c}`).join("\n")}`
        : "",
      `PRODUCT\n${input.product}`,
      `CONCEPTS\n${JSON.stringify(concepts, null, 2)}`,
      `DETERMINISTIC RULES CHECK (already run, ${ruleCheck.brand} ${ruleCheck.rulesVersion})\n${JSON.stringify(
        {
          violations: ruleCheck.violations,
          blockerCount: ruleCheck.blockerCount,
          warningCount: ruleCheck.warningCount,
          cleanConceptIds: ruleCheck.cleanConceptIds,
        },
        null,
        2,
      )}`,
      "Review every concept, rank them all, and pick exactly one winner.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const result = await brandReviewer.generate(prompt, {
      structuredOutput: { schema: VerdictBaseSchema },
    });

    const verdict = repairVerdict(
      VerdictBaseSchema.parse(result.object),
      concepts.map((c) => c.id),
    );

    const winner = concepts.find((c) => c.id === verdict.winnerId);
    if (!winner) {
      throw new Error(
        `Reviewer picked "${verdict.winnerId}", which is not one of the concepts.`,
      );
    }

    return { ...inputData, verdict, winner };
  },
});

// ---------------------------------------------------------------------------
// 4. publisher — the step that suspends
// ---------------------------------------------------------------------------

const PublishResumeSchema = z.object({
  approved: z.boolean().describe("Release it, or send it back."),
  reason: z
    .string()
    .optional()
    .describe(
      "Required when rejecting. This text is handed to the publisher, which revises once.",
    ),
});

const PublishSuspendSchema = z.object({
  awaiting: z.literal("human-approval"),
  toolName: z.string(),
  toolCallId: z.string(),
  args: z.record(z.string(), z.unknown()),
  firedPredicates: z.array(z.string()),
  why: z.string(),
  revision: z.number().int().nonnegative(),
  policyLog: z.array(PolicyDecisionSchema),
});

/** Pull the publish tool's output back out of an agent result, wherever it landed. */
function findPublishResult(result: unknown): PublishResult | null {
  const seen = new Set<unknown>();
  const stack: unknown[] = [result];

  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);

    const parsed = PublishResultSchema.safeParse(node);
    if (parsed.success) return parsed.data;

    if (Array.isArray(node)) stack.push(...node);
    else stack.push(...Object.values(node as Record<string, unknown>));
  }
  return null;
}

function publisherPrompt(
  data: z.infer<typeof reviewStepOutput>,
  rejectionReason?: string,
): string {
  const { input, winner, verdict, ruleCheck } = data;
  return [
    `PRODUCT\n${input.product}`,
    `BRAND BRIEF\n${input.brief}`,
    input.constraints.length
      ? `ADDITIONAL HARD CONSTRAINTS\n${input.constraints.map((c) => `- ${c}`).join("\n")}`
      : "",
    `WINNING CONCEPT\n${JSON.stringify(winner, null, 2)}`,
    `REVIEWER RATIONALE\n${verdict.rankingRationale}`,
    `RULES CHECK ON THIS CONCEPT\n${JSON.stringify(
      ruleCheck.violations.filter((v) => v.conceptId === winner.id),
      null,
      2,
    )}`,
    `FLIGHT\n${input.days} days. Budget to commit: $${input.budgetUsd}.`,
    rejectionReason
      ? `A HUMAN REJECTED THE PREVIOUS ATTEMPT\nReason: ${rejectionReason}\n\nRevise the concept to address this specific objection, then run the four steps again.`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const publishStep = createStep({
  id: "publish",
  inputSchema: reviewStepOutput,
  outputSchema: CampaignOutputSchema,
  stateSchema: StateSchema,
  resumeSchema: PublishResumeSchema,
  suspendSchema: PublishSuspendSchema,
  execute: async ({
    inputData,
    resumeData,
    state,
    setState,
    suspend,
    runId,
  }) => {
    const policyRunId = state.policyRunId || runId;
    const policy = createApprovalPolicy({ policyRunId });

    // Facts the workflow knows independently of anything the model says. The
    // policy gates on these; the model's arguments can only make it stricter.
    const requestContext = new RequestContext();
    requestContext.set(AUTHORITATIVE_KEYS.budgetUsd, inputData.input.budgetUsd);
    requestContext.set(AUTHORITATIVE_KEYS.audience, inputData.winner.audience);
    requestContext.set(AUTHORITATIVE_KEYS.policyRunId, policyRunId);

    const finish = (
      approved: boolean,
      publish: PublishResult | null,
      summary: string,
      concept: Concept | null = inputData.winner,
    ) => ({
      approved,
      concept,
      publish,
      policyLog: decisionsForRun(policyRunId),
      ruleCheck: inputData.ruleCheck,
      verdict: inputData.verdict,
      revisions: state.revisions,
      humanDecisions: state.humanDecisions,
      summary,
    });

    // -- a human has answered ------------------------------------------------
    if (resumeData) {
      const humanDecisions = [
        ...state.humanDecisions,
        {
          at: new Date().toISOString(),
          approved: resumeData.approved,
          reason: resumeData.reason,
        },
      ];
      await setState({ ...state, humanDecisions });

      if (resumeData.approved) {
        // Record the yes BEFORE releasing the call. The publish tool consumes
        // this grant; without it, the tool refuses even if it somehow runs.
        grantHumanApproval(
          policyRunId,
          state.pendingConceptId || inputData.winner.id,
        );

        const approvedResult = await publisher.approveToolCallGenerate({
          runId: state.agentRunId,
          toolCallId: state.pendingToolCallId || undefined,
        });

        const publish = findPublishResult(approvedResult);
        return {
          ...finish(
            Boolean(publish?.published),
            publish,
            publish
              ? `Approved by a human and published as ${publish.campaignId}.`
              : "Approved by a human, but the publish tool returned no result.",
          ),
          humanDecisions,
        };
      }

      // -- rejected ----------------------------------------------------------
      const reason = resumeData.reason?.trim() || "No reason given.";
      recordHumanRejection(
        policyRunId,
        state.pendingConceptId || inputData.winner.id,
        reason,
      );

      // NOTE: we deliberately do NOT call `publisher.declineToolCallGenerate()`
      // here. In @mastra/core 1.21.0 both decline methods EXECUTE the tool they
      // are declining — reproduced in scripts/repro-decline.ts. Calling decline
      // on a rejection would publish the thing the human just rejected.
      //
      // Instead the suspended agent run is abandoned and the publisher is
      // re-prompted from scratch with the rejection reason. No grant was
      // recorded, so even if that abandoned call were somehow executed, the
      // publish tool would refuse it.

      if (state.revisions >= MAX_REVISIONS) {
        await setState({ ...state, humanDecisions, rejectionReason: reason });
        return {
          ...finish(
            false,
            null,
            `Rejected after ${state.revisions} revision(s). Nothing published. Last reason: ${reason}`,
          ),
          humanDecisions,
          revisions: state.revisions,
        };
      }

      // Revise once, then go back to the gate.
      const revisions = state.revisions + 1;
      const revised = await publisher.generate(
        publisherPrompt(inputData, reason),
        { requireToolApproval: policy, requestContext, maxSteps: 15 },
      );

      if (revised.finishReason !== "suspended") {
        await setState({
          ...state,
          humanDecisions,
          revisions,
          rejectionReason: reason,
        });
        return {
          ...finish(
            false,
            findPublishResult(revised),
            `Revision ${revisions} did not reach the publish gate. Nothing published.`,
          ),
          humanDecisions,
          revisions,
        };
      }

      const payload = (revised.suspendPayload ?? {}) as {
        toolName?: string;
        toolCallId?: string;
        args?: Record<string, unknown>;
      };

      await setState({
        ...state,
        humanDecisions,
        revisions,
        rejectionReason: reason,
        agentRunId: revised.runId ?? "",
        pendingToolCallId: payload.toolCallId ?? "",
        pendingConceptId:
          typeof payload.args?.conceptId === "string"
            ? payload.args.conceptId
            : inputData.winner.id,
      });

      const log = decisionsForRun(policyRunId);
      const gating = log.filter((d) => d.outcome === "require-approval").at(-1);

      return await suspend({
        awaiting: "human-approval" as const,
        toolName: payload.toolName ?? "publish_campaign",
        toolCallId: payload.toolCallId ?? "",
        args: payload.args ?? {},
        firedPredicates: gating?.firedPredicates ?? [],
        why: `Revision ${revisions} is at the gate again. Fired: ${(gating?.firedPredicates ?? []).join(", ") || "none"}.`,
        revision: revisions,
        policyLog: log,
      });
    }

    // -- first attempt -------------------------------------------------------
    await setState({ ...state, policyRunId });

    const result = await publisher.generate(publisherPrompt(inputData), {
      requireToolApproval: policy,
      requestContext,
      maxSteps: 15,
    });

    if (result.finishReason !== "suspended") {
      // The publisher finished without hitting the gate. Nothing published —
      // publish_campaign refuses to run unless the policy demanded a human.
      return finish(
        false,
        findPublishResult(result),
        "The publisher finished without reaching the publish gate. Nothing was published.",
      );
    }

    const payload = (result.suspendPayload ?? {}) as {
      toolName?: string;
      toolCallId?: string;
      args?: Record<string, unknown>;
    };

    await setState({
      ...state,
      policyRunId,
      agentRunId: result.runId ?? "",
      pendingToolCallId: payload.toolCallId ?? "",
      pendingConceptId:
        typeof payload.args?.conceptId === "string"
          ? payload.args.conceptId
          : inputData.winner.id,
    });

    const log = decisionsForRun(policyRunId);
    const gating = log.filter((d) => d.outcome === "require-approval").at(-1);
    const fired = gating?.firedPredicates ?? [];

    return await suspend({
      awaiting: "human-approval" as const,
      toolName: payload.toolName ?? "publish_campaign",
      toolCallId: payload.toolCallId ?? "",
      args: payload.args ?? {},
      firedPredicates: fired,
      why: gating?.failedClosed
        ? "The approval policy threw and failed closed. A human decides."
        : `Held by the approval policy. Fired: ${fired.join(", ") || "none"}.`,
      revision: 0,
      policyLog: log,
    });
  },
});

export const greenlightWorkflow = createWorkflow({
  id: "greenlight",
  description:
    "Draft three campaign concepts, check them against brand rules, review them against the brief, and attempt to publish the winner. The publish suspends for a human.",
  inputSchema: CampaignInputSchema,
  outputSchema: CampaignOutputSchema,
  stateSchema: StateSchema,
})
  .then(conceptStep)
  .then(rulesStep)
  .then(reviewStep)
  .then(publishStep)
  .commit();
