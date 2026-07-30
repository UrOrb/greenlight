import { beforeEach, describe, expect, it } from 'vitest';

import { createApprovalPolicy } from '../src/mastra/policy/approval-policy';
import { clearLog, setVerbose } from '../src/mastra/policy/policy-log';
import { resetApprovedAudiences } from '../src/mastra/policy/config';
import { clearGrants, grantHumanApproval, hasUnconsumedGrant } from '../src/mastra/policy/human-approvals';
import { publishCampaignTool } from '../src/mastra/tools/publish-campaign';
import { draftAssetTool } from '../src/mastra/tools/draft-asset';
import type { Concept } from '../src/mastra/schemas';

setVerbose(false);

beforeEach(() => {
  clearLog();
  clearGrants();
  resetApprovedAudiences();
});

const RUN = 'door-test';

/** The request context the workflow builds for a publish attempt. */
const ctxFor = (policyRunId = RUN, budgetUsd?: number) => ({
  requestContext: {
    get: (k: string) =>
      k === 'campaign.policyRunId' ? policyRunId : k === 'campaign.budgetUsd' ? budgetUsd : undefined,
  },
});

const concept: Concept = {
  id: 'quiet-kitchen',
  title: 'The Quiet Kitchen',
  hook: 'The kitchen at 11pm, one light on.',
  format: 'short-video',
  platform: 'instagram-reels',
  firstMoment: 'A hand sets a glass down on a counter. No music yet.',
  whyItWorks: 'It shows the ritual instead of describing the benefit.',
  audience: 'existing customers',
  copy: 'One light on. One glass. Then bed.',
  shotDescription: 'Static wide on a kitchen counter, hand enters frame at 0.0s.',
};

const publishArgs = {
  conceptId: concept.id,
  concept,
  platform: 'instagram-reels' as const,
  audience: 'existing customers',
  budgetUsd: 400,
};

/** `createTool` returns a Tool; call its execute the way the runtime does. */
const run = async (tool: { execute?: unknown }, input: unknown, context?: unknown) =>
  await (tool.execute as (i: unknown, c?: unknown) => Promise<unknown>)(input, context);

describe('one publish path', () => {
  it('refuses to publish when the approval policy was never consulted', async () => {
    await expect(run(publishCampaignTool, publishArgs)).rejects.toThrow(/no approval-policy decision was recorded/);
  });

  it('publishes once the gate has been consulted AND a human approved', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });

    // This is what the agent runtime does before execute() is reached.
    expect(policy({ toolName: 'publish_campaign', args: publishArgs })).toBe(true);
    grantHumanApproval(RUN, concept.id);

    const result = (await run(publishCampaignTool, publishArgs, ctxFor())) as {
      published: boolean;
      campaignId: string;
    };
    expect(result.published).toBe(true);
    expect(result.campaignId).toMatch(/^cmp_/);
  });

  it('a decision recorded for a different concept does not open the door', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    policy({ toolName: 'publish_campaign', args: { ...publishArgs, conceptId: 'some-other-concept' } });
    grantHumanApproval(RUN, concept.id);

    await expect(run(publishCampaignTool, publishArgs, ctxFor())).rejects.toThrow(/Refusing to publish/);
  });

  it('publishing a new segment marks it approved, so the next run does not re-gate it', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    const args = { ...publishArgs, audience: 'night shift nurses' };

    const first = createApprovalPolicy({ policyRunId: 'before' });
    expect(first({ toolName: 'publish_campaign', args })).toBe(true);

    policy({ toolName: 'publish_campaign', args });
    grantHumanApproval(RUN, concept.id);
    await run(publishCampaignTool, args, ctxFor());

    // isFirstTimeAudience no longer fires; isExternalSideEffect still does.
    const { evaluatePolicy } = await import('../src/mastra/policy/approval-policy');
    const after = evaluatePolicy({ toolName: 'publish_campaign', args });
    expect(after.firedPredicates).toEqual(['isExternalSideEffect']);
  });
});

/**
 * These cover the Mastra defect documented in scripts/repro-decline.ts: in
 * @mastra/core 1.21.0 both decline methods execute the tool they decline. The
 * gate firing is not the same as a human releasing it, so the door checks for
 * a recorded human decision too.
 */
