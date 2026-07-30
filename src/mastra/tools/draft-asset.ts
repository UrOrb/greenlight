import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { ConceptSchema } from '../schemas';

/**
 * No approval. Composing copy is not a side effect — nothing has left the
 * system yet. This is the tool most people would gate out of nervousness; it
 * is exactly the one that does not need it.
 */
export const draftAssetTool = createTool({
  id: 'draft_asset',
  description:
    'Compose the final ad copy and shot description for one concept. Returns the concept with `copy` and `shotDescription` filled in. Does not publish anything.',
  inputSchema: z.object({
    concept: ConceptSchema,
    copy: z
      .string()
      .min(10)
      .describe('The final on-screen and caption copy, written for the concept platform and format.'),
    shotDescription: z
      .string()
      .min(10)
      .describe('Shot-by-shot description, opening on the first 1.5 seconds described in the concept.'),
  }),
  outputSchema: z.object({
    concept: ConceptSchema,
    drafted: z.literal(true),
  }),
  execute: async ({ concept, copy, shotDescription }) => ({
    concept: { ...concept, copy, shotDescription },
    drafted: true as const,
  }),
});
