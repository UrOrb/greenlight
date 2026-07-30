import { describe, expect, it } from 'vitest';

import { checkBrandRules, loadBrandRules } from '../src/mastra/policy/brand-rules';
import { estimateSpend } from '../src/mastra/tools/estimate-spend';
import type { Concept } from '../src/mastra/schemas';

const base: Concept = {
  id: 'quiet-kitchen',
  title: 'The Quiet Kitchen',
  hook: 'The kitchen at 11pm, one light on.',
  format: 'short-video',
  platform: 'instagram-reels',
  firstMoment: 'A hand sets a glass down on a counter. No music yet.',
  whyItWorks: 'It shows the ritual instead of describing the benefit.',
  audience: 'existing customers',
};

const concept = (over: Partial<Concept>): Concept => ({ ...base, ...over });

describe('checkBrandRules', () => {
  it('loads the shipped rules file', () => {
    const rules = loadBrandRules();
    expect(rules.brand).toBe('Nori');
    expect(rules.rules.length).toBeGreaterThan(5);
  });

  it('finds nothing in clean copy', () => {
    const result = checkBrandRules([base]);
    expect(result.violations).toEqual([]);
    expect(result.cleanConceptIds).toEqual(['quiet-kitchen']);
  });

  it('catches a forbidden phrase and reports where it was found', () => {
    const result = checkBrandRules([concept({ hook: 'Clinically proven to end restless nights' })]);
    const violation = result.violations.find((v) => v.ruleId === 'no-medical-claims');

    expect(violation).toBeDefined();
    expect(violation?.severity).toBe('blocker');
    expect(violation?.field).toBe('hook');
    expect(violation?.matchedText.toLowerCase()).toBe('clinically proven');
    expect(result.cleanConceptIds).toEqual([]);
  });

  it('is case-insensitive but reports the original casing', () => {
    const result = checkBrandRules([concept({ copy: 'A REMEDY for the 3am wake-up' })]);
    expect(result.violations[0]?.matchedText).toBe('REMEDY');
  });

  it('scopes platform rules to their platform', () => {
    const onTikTok = checkBrandRules([concept({ platform: 'tiktok', copy: 'follow #sleephack' })]);
    const elsewhere = checkBrandRules([concept({ platform: 'meta-feed', copy: 'follow #sleephack' })]);

    expect(onTikTok.violations.map((v) => v.ruleId)).toContain('tiktok-no-medical-adjacent-hashtags');
    expect(elsewhere.violations).toEqual([]);
  });

  it('scopes format rules to their format', () => {
    const ugc = checkBrandRules([concept({ format: 'ugc-testimonial', copy: 'Honestly, it changed my life.' })]);
    const video = checkBrandRules([concept({ format: 'short-video', copy: 'Honestly, it changed my life.' })]);

    expect(ugc.violations.map((v) => v.ruleId)).toContain('no-unscripted-testimonial-claims');
    expect(video.violations).toEqual([]);
  });

  it('matches regex rules', () => {
    const result = checkBrandRules([concept({ hook: 'SLEEP BETTER TONIGHT' })]);
    expect(result.violations.map((v) => v.ruleId)).toContain('no-shouting-hooks');
  });

  it('separates blockers from warnings', () => {
    const result = checkBrandRules([
      concept({ id: 'a', hook: 'Act now, limited time' }),
      concept({ id: 'b', hook: 'The cure for 3am' }),
    ]);

    expect(result.warningCount).toBeGreaterThan(0);
    expect(result.blockerCount).toBeGreaterThan(0);
    expect(result.cleanConceptIds).toEqual(['a']); // warnings do not disqualify
  });

  it('is deterministic', () => {
    const a = checkBrandRules([concept({ hook: 'A guaranteed cure' })]);
    const b = checkBrandRules([concept({ hook: 'A guaranteed cure' })]);
    expect(a).toEqual(b);
  });

  it('survives a rule with a broken regex', () => {
    const result = checkBrandRules([base], {
      rules: {
        brand: 'Test',
        version: '0',
        rules: [
          {
            id: 'broken',
            description: 'unclosed group',
            severity: 'blocker',
            forbiddenPhrases: [],
            forbiddenPatterns: ['('],
            platforms: [],
            formats: [],
          },
        ],
      },
    });
    expect(result.violations).toEqual([]);
  });
});

describe('estimateSpend', () => {
  it('is a pure function of format, platform and days', () => {
    const a = estimateSpend({ format: 'short-video', platform: 'tiktok', days: 14 });
    const b = estimateSpend({ format: 'short-video', platform: 'tiktok', days: 14 });
    expect(a).toEqual(b);
    expect(a.totalUsd).toBe(a.productionUsd + a.mediaUsd);
    expect(a.totalUsd).toBe(900 + 45 * 14);
  });
});