describe('a rejection cannot publish, even if the tool somehow runs', () => {
  it('refuses when the gate fired but no human approved', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    expect(policy({ toolName: 'publish_campaign', args: publishArgs })).toBe(true);

    // No grantHumanApproval — this is the rejected case. Mastra's decline would
    // have executed the tool right here.
    await expect(run(publishCampaignTool, publishArgs, ctxFor())).rejects.toThrow(
      /no unconsumed human approval on record/,
    );
  });

  it('fails closed when it cannot tell which run the call belongs to', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    policy({ toolName: 'publish_campaign', args: publishArgs });
    grantHumanApproval(RUN, concept.id);

    // No request context at all — the door cannot verify the approval, so it refuses.
    await expect(run(publishCampaignTool, publishArgs)).rejects.toThrow(/no campaign run id/);
  });

  it('an approval is single-use — a second call cannot ride the same yes', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    policy({ toolName: 'publish_campaign', args: publishArgs });
    grantHumanApproval(RUN, concept.id);

    await run(publishCampaignTool, publishArgs, ctxFor());
    expect(hasUnconsumedGrant(RUN, concept.id)).toBe(false);

    await expect(run(publishCampaignTool, publishArgs, ctxFor())).rejects.toThrow(
      /no unconsumed human approval on record/,
    );
  });

  it('an approval from another campaign run does not release this one', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    policy({ toolName: 'publish_campaign', args: publishArgs });
    grantHumanApproval('some-other-run', concept.id);

    await expect(run(publishCampaignTool, publishArgs, ctxFor())).rejects.toThrow(
      /no unconsumed human approval on record/,
    );
  });

  it('an approval of one concept does not release a revised one', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    const revised = { ...publishArgs, conceptId: 'revised-concept' };
    policy({ toolName: 'publish_campaign', args: revised });
    grantHumanApproval(RUN, concept.id); // the human approved the ORIGINAL

    await expect(run(publishCampaignTool, revised, ctxFor())).rejects.toThrow(
      /no unconsumed human approval on record/,
    );
  });
});

describe('the model cannot argue its way past the gate', () => {

  it('gates on the committed budget even when the model understates it in the args', async () => {
    const { evaluatePolicy } = await import('../src/mastra/policy/approval-policy');

    const understated = evaluatePolicy({
      toolName: 'publish_campaign',
      args: { ...publishArgs, budgetUsd: 1 },
      requestContext: { 'campaign.budgetUsd': 9000 },
    });

    expect(understated.firedPredicates).toContain('exceedsSpendThreshold');
    expect(understated.evaluations.find((e) => e.predicate === 'exceedsSpendThreshold')?.detail).toContain(
      'requestContext.campaign.budgetUsd=$9000',
    );
  });

  it('the publish tool refuses when the args disagree with the committed budget', async () => {
    const policy = createApprovalPolicy({ policyRunId: RUN });
    policy({ toolName: 'publish_campaign', args: { ...publishArgs, budgetUsd: 1 } });
    grantHumanApproval(RUN, concept.id);

    // The human approved a $9000 campaign; the model is asking to publish a $1 one.
    await expect(run(publishCampaignTool, { ...publishArgs, budgetUsd: 1 }, ctxFor(RUN, 9000))).rejects.toThrow(
      /committed \$9000/,
    );
  });

  it('gates a segment the workflow committed to even if the model omits it from the args', async () => {
    const { evaluatePolicy } = await import('../src/mastra/policy/approval-policy');
    const { conceptId, concept: _c, ...rest } = publishArgs;

    const decision = evaluatePolicy({
      toolName: 'publish_campaign',
      args: { conceptId, platform: rest.platform, budgetUsd: 100 },
      requestContext: { 'campaign.audience': 'perimenopausal women 45-54' },
    });

    expect(decision.firedPredicates).toContain('isFirstTimeAudience');
  });
});

describe('ungated tools', () => {
  it('draft_asset runs with no gate and no side effect', async () => {
    const policy = createApprovalPolicy({ policyRunId: 'draft-test' });
    expect(policy({ toolName: 'draft_asset', args: { concept, copy: 'x'.repeat(20) } })).toBe(false);

    const result = (await run(draftAssetTool, {
      concept,
      copy: 'One light on. One glass. Then bed.',
      shotDescription: 'Static wide on a kitchen counter.',
    })) as { concept: Concept; drafted: boolean };

    expect(result.drafted).toBe(true);
    expect(result.concept.copy).toContain('One light on');
  });
});
