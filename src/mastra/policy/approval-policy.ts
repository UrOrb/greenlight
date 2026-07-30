import { randomUUID } from 'node:crypto';

import type { PolicyDecision, PredicateEvaluation, PredicateName } from '../schemas';
import { PolicyDecisionSchema } from '../schemas';
import {
  EXTERNAL_SIDE_EFFECT_TOOLS,
  READ_ONLY_PREFIXES,
  REGULATED_CLAIM_KEYWORDS,
  SPEND_THRESHOLD_USD,
  isApprovedAudience,
} from './config';
import { record } from './policy-log';

/**
 * THE APPROVAL POLICY
 * ===================
 *
 * Mastra's `requireToolApproval` accepts a boolean or a function evaluated per
 * tool call. Greenlight only ever uses the function form, because "does this
 * call need a human" is a question about the *arguments*, not about the tool.
 * `requireApproval: true` on a tool can only answer "always" — which in
 * practice means teams either gate nothing or gate everything and then click
 * through the gate without reading it.
 *
 * The policy is five composable predicates:
 *
 *   readOnlyAllowlist      — get_/list_/check_ pass without a gate
 *   isExternalSideEffect   — anything that leaves the system always gates
 *   exceedsSpendThreshold  — over a configured dollar figure
 *   touchesRegulatedClaim  — health / financial / efficacy language
 *   isFirstTimeAudience    — a segment that has not been approved before
 *
 * The four gates compose with OR. The allowlist is not OR-composed — it is an
 * early allow, and it is deliberately weaker than `isExternalSideEffect`, so a
 * tool called `check_and_publish` cannot name its way past the gate.
 *
 * Two rules are enforced structurally:
 *
 *   1. FAIL CLOSED. Any throw — in a predicate or in the composition itself —
 *      results in `require-approval`. There is no code path that returns
 *      "allow" from an error.
 *   2. EVERY DECISION IS LOGGED. Allows too. The log is the demo.
 */

export type PolicyArgs = Record<string, unknown>;

export type PolicyContext = {
  toolName: string;
  args: PolicyArgs;
  requestContext?: Record<string, unknown>;
};

export type PredicateResult = {
  fired: boolean;
  detail?: string;
};

export type Predicate = (ctx: PolicyContext) => PredicateResult;

// ---------------------------------------------------------------------------
// arg introspection
// ---------------------------------------------------------------------------

const MAX_DEPTH = 6;

/** Every string anywhere in the args, with the dotted path it was found at. */
export function collectStrings(value: unknown, path = '', depth = 0): Array<{ path: string; value: string }> {
  if (depth > MAX_DEPTH) return [];
  if (typeof value === 'string') return [{ path: path || '<root>', value }];
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => collectStrings(v, `${path}[${i}]`, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      collectStrings(v, path ? `${path}.${k}` : k, depth + 1),
    );
  }
  return [];
}

/** Every number anywhere in the args, with its dotted path. */
export function collectNumbers(value: unknown, path = '', depth = 0): Array<{ path: string; value: number }> {
  if (depth > MAX_DEPTH) return [];
  if (typeof value === 'number' && Number.isFinite(value)) return [{ path: path || '<root>', value }];
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => collectNumbers(v, `${path}[${i}]`, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      collectNumbers(v, path ? `${path}.${k}` : k, depth + 1),
    );
  }
  return [];
}

const MONEY_KEY = /(budget|spend|cost|amount|total|usd|price)/i;
const AUDIENCE_KEY = /(audience|segment|targeting|target)/i;

/**
 * Spend and targeting are read from the TOP LEVEL of the args only.
 *
 * This is a scoping rule, and getting it wrong is how a gate becomes noise. A
 * concept object mentions an audience; a copy-drafting call carries that whole
 * concept as a payload. If the policy scanned it at any depth, `draft_asset`
 * would gate on a segment it does not target and `check_brand_rules` would gate
 * on a budget it does not spend — and once a gate fires on calls that cannot do
 * harm, people stop reading it.
 *
 * A call that spends money names the money in its own arguments. A call that
 * targets a segment names the segment in its own arguments. An audience buried
 * inside a payload is data, not targeting.
 *
 * Regulated-claim scanning is the exception and stays deep: a claim is harmful
 * wherever it is written, and copy is exactly what gets nested.
 */
function topLevelEntries(args: PolicyArgs): Array<[string, unknown]> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  return Object.entries(args);
}

/**
 * Keys the workflow writes into the request context before calling the agent.
 *
 * This matters more than it looks. Every other predicate input arrives as tool
 * arguments — which is to say, as text a language model chose. A model that
 * understands the gate can understate a budget to slip under it. Facts the
 * workflow knows independently are read from here, and the model's version can
 * only ever make the gate stricter, never looser.
 */
export const AUTHORITATIVE_KEYS = {
  budgetUsd: 'campaign.budgetUsd',
  audience: 'campaign.audience',
  /** Correlates a tool call with the campaign run whose human decisions apply to it. */
  policyRunId: 'campaign.policyRunId',
} as const;

