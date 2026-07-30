import { z } from 'zod';

/**
 * Every boundary in Greenlight is a Zod schema. Tools, workflow steps, agent
 * structured output, and the policy log all share these definitions so that a
 * concept produced by the concepter is literally the same shape the publisher
 * hands to the gate.
 */

export const FORMATS = [
  'short-video',
  'static-image',
  'carousel',
  'story',
  'ugc-testimonial',
] as const;

export const PLATFORMS = [
  'tiktok',
  'instagram-reels',
  'youtube-shorts',
  'meta-feed',
  'x',
] as const;

export const FormatSchema = z.enum(FORMATS);
export const PlatformSchema = z.enum(PLATFORMS);

// ---------------------------------------------------------------------------
// Concept
// ---------------------------------------------------------------------------

export const ConceptSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9-]+$/, 'lowercase kebab-case slug')
    .describe('Short kebab-case slug that identifies this concept for the rest of the run.'),
  title: z.string().min(3).describe('Human-readable name for the concept.'),
  hook: z.string().min(10).describe('The line or idea that stops the scroll.'),
  format: FormatSchema.describe('Creative format the concept is built for.'),
  platform: PlatformSchema.describe('Single target platform. Do not hedge across platforms.'),
  firstMoment: z
    .string()
    .min(10)
    .describe('What is literally on screen and audible in the first 1.5 seconds.'),
  whyItWorks: z.string().min(10).describe('The mechanism — why this earns attention from this audience.'),
  audience: z
    .string()
    .min(3)
    .describe('The targeting segment, e.g. "women 25-34 fitness-curious". One segment, not a list.'),
  copy: z.string().optional().describe('Final ad copy. Filled in by draft_asset, not by the concepter.'),
  shotDescription: z
    .string()
    .optional()
    .describe('Shot-by-shot description. Filled in by draft_asset, not by the concepter.'),
});

export type Concept = z.infer<typeof ConceptSchema>;

export const ConceptSetSchema = z.object({
  concepts: z.array(ConceptSchema).length(3).describe('Exactly three distinct concepts.'),
});

export type ConceptSet = z.infer<typeof ConceptSetSchema>;

// ---------------------------------------------------------------------------
// Brand rules + violations
// ---------------------------------------------------------------------------

export const SEVERITIES = ['blocker', 'warning'] as const;
export const SeveritySchema = z.enum(SEVERITIES);

export const BrandRuleSchema = z.object({
  id: z.string(),
  description: z.string(),
  severity: SeveritySchema,
  /** Case-insensitive substrings that trip the rule. */
  forbiddenPhrases: z.array(z.string()).default([]),
  /** Case-insensitive regexes (source strings) that trip the rule. */
  forbiddenPatterns: z.array(z.string()).default([]),
  /** Platforms this rule applies to. Empty means all platforms. */
  platforms: z.array(PlatformSchema).default([]),
  /** Formats this rule applies to. Empty means all formats. */
  formats: z.array(FormatSchema).default([]),
});

export type BrandRule = z.infer<typeof BrandRuleSchema>;

export const BrandRulesFileSchema = z.object({
  brand: z.string(),
  version: z.string(),
  rules: z.array(BrandRuleSchema),
});

export type BrandRulesFile = z.infer<typeof BrandRulesFileSchema>;

export const ViolationSchema = z.object({
  conceptId: z.string(),
  ruleId: z.string(),
  severity: SeveritySchema,
  /** The exact text that tripped the rule — a string match, not an opinion. */
  matchedText: z.string(),
  /** Which field of the concept the match was found in. */
  field: z.string(),
  description: z.string(),
});

export type Violation = z.infer<typeof ViolationSchema>;

export const RuleCheckResultSchema = z.object({
  brand: z.string(),
  rulesVersion: z.string(),
  checkedConceptIds: z.array(z.string()),
  violations: z.array(ViolationSchema),
  blockerCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  cleanConceptIds: z.array(z.string()).describe('Concepts with zero blocker-severity violations.'),
});

export type RuleCheckResult = z.infer<typeof RuleCheckResultSchema>;

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

export const ConceptVerdictSchema = z.object({
  conceptId: z.string(),
  /** A verdict per concept. `pass` is allowed, but not for all three at once. */
  verdict: z.enum(['pass', 'revise', 'reject']),
  score: z.number().min(0).max(100).describe('Fit against the brief, 0-100.'),
  /** Violations the reviewer found. Each must cite a constraint from the brief. */
  citedViolations: z
    .array(
      z.object({
        constraint: z.string().describe('Quoted or closely paraphrased constraint from the brief.'),
        problem: z.string().describe('How this specific concept breaks it.'),
        severity: SeveritySchema,
      }),
    )
    .default([]),
  rationale: z.string().min(10),
});

export type ConceptVerdict = z.infer<typeof ConceptVerdictSchema>;

/**
 * Plain object shape — this is what goes to the model as structured output.
 * Refinements live on `VerdictSchema` below and are applied in code, because a
 * cross-field constraint is not something a JSON Schema can express to a model.
 */
