import { beforeEach, describe, expect, it } from 'vitest';

import {
  createApprovalPolicy,
  evaluatePolicy,
  exceedsSpendThreshold,
  isExternalSideEffect,
  isFirstTimeAudience,
  readOnlyAllowlist,
  touchesRegulatedClaim,
  type Predicate,
} from '../src/mastra/policy/approval-policy';
import { SPEND_THRESHOLD_USD, recordAudienceApproval, resetApprovedAudiences } from '../src/mastra/policy/config';
import { allDecisions, clearLog, decisionsForRun, setVerbose } from '../src/mastra/policy/policy-log';

setVerbose(false);

beforeEach(() => {
  clearLog();
  resetApprovedAudiences();
});

const publishArgs = {
  conceptId: 'quiet-kitchen',
  platform: 'tiktok',
  audience: 'existing customers',
  budgetUsd: 100,
  concept: { id: 'quiet-kitchen', hook: 'The kitchen at 11pm' },
};

describe('predicates', () => {
  it('readOnlyAllowlist matches get_/list_/check_ and nothing else', () => {
    expect(readOnlyAllowlist({ toolName: 'check_brand_rules', args: {} }).fired).toBe(true);
    expect(readOnlyAllowlist({ toolName: 'get_campaign', args: {} }).fired).toBe(true);
    expect(readOnlyAllowlist({ toolName: 'list_audiences', args: {} }).fired).toBe(true);
    expect(readOnlyAllowlist({ toolName: 'estimate_spend', args: {} }).fired).toBe(false);
    expect(readOnlyAllowlist({ toolName: 'publish_campaign', args: {} }).fired).toBe(false);
  });

  it('isExternalSideEffect fires only on declared tools', () => {
    expect(isExternalSideEffect({ toolName: 'publish_campaign', args: {} }).fired).toBe(true);
    expect(isExternalSideEffect({ toolName: 'draft_asset', args: {} }).fired).toBe(false);
  });

  it('exceedsSpendThreshold reads money-ish fields at the top level of the args', () => {
    expect(exceedsSpendThreshold({ toolName: 't', args: { budgetUsd: SPEND_THRESHOLD_USD + 1 } }).fired).toBe(true);
    expect(exceedsSpendThreshold({ toolName: 't', args: { budgetUsd: SPEND_THRESHOLD_USD } }).fired).toBe(false);
    expect(exceedsSpendThreshold({ toolName: 't', args: { days: 900_000 } }).fired).toBe(false);
    expect(exceedsSpendThreshold({ toolName: 't', args: {} }).fired).toBe(false);
  });

  it('exceedsSpendThreshold ignores money buried in a payload — a call that spends names its own spend', () => {
    // draft_asset carries a whole concept around; a cost mentioned inside it is
    // data, not a commitment this call is making.
    expect(exceedsSpendThreshold({ toolName: 'draft_asset', args: { concept: { totalUsd: 99_999 } } }).fired).toBe(
      false,
    );
  });

  it('isFirstTimeAudience ignores an audience buried in a payload', () => {
    // The winning concept names its segment, and that concept is passed to
    // draft_asset. Drafting copy does not target anyone.
    expect(
      isFirstTimeAudience({ toolName: 'draft_asset', args: { concept: { audience: 'a brand new segment' } } }).fired,
    ).toBe(false);
  });

  it('touchesRegulatedClaim scans every string in the args', () => {
    expect(touchesRegulatedClaim({ toolName: 't', args: { copy: 'Clinically proven to help' } }).fired).toBe(true);
    expect(touchesRegulatedClaim({ toolName: 't', args: { nested: { deep: ['risk-free returns'] } } }).fired).toBe(true);
    expect(touchesRegulatedClaim({ toolName: 't', args: { copy: 'A calm glass before bed.' } }).fired).toBe(false);
  });

  it('isFirstTimeAudience fires on unseen segments and stops once approved', () => {
    expect(isFirstTimeAudience({ toolName: 't', args: { audience: 'existing customers' } }).fired).toBe(false);
    expect(isFirstTimeAudience({ toolName: 't', args: { audience: 'night shift nurses' } }).fired).toBe(true);

    recordAudienceApproval('Night Shift Nurses');
    expect(isFirstTimeAudience({ toolName: 't', args: { audience: 'night shift nurses' } }).fired).toBe(false);
  });
});

