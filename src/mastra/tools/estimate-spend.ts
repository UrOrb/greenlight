import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { FORMAT_PRODUCTION_USD, PLATFORM_DAILY_MEDIA_USD } from '../policy/config';
import { FormatSchema, PlatformSchema, SpendEstimateSchema } from '../schemas';
import type { SpendEstimate } from '../schemas';

/**
 * No approval, and deliberately NOT on the read-only allowlist — its name has
 * no allowlisted prefix. It passes the gate because no predicate fires on it,
 * which is a different thing from being exempt. Useful in the demo: it shows
 * the policy discriminating on substance, not just on naming convention.
 */

export function estimateSpend(input: {
  format: SpendEstimate['format'];
  platform: SpendEstimate['platform'];
  days: number;
}): SpendEstimate {
  const productionUsd = FORMAT_PRODUCTION_USD[input.format];
  const dailyMedia = PLATFORM_DAILY_MEDIA_USD[input.platform];
  const mediaUsd = dailyMedia * input.days;

  return {
    format: input.format,
    platform: input.platform,
    days: input.days,
    productionUsd,
    mediaUsd,
    totalUsd: productionUsd + mediaUsd,
    breakdown: `${input.format} production $${productionUsd} + ${input.days}d on ${input.platform} at $${dailyMedia}/day = $${mediaUsd}`,
  };
}

export const estimateSpendTool = createTool({
  id: 'estimate_spend',
  description:
    'Project the cost of running a concept: one-off production cost for the format plus daily media cost for the platform over the flight length. Pure function, no side effects.',
  inputSchema: z.object({
    format: FormatSchema,
    platform: PlatformSchema,
    days: z.number().int().positive().describe('Flight length in days.'),
  }),
  outputSchema: SpendEstimateSchema,
  execute: async (input) => estimateSpend(input),
});