export function authoritativeFacts(ctx: PolicyContext): { budgetUsd?: number; audience?: string } {
  // The committed budget and segment describe a proposed *external action*.
  // They are facts about the publish, not about every call the agent makes on
  // the way there, so they are only in scope for tools that leave the system.
  if (!EXTERNAL_SIDE_EFFECT_TOOLS.has(ctx.toolName)) return {};

  const rc = ctx.requestContext ?? {};
  const budget = rc[AUTHORITATIVE_KEYS.budgetUsd];
  const audience = rc[AUTHORITATIVE_KEYS.audience];
  return {
    budgetUsd: typeof budget === 'number' && Number.isFinite(budget) ? budget : undefined,
    audience: typeof audience === 'string' && audience.trim() ? audience : undefined,
  };
}

export function extractSpendUsd(args: PolicyArgs): { path: string; value: number } | undefined {
  const money = topLevelEntries(args)
    .filter(([key, value]) => MONEY_KEY.test(key) && typeof value === 'number' && Number.isFinite(value))
    .map(([key, value]) => ({ path: key, value: value as number }));
  if (money.length === 0) return undefined;
  return money.reduce((max, n) => (n.value > max.value ? n : max));
}

export function extractAudiences(args: PolicyArgs): Array<{ path: string; value: string }> {
  return topLevelEntries(args)
    .filter(([key, value]) => AUDIENCE_KEY.test(key) && typeof value === 'string' && value.trim().length > 0)
    .map(([key, value]) => ({ path: key, value: value as string }));
}

// ---------------------------------------------------------------------------
// the five predicates
// ---------------------------------------------------------------------------

/**
 * Read-only tools pass without a gate. Matching is on the tool name, which is
 * why this predicate is never allowed to override `isExternalSideEffect`.
 */
export const readOnlyAllowlist: Predicate = ({ toolName }) => {
  const prefix = READ_ONLY_PREFIXES.find((p) => toolName.startsWith(p));
  return prefix
    ? { fired: true, detail: `tool name matches read-only prefix "${prefix}"` }
    : { fired: false, detail: `no read-only prefix (${READ_ONLY_PREFIXES.join(', ')})` };
};

/**
 * Anything that leaves the system always requires approval. Membership is
 * declared in config, not inferred, and it is the one gate the allowlist
 * cannot beat.
 */
export const isExternalSideEffect: Predicate = ({ toolName }) => {
  return EXTERNAL_SIDE_EFFECT_TOOLS.has(toolName)
    ? { fired: true, detail: `"${toolName}" is declared an external side effect` }
    : { fired: false, detail: `"${toolName}" has no declared external side effect` };
};

/**
 * Over the configured dollar figure. Reads the largest money-ish number in the
 * args AND the budget the workflow committed, and gates on whichever is higher.
 */
export const exceedsSpendThreshold: Predicate = (ctx) => {
  const fromArgs = extractSpendUsd(ctx.args);
  const { budgetUsd } = authoritativeFacts(ctx);

  const candidates: Array<{ path: string; value: number }> = [];
  if (fromArgs) candidates.push(fromArgs);
  if (budgetUsd !== undefined) candidates.push({ path: `requestContext.${AUTHORITATIVE_KEYS.budgetUsd}`, value: budgetUsd });

  if (candidates.length === 0) return { fired: false, detail: 'no spend figure in args or request context' };

  const highest = candidates.reduce((max, c) => (c.value > max.value ? c : max));
  return highest.value > SPEND_THRESHOLD_USD
    ? {
        fired: true,
        detail: `${highest.path}=$${highest.value} exceeds threshold $${SPEND_THRESHOLD_USD}`,
      }
    : { fired: false, detail: `${highest.path}=$${highest.value} within threshold $${SPEND_THRESHOLD_USD}` };
};

/** Health, financial, or efficacy language anywhere in the args. */
export const touchesRegulatedClaim: Predicate = ({ args }) => {
  const strings = collectStrings(args);
  const hits: string[] = [];
  for (const { path, value } of strings) {
    const haystack = value.toLowerCase();
    for (const keyword of REGULATED_CLAIM_KEYWORDS) {
      if (haystack.includes(keyword)) hits.push(`${path}: "${keyword}"`);
    }
  }
  return hits.length > 0
    ? { fired: true, detail: `regulated claim language — ${[...new Set(hits)].slice(0, 5).join('; ')}` }
    : { fired: false, detail: 'no regulated claim language found' };
};

/** A targeting segment that has not previously been approved. */
export const isFirstTimeAudience: Predicate = (ctx) => {
  const { audience: authoritativeAudience } = authoritativeFacts(ctx);
  const audiences = [
    ...extractAudiences(ctx.args),
    ...(authoritativeAudience
      ? [{ path: `requestContext.${AUTHORITATIVE_KEYS.audience}`, value: authoritativeAudience }]
      : []),
  ];
  if (audiences.length === 0) return { fired: false, detail: 'no audience in args or request context' };

  const distinct = [...new Set(audiences.map((a) => a.value))];
  const unseen = distinct.filter((value) => !isApprovedAudience(value));
  return unseen.length > 0
    ? { fired: true, detail: `unapproved segment(s): ${unseen.map((v) => `"${v}"`).join(', ')}` }
    : { fired: false, detail: `all segments previously approved: ${distinct.join(', ')}` };
};