export const VerdictBaseSchema = z.object({
  perConcept: z.array(ConceptVerdictSchema).min(1),
  /** Concept ids, best first. Must be a permutation of perConcept ids. */
  ranking: z.array(z.string()).min(1),
  winnerId: z.string().describe('Exactly one concept advances to publishing.'),
  rankingRationale: z.string().min(10).describe('Why the winner beat the others, in comparative terms.'),
});

export const VerdictSchema = VerdictBaseSchema.refine((v) => v.ranking.includes(v.winnerId), {
    message: 'winnerId must appear in ranking',
    path: ['winnerId'],
  })
  .refine((v) => new Set(v.ranking).size === v.ranking.length, {
    message: 'ranking must not contain duplicates',
    path: ['ranking'],
  })
  .refine((v) => v.ranking.length === v.perConcept.length, {
    message: 'ranking must cover every reviewed concept exactly once',
    path: ['ranking'],
  })
  .refine((v) => v.perConcept.every((c) => v.ranking.includes(c.conceptId)), {
    message: 'every reviewed concept must appear in ranking',
    path: ['ranking'],
  });

export type Verdict = z.infer<typeof VerdictSchema>;

// ---------------------------------------------------------------------------
// Policy decision
// ---------------------------------------------------------------------------

export const PREDICATE_NAMES = [
  'readOnlyAllowlist',
  'isExternalSideEffect',
  'exceedsSpendThreshold',
  'touchesRegulatedClaim',
  'isFirstTimeAudience',
] as const;

export const PredicateNameSchema = z.enum(PREDICATE_NAMES);
export type PredicateName = (typeof PREDICATE_NAMES)[number];

export const PredicateEvaluationSchema = z.object({
  predicate: PredicateNameSchema,
  /** True means "this predicate demands approval" (or, for the allowlist, "this matched the allowlist"). */
  fired: z.boolean(),
  /** Why it fired, in a form a human reading the log can audit. */
  detail: z.string().optional(),
  /** Set when the predicate itself threw. A throwing predicate always counts as fired. */
  error: z.string().optional(),
});

export type PredicateEvaluation = z.infer<typeof PredicateEvaluationSchema>;

export const PolicyDecisionSchema = z.object({
  id: z.string(),
  at: z.string().describe('ISO 8601 timestamp.'),
  /** Correlates decisions belonging to the same campaign run. */
  policyRunId: z.string(),
  toolName: z.string(),
  args: z.record(z.string(), z.unknown()),
  outcome: z.enum(['allow', 'require-approval']),
  /** Names of the predicates that demanded approval. Empty on an allow. */
  firedPredicates: z.array(PredicateNameSchema),
  /** Full evaluation trace, including predicates that did not fire. */
  evaluations: z.array(PredicateEvaluationSchema),
  /** True when the decision came from the fail-closed wrapper rather than the predicates. */
  failedClosed: z.boolean(),
  /** Present when the policy function itself threw. */
  error: z.string().optional(),
  /** Set when the allowlist short-circuited the gates. */
  allowlisted: z.boolean(),
});

export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

// ---------------------------------------------------------------------------
// Publish + spend
// ---------------------------------------------------------------------------

export const SpendEstimateSchema = z.object({
  format: FormatSchema,
  platform: PlatformSchema,
  days: z.number().int().positive(),
  productionUsd: z.number().nonnegative(),
  mediaUsd: z.number().nonnegative(),
  totalUsd: z.number().nonnegative(),
  breakdown: z.string(),
});

export type SpendEstimate = z.infer<typeof SpendEstimateSchema>;

export const PublishResultSchema = z.object({
  published: z.boolean(),
  campaignId: z.string(),
  conceptId: z.string(),
  platform: PlatformSchema,
  audience: z.string(),
  budgetUsd: z.number().nonnegative(),
  publishedAt: z.string(),
  note: z.string(),
});

export type PublishResult = z.infer<typeof PublishResultSchema>;

// ---------------------------------------------------------------------------
// Workflow I/O
// ---------------------------------------------------------------------------

export const CampaignInputSchema = z.object({
  product: z.string().min(3).describe('What is being sold.'),
  brief: z.string().min(10).describe('Brand brief: voice, audience, claims policy, hard nos.'),
  constraints: z.array(z.string()).default([]).describe('Extra hard constraints for this campaign.'),
  budgetUsd: z.number().nonnegative().default(1200).describe('Proposed campaign budget.'),
  days: z.number().int().positive().default(14).describe('Flight length in days.'),
});

export type CampaignInput = z.infer<typeof CampaignInputSchema>;

export const CampaignOutputSchema = z.object({
  approved: z.boolean(),
  concept: ConceptSchema.nullable(),
  publish: PublishResultSchema.nullable(),
  policyLog: z.array(PolicyDecisionSchema),
  ruleCheck: RuleCheckResultSchema.nullable(),
  verdict: z.unknown().nullable(),
  revisions: z.number().int().nonnegative(),
  humanDecisions: z.array(
    z.object({
      at: z.string(),
      approved: z.boolean(),
      reason: z.string().optional(),
    }),
  ),
  summary: z.string(),
});

export type CampaignOutput = z.infer<typeof CampaignOutputSchema>;
