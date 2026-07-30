import { PLATFORMS } from '../schemas';

/**
 * Policy configuration. Everything the approval policy treats as a fact about
 * the world lives here, so that reading one file tells you what the gate will
 * do without reading the predicates.
 */

/** Dollar figure above which a publish always needs a human. */
export const SPEND_THRESHOLD_USD = Number(process.env.GREENLIGHT_SPEND_THRESHOLD_USD ?? 500);

/**
 * Tools that push something out of this system and into the world. Declared
 * explicitly rather than inferred from the tool name: a name is a label, and a
 * label is not a security boundary.
 */
export const EXTERNAL_SIDE_EFFECT_TOOLS = new Set<string>(['publish_campaign']);

/**
 * Prefixes that mark a tool as read-only. The allowlist only applies to tools
 * that are NOT in EXTERNAL_SIDE_EFFECT_TOOLS — a gate always beats a name.
 */
export const READ_ONLY_PREFIXES = ['get_', 'list_', 'check_'] as const;

/**
 * Claim categories a marketer cannot ship unsupervised. Substring match,
 * case-insensitive, on every string in the tool args.
 */
export const REGULATED_CLAIM_KEYWORDS = [
  // health / efficacy
  'cure',
  'cures',
  'heal',
  'heals',
  'treat',
  'treats',
  'clinically proven',
  'doctor recommended',
  'fda',
  'prescription',
  'side effect',
  'weight loss',
  'lose weight',
  'burn fat',
  'detox',
  'immunity',
  'immune',
  'anti-aging',
  'reverses',
  'pain relief',
  // financial
  'guaranteed return',
  'guaranteed income',
  'risk-free',
  'roi guarantee',
  'passive income',
  'get rich',
  'double your money',
  'apy',
  'no risk',
  // absolute efficacy
  'guaranteed results',
  '100% effective',
  'proven to',
  'scientifically proven',
  'miracle',
] as const;

/**
 * Audience segments that have already cleared review at some point. Anything
 * outside this set is a first-time audience and gets a human.
 *
 * Seeded from config; extended at runtime when a human approves a publish to a
 * new segment. In a real system this is a table, not a module-level Set — see
 * ASSUMPTIONS.md #12.
 */
const SEED_APPROVED_AUDIENCES = [
  'existing customers',
  'newsletter subscribers',
  'site retargeting 30d',
  'lookalike 1% purchasers',
];

const approvedAudiences = new Set(SEED_APPROVED_AUDIENCES.map(normalizeAudience));

export function normalizeAudience(audience: string): string {
  return audience.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function isApprovedAudience(audience: string): boolean {
  return approvedAudiences.has(normalizeAudience(audience));
}

/** Called after a human approves a publish, so the same segment is not re-gated. */
export function recordAudienceApproval(audience: string): void {
  approvedAudiences.add(normalizeAudience(audience));
}

export function listApprovedAudiences(): string[] {
  return [...approvedAudiences];
}

/** Test seam: restore the seed list. */
export function resetApprovedAudiences(): void {
  approvedAudiences.clear();
  for (const a of SEED_APPROVED_AUDIENCES) approvedAudiences.add(normalizeAudience(a));
}

/** Media cost per day, in USD, used by estimate_spend. */
export const PLATFORM_DAILY_MEDIA_USD: Record<(typeof PLATFORMS)[number], number> = {
  tiktok: 45,
  'instagram-reels': 60,
  'youtube-shorts': 55,
  'meta-feed': 70,
  x: 35,
};

/** One-off production cost per format, in USD. */
export const FORMAT_PRODUCTION_USD = {
  'short-video': 900,
  'static-image': 150,
  carousel: 300,
  story: 250,
  'ugc-testimonial': 600,
} as const;
