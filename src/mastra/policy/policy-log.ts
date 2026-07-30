import type { PolicyDecision } from '../schemas';

/**
 * The decision log. Every evaluation of the approval policy lands here —
 * allows included — because a gate you cannot audit is a gate you cannot trust.
 *
 * Kept in process memory on purpose: Greenlight has no database (see the README).
 * The log is scoped by `policyRunId` so a single campaign run can be read back
 * as a coherent story.
 */

const log: PolicyDecision[] = [];

export type PolicyLogSink = (decision: PolicyDecision) => void;

let verbose = process.env.GREENLIGHT_POLICY_LOG !== 'silent';

export function record(decision: PolicyDecision): void {
  log.push(decision);
  if (verbose) {
    const fired = decision.firedPredicates.length ? decision.firedPredicates.join(', ') : '—';
    const tag = decision.outcome === 'require-approval' ? 'GATE' : 'PASS';
    const suffix = decision.failedClosed ? ' (failed closed)' : decision.allowlisted ? ' (allowlist)' : '';
    // eslint-disable-next-line no-console
    console.log(
      `[greenlight:policy] ${tag} ${decision.toolName} fired=[${fired}]${suffix} run=${decision.policyRunId}`,
    );
  }
}

export function decisionsForRun(policyRunId: string): PolicyDecision[] {
  return log.filter((d) => d.policyRunId === policyRunId);
}

export function allDecisions(): PolicyDecision[] {
  return [...log];
}

export function clearLog(): void {
  log.length = 0;
}

/** Test seam. */
export function setVerbose(next: boolean): void {
  verbose = next;
}