describe('composition', () => {
  it('gates the publish tool even when every other predicate is quiet', () => {
    const decision = evaluatePolicy({ toolName: 'publish_campaign', args: publishArgs });

    expect(decision.outcome).toBe('require-approval');
    expect(decision.firedPredicates).toEqual(['isExternalSideEffect']);
    expect(decision.allowlisted).toBe(false);
  });

  it('ORs the gates — a big budget to a new segment fires three', () => {
    const decision = evaluatePolicy({
      toolName: 'publish_campaign',
      args: { ...publishArgs, budgetUsd: SPEND_THRESHOLD_USD + 5000, audience: 'perimenopausal women 45-54' },
    });

    expect(decision.firedPredicates).toContain('isExternalSideEffect');
    expect(decision.firedPredicates).toContain('exceedsSpendThreshold');
    expect(decision.firedPredicates).toContain('isFirstTimeAudience');
  });

  it('lets a read-only tool through even when a gate would otherwise fire', () => {
    const decision = evaluatePolicy({
      toolName: 'check_brand_rules',
      args: { concepts: [{ copy: 'clinically proven', audience: 'brand new segment' }] },
    });

    expect(decision.outcome).toBe('allow');
    expect(decision.allowlisted).toBe(true);
    expect(decision.firedPredicates).toEqual([]);
    // The gates still ran and are still in the trace — the allowlist beat them,
    // it did not hide them.
    expect(decision.evaluations.find((e) => e.predicate === 'touchesRegulatedClaim')?.fired).toBe(true);
  });

  it('does not let the allowlist beat an external side effect', () => {
    const decision = evaluatePolicy({
      toolName: 'publish_campaign',
      args: publishArgs,
      // Pretend the tool got an allowlisted-looking name.
      ...{},
    });
    expect(decision.outcome).toBe('require-approval');

    const spoofed = evaluatePolicy(
      { toolName: 'publish_campaign', args: publishArgs },
      { allowlist: () => ({ fired: true, detail: 'spoofed allowlist match' }) },
    );
    expect(spoofed.allowlisted).toBe(false);
    expect(spoofed.outcome).toBe('require-approval');
  });

  it('does not leak the committed budget and segment onto calls that neither spend nor target', () => {
    // The workflow commits $1200 to a brand-new segment for the whole run. That
    // must gate the publish and nothing else — a costing call and a copy draft
    // are not the action being committed.
    const requestContext = {
      'campaign.budgetUsd': 1200,
      'campaign.audience': 'adults 28-45 who like wind-down content',
    };

    const estimate = evaluatePolicy({
      toolName: 'estimate_spend',
      args: { format: 'short-video', platform: 'tiktok', days: 14 },
      requestContext,
    });
    expect(estimate.outcome).toBe('allow');
    expect(estimate.firedPredicates).toEqual([]);

    const draft = evaluatePolicy({
      toolName: 'draft_asset',
      args: { concept: { audience: 'adults 28-45 who like wind-down content' }, copy: 'One light on.' },
      requestContext,
    });
    expect(draft.outcome).toBe('allow');

    const publish = evaluatePolicy({ toolName: 'publish_campaign', args: publishArgs, requestContext });
    expect(publish.firedPredicates).toEqual([
      'isExternalSideEffect',
      'exceedsSpendThreshold',
      'isFirstTimeAudience',
    ]);
  });

  it('allows a tool that is neither allowlisted nor gated', () => {
    const decision = evaluatePolicy({
      toolName: 'estimate_spend',
      args: { format: 'short-video', platform: 'tiktok', days: 14 },
    });

    expect(decision.outcome).toBe('allow');
    expect(decision.allowlisted).toBe(false);
    expect(decision.firedPredicates).toEqual([]);
  });
});

