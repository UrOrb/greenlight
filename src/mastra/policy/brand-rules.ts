import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import type { BrandRule, BrandRulesFile, Concept, RuleCheckResult, Violation } from '../schemas';
import { BrandRulesFileSchema } from '../schemas';

/**
 * The rules check is a pure function over a JSON file. No model call.
 *
 * This runs BEFORE the brand reviewer on purpose: a string match is cheaper,
 * faster and more repeatable than a language model, so the model should never
 * be spending tokens on "did the copy say the word 'cure'". It should be
 * spending them on judgment the string match cannot make.
 */

/** Fields of a concept that carry copy a rule could match against. */
const SCANNED_FIELDS = [
  'title',
  'hook',
  'firstMoment',
  'whyItWorks',
  'copy',
  'shotDescription',
  'audience',
] as const satisfies ReadonlyArray<keyof Concept>;

const DEFAULT_FILENAME = 'brand-rules.json';

function candidatePaths(explicitPath?: string): string[] {
  if (explicitPath) return [resolve(explicitPath)];
  const fromEnv = process.env.GREENLIGHT_BRAND_RULES;
  const paths: string[] = [];
  if (fromEnv) paths.push(resolve(fromEnv));

  // Walk up from cwd so the file resolves whether the process was started from
  // the repo root (`mastra dev`) or from a build output directory.
  let dir = process.cwd();
  for (let i = 0; i < 4; i++) {
    paths.push(resolve(dir, DEFAULT_FILENAME));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return paths;
}

let cache: { path: string; rules: BrandRulesFile } | undefined;

export function loadBrandRules(explicitPath?: string): BrandRulesFile {
  if (!explicitPath && cache) return cache.rules;

  const tried = candidatePaths(explicitPath);
  for (const path of tried) {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const parsed = BrandRulesFileSchema.parse(JSON.parse(raw));
    if (!explicitPath) cache = { path, rules: parsed };
    return parsed;
  }

  throw new Error(
    `Could not find ${DEFAULT_FILENAME}. Looked in:\n  ${tried.join('\n  ')}\n` +
      'Set GREENLIGHT_BRAND_RULES to an absolute path to override.',
  );
}

/** Test seam. */
export function clearBrandRulesCache(): void {
  cache = undefined;
}

function ruleApplies(rule: BrandRule, concept: Concept): boolean {
  if (rule.platforms.length > 0 && !rule.platforms.includes(concept.platform)) return false;
  if (rule.formats.length > 0 && !rule.formats.includes(concept.format)) return false;
  return true;
}

function matchRule(rule: BrandRule, concept: Concept): Violation[] {
  const violations: Violation[] = [];

  for (const field of SCANNED_FIELDS) {
    const value = concept[field];
    if (typeof value !== 'string' || value.length === 0) continue;
    const lowered = value.toLowerCase();

    for (const phrase of rule.forbiddenPhrases) {
      const needle = phrase.toLowerCase();
      const at = lowered.indexOf(needle);
      if (at === -1) continue;
      violations.push({
        conceptId: concept.id,
        ruleId: rule.id,
        severity: rule.severity,
        matchedText: value.slice(at, at + phrase.length),
        field,
        description: rule.description,
      });
    }

    for (const pattern of rule.forbiddenPatterns) {
      // Phrases are matched case-insensitively; patterns are NOT. A rule like
      // `[A-Z]{6,}` (shouting) is only meaningful with case preserved, and a
      // rule author who wants case-insensitivity can write it into the regex.
      let re: RegExp;
      try {
        re = new RegExp(pattern, 'g');
      } catch {
        continue; // a broken rule must not break the check
      }
      for (const match of value.matchAll(re)) {
        violations.push({
          conceptId: concept.id,
          ruleId: rule.id,
          severity: rule.severity,
          matchedText: match[0],
          field,
          description: rule.description,
        });
      }
    }
  }

  return violations;
}

export type CheckOptions = {
  rulesPath?: string;
  /** Inject rules directly, bypassing the file. Used by tests. */
  rules?: BrandRulesFile;
};

/**
 * Deterministic. Same concepts in, same violations out. No network, no model.
 */
export function checkBrandRules(concepts: Concept[], options: CheckOptions = {}): RuleCheckResult {
  const file = options.rules ?? loadBrandRules(options.rulesPath);

  const violations: Violation[] = [];
  for (const concept of concepts) {
    for (const rule of file.rules) {
      if (!ruleApplies(rule, concept)) continue;
      violations.push(...matchRule(rule, concept));
    }
  }

  const blockerCount = violations.filter((v) => v.severity === 'blocker').length;
  const blockedIds = new Set(violations.filter((v) => v.severity === 'blocker').map((v) => v.conceptId));

  return {
    brand: file.brand,
    rulesVersion: file.version,
    checkedConceptIds: concepts.map((c) => c.id),
    violations,
    blockerCount,
    warningCount: violations.length - blockerCount,
    cleanConceptIds: concepts.map((c) => c.id).filter((id) => !blockedIds.has(id)),
  };
}
