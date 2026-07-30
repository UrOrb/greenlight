/**
 * THE HUMAN APPROVAL LEDGER
 * =========================
 *
 * Why this file exists.
 *
 * Greenlight was built on the assumption that Mastra's approval primitive is
 * the door: gate the call, and the tool cannot run until a person says yes.
 * That assumption is false in @mastra/core 1.55.0. Both `declineToolCall()`
 * and `declineToolCallGenerate()` **execute the tool they are declining** —
 * reproduced in ~40 lines in `scripts/repro-decline.ts`, with no Greenlight
 * code involved. A human pressing reject caused the publish to run.
 *
 * The existing door check (`assertGateWasConsulted`) did not catch it, and
 * could not have: it verifies the gate was *consulted*, and the gate was
 * consulted — it demanded a human, correctly. What was missing is the other
 * half of the sentence: that a human then said yes.
 *
 * So the ledger records human decisions, and the publish tool refuses without
 * one. Grants are:
 *
 *   - scoped to a concept and a campaign run, so an approval of one concept
 *     cannot release a different one;
 *   - single-use, consumed at the door, so a retry cannot ride an old yes.
 *
 * An approval system whose correctness depends on the framework never having a
 * bug is not an approval system. This is the belt to the framework's braces.
 */

export type ApprovalGrant = {
  policyRunId: string;
  conceptId: string;
  grantedAt: string;
  consumedAt?: string;
};

const grants: ApprovalGrant[] = [];

function key(policyRunId: string, conceptId: string): string {
  return `${policyRunId}::${conceptId}`;
}

/** Called by the workflow when, and only when, a human approved. */
export function grantHumanApproval(policyRunId: string, conceptId: string): ApprovalGrant {
  const grant: ApprovalGrant = {
    policyRunId,
    conceptId,
    grantedAt: new Date().toISOString(),
  };
  grants.push(grant);
  // eslint-disable-next-line no-console
  console.log(`[greenlight:approval] human APPROVED concept=${conceptId} run=${policyRunId}`);
  return grant;
}

/** Called by the workflow when a human rejected. Recorded for the audit trail only. */
export function recordHumanRejection(policyRunId: string, conceptId: string, reason: string): void {
  // eslint-disable-next-line no-console
  console.log(`[greenlight:approval] human REJECTED concept=${conceptId} run=${policyRunId} reason="${reason}"`);
}

export function hasUnconsumedGrant(policyRunId: string, conceptId: string): boolean {
  return grants.some((g) => key(g.policyRunId, g.conceptId) === key(policyRunId, conceptId) && !g.consumedAt);
}

/**
 * Consume a grant. Returns false if there is no unconsumed grant for this
 * concept in this run — which is the case the door must refuse.
 */
export function consumeHumanApproval(policyRunId: string, conceptId: string): boolean {
  const grant = grants.find(
    (g) => key(g.policyRunId, g.conceptId) === key(policyRunId, conceptId) && !g.consumedAt,
  );
  if (!grant) return false;
  grant.consumedAt = new Date().toISOString();
  return true;
}

export function allGrants(): ApprovalGrant[] {
  return grants.map((g) => ({ ...g }));
}

/** Test seam. */
export function clearGrants(): void {
  grants.length = 0;
}
