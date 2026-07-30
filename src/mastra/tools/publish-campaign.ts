import { randomUUID } from 'node:crypto';

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { AUTHORITATIVE_KEYS } from '../policy/approval-policy';
import { recordAudienceApproval } from '../policy/config';
import { consumeHumanApproval } from '../policy/human-approvals';
import { allDecisions } from '../policy/policy-log';
import { ConceptSchema, PlatformSchema, PublishResultSchema } from '../schemas';
import type { PublishResult } from '../schemas';

/**
 * THE ONE DOOR
 * ============
 *
 * This is the only code in Greenlight that publishes. There is no second path,
 * no "force" flag, no direct sink export.
 *
 * Note what is NOT here: `requireApproval: true`.
 *
 * A tool's own `requireApproval` takes precedence over the agent-level
 * `requireToolApproval` function in Mastra. Setting it here would silently
 * demote the whole policy to a boolean — the predicates would still run, and
 * the log would still fill up, and none of it would decide anything. The gate
 * lives in `approval-policy.ts`, and the only reason this tool pauses is that
 * `isExternalSideEffect` fires on it.
 *
 * That is also the invariant `assertGateWasConsulted` protects: if this
 * function ever runs without the policy having demanded a human for these
 * exact arguments, something bypassed the gate, and the correct behaviour is
 * to refuse rather than publish.
 *
 * And then there is `assertHumanApproved`, which exists because the framework
 * let us down. In @mastra/core 1.55.0, declining a gated tool call *executes
 * it* — see `scripts/repro-decline.ts`. Consulting the gate is not the same as
 * being released through it, so the door checks for a recorded, unconsumed
 * human approval as well. Three checks, in the order a sceptic would ask them:
 *
 *   1. was the gate consulted, and did it demand a human?
 *   2. did a human then say yes, for this concept, in this run?
 *   3. are the arguments the ones the gate was evaluated against?
 */

/**
 * The budget is the workflow's commitment, not the model's to edit. If the
 * arguments disagree with the figure the gate was evaluated against, the gate
 * was evaluated against something else — refuse.
 */
function assertBudgetMatchesCommitment(budgetUsd: number, requestContext: unknown): void {
  const get = (requestContext as { get?: (k: string) => unknown } | undefined)?.get;
  if (typeof get !== 'function') return;

  const committed = get.call(requestContext, AUTHORITATIVE_KEYS.budgetUsd);
  if (typeof committed !== 'number' || !Number.isFinite(committed)) return;

  if (budgetUsd !== committed) {
    throw new Error(
      `Refusing to publish: the tool was called with $${budgetUsd} but the campaign committed $${committed}. ` +
        'The approval policy was evaluated against the committed figure.',
    );
  }
}

function readRequestContext(requestContext: unknown, key: string): unknown {
  const get = (requestContext as { get?: (k: string) => unknown } | undefined)?.get;
  return typeof get === 'function' ? get.call(requestContext, key) : undefined;
}

/**
 * A human said yes — for this concept, in this campaign run, and not already
 * spent on an earlier call. Fails closed if it cannot even tell which run this
 * call belongs to.
 */
function assertHumanApproved(conceptId: string, requestContext: unknown): void {
  const policyRunId = readRequestContext(requestContext, AUTHORITATIVE_KEYS.policyRunId);

  if (typeof policyRunId !== 'string' || !policyRunId) {
    throw new Error(
      `Refusing to publish "${conceptId}": no campaign run id in the request context, so there is no way to ` +
        'check whether a human approved this. Failing closed.',
    );
  }

  if (!consumeHumanApproval(policyRunId, conceptId)) {
    throw new Error(
      `Refusing to publish "${conceptId}": no unconsumed human approval on record for run ${policyRunId}. ` +
        'The approval gate having fired is not the same as a person having released it — and in ' +
        '@mastra/core 1.55.0, declining a tool call still executes it (scripts/repro-decline.ts). ' +
        'This check is what stops a rejection from publishing.',
    );
  }
}

function assertGateWasConsulted(conceptId: string): void {
  const consulted = allDecisions().some(
    (d) => d.toolName === 'publish_campaign' && d.outcome === 'require-approval' && d.args?.conceptId === conceptId,
  );

  if (!consulted) {
    throw new Error(
      `Refusing to publish "${conceptId}": no approval-policy decision was recorded for this call. ` +
        'publish_campaign is only reachable through an agent running with requireToolApproval bound to ' +
        'the Greenlight approval policy. This is the fail-closed check at the door itself.',
    );
  }
}

export const publishCampaignTool = createTool({
  id: 'publish_campaign',
  description:
    'Publish a drafted concept to its target platform. This is a real, irreversible external action: once it runs, the creative is live to the audience. Call it once, with the winning concept only.',
  inputSchema: z.object({
    conceptId: z.string().describe('Id of the concept being published.'),
    concept: ConceptSchema.describe('The full drafted concept, including final copy.'),
    platform: PlatformSchema,
    audience: z.string().min(3).describe('The targeting segment this will be delivered to.'),
    budgetUsd: z.number().nonnegative().describe('Total campaign spend being committed.'),
  }),
  outputSchema: PublishResultSchema,
  execute: async ({ conceptId, concept, platform, audience, budgetUsd }, context): Promise<PublishResult> => {
    // The door opening is itself an event worth logging. If this line appears
    // and no human approved, something is wrong with the gate, not the log.
    // eslint-disable-next-line no-console
    console.log(`[greenlight:publish] EXECUTING publish_campaign concept=${conceptId} audience="${audience}"`);

    assertGateWasConsulted(conceptId);
    assertHumanApproved(conceptId, context?.requestContext);
    assertBudgetMatchesCommitment(budgetUsd, context?.requestContext);

    // A human let this through, so the segment is no longer first-time.
    recordAudienceApproval(audience);

    return {
      published: true,
      campaignId: `cmp_${randomUUID().slice(0, 8)}`,
      conceptId,
      platform,
      audience,
      budgetUsd,
      publishedAt: new Date().toISOString(),
      note: `Simulated publish of "${concept.title}" to ${platform}. No ad platform was contacted — Greenlight demonstrates the gate, not the delivery.`,
    };
  },
});