/** The gates, OR-composed. Order affects log readability only, not the outcome. */
export const GATE_PREDICATES: Array<{ name: PredicateName; predicate: Predicate }> = [
  { name: 'isExternalSideEffect', predicate: isExternalSideEffect },
  { name: 'exceedsSpendThreshold', predicate: exceedsSpendThreshold },
  { name: 'touchesRegulatedClaim', predicate: touchesRegulatedClaim },
  { name: 'isFirstTimeAudience', predicate: isFirstTimeAudience },
];

// ---------------------------------------------------------------------------
// composition + fail-closed wrapper
// ---------------------------------------------------------------------------

/**
 * Runs one predicate. A predicate that throws counts as fired: an assertion we
 * could not evaluate is not an assertion that passed.
 */
function evaluatePredicate(name: PredicateName, predicate: Predicate, ctx: PolicyContext): PredicateEvaluation {
  try {
    const result = predicate(ctx);
    return { predicate: name, fired: result.fired, detail: result.detail };
  } catch (error) {
    return {
      predicate: name,
      fired: true,
      detail: 'predicate threw — treated as fired (fail closed)',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export type EvaluateOptions = {
  policyRunId?: string;
  /** Injected for tests; defaults to the real gate set. */
  gates?: Array<{ name: PredicateName; predicate: Predicate }>;
  /** Injected for tests. */
  allowlist?: Predicate;
};

/**
 * Evaluate the full policy and return the decision record. Never throws.
 */
export function evaluatePolicy(ctx: PolicyContext, options: EvaluateOptions = {}): PolicyDecision {
  const policyRunId = options.policyRunId ?? 'adhoc';
  const base = {
    id: randomUUID(),
    at: new Date().toISOString(),
    policyRunId,
    toolName: ctx.toolName,
    args: ctx.args ?? {},
  };

  try {
    const gates = options.gates ?? GATE_PREDICATES;
    const allowlistFn = options.allowlist ?? readOnlyAllowlist;

    const allowlistEval = evaluatePredicate('readOnlyAllowlist', allowlistFn, ctx);
    const gateEvals = gates.map((g) => evaluatePredicate(g.name, g.predicate, ctx));

    const evaluations = [allowlistEval, ...gateEvals];
    const firedGates = gateEvals.filter((e) => e.fired).map((e) => e.predicate);

    const externalFired = gateEvals.some((e) => e.predicate === 'isExternalSideEffect' && e.fired);
    // The allowlist is an early allow, never an OR term — and it is strictly
    // weaker than the external-side-effect gate.
    const allowlisted = allowlistEval.fired && !externalFired;

    const requireApproval = allowlisted ? false : firedGates.length > 0;

    return PolicyDecisionSchema.parse({
      ...base,
      outcome: requireApproval ? 'require-approval' : 'allow',
      firedPredicates: requireApproval ? firedGates : [],
      evaluations,
      failedClosed: false,
      allowlisted,
    });
  } catch (error) {
    // Rule 1: fail closed. Anything unexpected in the policy itself — a bad
    // schema, a malformed args object, a bug in this file — requires a human.
    return {
      ...base,
      outcome: 'require-approval',
      firedPredicates: [],
      evaluations: [],
      failedClosed: true,
      allowlisted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export type ApprovalPolicyOptions = {
  /** Correlation id so the log reads as one campaign run. */
  policyRunId?: string;
  /** Extra sink, on top of the shared decision log. */
  onDecision?: (decision: PolicyDecision) => void;
};

/**
 * Build the function handed to Mastra as `requireToolApproval`.
 *
 * Mastra's signature returns `boolean | Promise<boolean>` — there is nowhere to
 * hang a decision record — so the log is written as a side effect here, at the
 * single point where the decision is made.
 */
export function createApprovalPolicy(options: ApprovalPolicyOptions = {}) {
  return function approvalPolicy(ctx: PolicyContext): boolean {
    let decision: PolicyDecision;
    try {
      decision = evaluatePolicy(ctx, { policyRunId: options.policyRunId });
    } catch (error) {
      // evaluatePolicy is already total, but belt and braces: the only way out
      // of this function on an error path is `true`.
      decision = {
        id: randomUUID(),
        at: new Date().toISOString(),
        policyRunId: options.policyRunId ?? 'adhoc',
        toolName: ctx?.toolName ?? 'unknown',
        args: (ctx?.args as PolicyArgs) ?? {},
        outcome: 'require-approval',
        firedPredicates: [],
        evaluations: [],
        failedClosed: true,
        allowlisted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    try {
      record(decision);
      options.onDecision?.(decision);
    } catch {
      // A logging failure must not decide policy, and must not throw into Mastra.
    }

    return decision.outcome === 'require-approval';
  };
}

/** Default instance, for callers that do not need run correlation. */
export const approvalPolicy = createApprovalPolicy();