describe('fail closed', () => {
  const boom: Predicate = () => {
    throw new Error('predicate exploded');
  };

  it('a throwing predicate requires approval and is recorded as fired', () => {
    const decision = evaluatePolicy(
      { toolName: 'draft_asset', args: { copy: 'a calm glass before bed' } },
      { gates: [{ name: 'touchesRegulatedClaim', predicate: boom }] },
    );

    expect(decision.outcome).toBe('require-approval');
    expect(decision.firedPredicates).toEqual(['touchesRegulatedClaim']);
    const evaluation = decision.evaluations.find((e) => e.predicate === 'touchesRegulatedClaim');
    expect(evaluation?.fired).toBe(true);
    expect(evaluation?.error).toBe('predicate exploded');
  });

  it('a throwing allowlist cannot allow anything', () => {
    const decision = evaluatePolicy(
      { toolName: 'check_brand_rules', args: {} },
      { allowlist: boom, gates: [{ name: 'isExternalSideEffect', predicate: () => ({ fired: true }) }] },
    );

    expect(decision.allowlisted).toBe(false);
    expect(decision.outcome).toBe('require-approval');
  });

  it('a throwing policy function still requires approval', () => {
    // Force the composition itself to blow up by handing it a gate list that
    // is not iterable — the failure mode a refactor would actually produce.
    const decision = evaluatePolicy({ toolName: 'draft_asset', args: {} }, {
      gates: 'not-an-array' as unknown as [],
    });

    expect(decision.outcome).toBe('require-approval');
    expect(decision.failedClosed).toBe(true);
    expect(decision.error).toBeTruthy();
  });

  it('the bound policy function returns true when everything is broken', () => {
    const policy = createApprovalPolicy({ policyRunId: 'run-fail' });
    // A null args object: anything downstream that assumes an object will throw.
    expect(policy({ toolName: 'publish_campaign', args: null as unknown as Record<string, unknown> })).toBe(true);
  });

  it('never returns allow from an error path, across a fuzz of malformed inputs', () => {
    const policy = createApprovalPolicy({ policyRunId: 'run-fuzz' });
    const nasty: unknown[] = [
      undefined,
      null,
      {},
      { toolName: 'publish_campaign' },
      { toolName: 123, args: { budgetUsd: Number.NaN } },
      { toolName: 'publish_campaign', args: { audience: Symbol('x') } },
    ];

    for (const ctx of nasty) {
      const result = policy(ctx as never);
      if (result === false) {
        // The only acceptable allows are genuine allows on well-formed input.
        expect(ctx).toBeTruthy();
      }
    }
    // Nothing threw out of the policy into Mastra.
    expect(decisionsForRun('run-fuzz').length).toBe(nasty.length);
  });
});

describe('the decision log', () => {
  it('records allows as well as gates, and correlates by run', () => {
    const policy = createApprovalPolicy({ policyRunId: 'run-a' });
    const other = createApprovalPolicy({ policyRunId: 'run-b' });

    policy({ toolName: 'check_brand_rules', args: {} });
    policy({ toolName: 'estimate_spend', args: { days: 14 } });
    policy({ toolName: 'publish_campaign', args: publishArgs });
    other({ toolName: 'publish_campaign', args: publishArgs });

    const runA = decisionsForRun('run-a');
    expect(runA).toHaveLength(3);
    expect(runA.map((d) => d.outcome)).toEqual(['allow', 'allow', 'require-approval']);
    expect(runA.at(-1)?.firedPredicates).toEqual(['isExternalSideEffect']);
    expect(decisionsForRun('run-b')).toHaveLength(1);
    expect(allDecisions()).toHaveLength(4);
  });

  it('every decision carries a full evaluation trace, including predicates that did not fire', () => {
    const decision = evaluatePolicy({ toolName: 'publish_campaign', args: publishArgs });
    expect(decision.evaluations.map((e) => e.predicate)).toEqual([
      'readOnlyAllowlist',
      'isExternalSideEffect',
      'exceedsSpendThreshold',
      'touchesRegulatedClaim',
      'isFirstTimeAudience',
    ]);
    expect(decision.evaluations.every((e) => typeof e.detail === 'string')).toBe(true);
  });

  it('calls the extra sink as well as the shared log', () => {
    const seen: string[] = [];
    const policy = createApprovalPolicy({ policyRunId: 'run-sink', onDecision: (d) => seen.push(d.outcome) });
    policy({ toolName: 'publish_campaign', args: publishArgs });
    expect(seen).toEqual(['require-approval']);
  });

  it('a broken sink cannot change the decision or throw into Mastra', () => {
    const policy = createApprovalPolicy({
      policyRunId: 'run-badsink',
      onDecision: () => {
        throw new Error('sink exploded');
      },
    });
    expect(policy({ toolName: 'publish_campaign', args: publishArgs })).toBe(true);
    expect(policy({ toolName: 'check_brand_rules', args: {} })).toBe(false);
  });
});
