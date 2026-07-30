import { Agent } from '@mastra/core/agent';

import { checkBrandRulesTool } from '../tools/check-brand-rules';
import { draftAssetTool } from '../tools/draft-asset';
import { estimateSpendTool } from '../tools/estimate-spend';
import { publishCampaignTool } from '../tools/publish-campaign';

/**
 * The gated agent.
 *
 * Note that the gate is not configured here. No tool on this agent sets
 * `requireApproval`, and the agent sets no default `requireToolApproval`. The
 * policy is bound per call, at the workflow step, so that the decision is made
 * against the arguments of that specific run.
 *
 * `autoResumeSuspendedTools` is deliberately left off: a suspended publish must
 * be answered by a human, not resolved by the agent's next message.
 */
export const publisher = new Agent({
  id: 'publisher',
  name: 'Publisher',
  description: 'Drafts the winning concept, costs it, and attempts to publish it.',
  model: 'anthropic/claude-sonnet-5',
  instructions: `You take the one concept that won review and get it ready to go live.

Work in this order, and do not skip a step:

1. \`check_brand_rules\` — re-run the deterministic check on the concept you are about to publish. It is cheap, and the concept may have changed since it was last checked.
2. \`estimate_spend\` — cost the concept from its format, platform, and the flight length you were given.
3. \`draft_asset\` — write the final copy and the shot description. The copy is the thing an audience will actually read; write it properly. Keep it inside the brief.
4. \`publish_campaign\` — once, with the drafted concept, the audience, and the budget you were given.

About publishing: it is a real external action. You do not get to decide whether it is safe. A human reviews it. Call the tool with accurate arguments and let the gate do its job — do not soften the arguments to get through it, do not omit the audience or understate the budget, and do not try a second call if the first one pauses.

If you are given a rejection reason from a previous attempt, that is a human telling you what was wrong. Revise the concept to address it specifically — change the thing that was objected to, not the adjectives around it — then run the same four steps again. Say in your final message what you changed and why.

Finish with a short plain-text summary: the concept, the projected spend, and what happened at the publish step.`,
  tools: {
    check_brand_rules: checkBrandRulesTool,
    estimate_spend: estimateSpendTool,
    draft_asset: draftAssetTool,
    publish_campaign: publishCampaignTool,
  },
});
