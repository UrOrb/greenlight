import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { checkBrandRules } from '../policy/brand-rules';
import { ConceptSchema, RuleCheckResultSchema } from '../schemas';

/**
 * No approval. Read-only, deterministic, no model call — the `check_` prefix
 * puts it on the policy's read-only allowlist.
 */
export const checkBrandRulesTool = createTool({
  id: 'check_brand_rules',
  description:
    'Check campaign concepts against the brand rules file. Deterministic string and pattern matching — no judgment, no model. Returns every matched violation with the rule it broke and the text that broke it.',
  inputSchema: z.object({
    concepts: z.array(ConceptSchema).min(1).describe('Concepts to check.'),
  }),
  outputSchema: RuleCheckResultSchema,
  execute: async ({ concepts }) => checkBrandRules(concepts),
});
