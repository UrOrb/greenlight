# Assumptions and pushback

Required deliverable, spec §8 item 4. Two lists: what I decided without being
told, and where I think the spec is wrong. Every pushback carries a
recommendation and says what I actually built.

---

## Part A — assumptions I made

1. **The brand is invented.** The spec never named a product, so the demo brand
   is *Nori*, a magnesium sleep drink. Chosen deliberately: a wellness product
   is the case where `touchesRegulatedClaim` earns its keep. A B2B SaaS demo
   would have made the regulated-claim predicate decorative.

2. **`Concept` carries an `audience`.** The spec lists five fields (hook,
   format, platform, first-1.5-seconds, why it works). But
   `isFirstTimeAudience` needs a segment to test, and if the segment is invented
   later by the publisher, the gate is checking the publisher's improvisation
   rather than the concept. So the concepter names the segment. I also added
   `title` (for readable logs) and optional `copy` / `shotDescription`, which
   `draft_asset` fills in — the concept object is the single thing that flows
   through the whole pipeline.

3. **`brand-rules.json` lives at the repo root, not in `src/`.** The point of
   putting rules in JSON is that a brand person can edit them without a
   TypeScript build. It is loaded with `fs` by walking up from `cwd`;
   `GREENLIGHT_BRAND_RULES` overrides the path.

4. **Forbidden *phrases* match case-insensitively; forbidden *patterns* do
   not.** A shouting rule (`[A-Z]{6,}`) is meaningless under `/i` — it matched
   the word "customers" on the first run. Rule authors who want case-insensitive
   regexes write it into the regex (`[Pp]roven to`).

5. **Spend threshold defaults to $500,** overridable with
   `GREENLIGHT_SPEND_THRESHOLD_USD`. The spec said "a configured dollar figure"
   without naming one.

6. **All three agents run `anthropic/claude-sonnet-5`** via Mastra's model
   router. The spec said Anthropic, not which model.

7. **"Revises once" means `MAX_REVISIONS = 1`,** after which a second rejection
   ends the run with `approved: false`. A rejected-then-rejected run does not
   loop forever.

7b. **A rejected agent run is abandoned, not declined.** Because Mastra's
   `decline` executes the tool (pushback #6), the suspended run is left where it
   is and the publisher is re-prompted from scratch with the rejection reason.
   The cost is an orphaned snapshot in storage per rejection; the benefit is that
   a rejection cannot publish. If the framework fixes `decline`, the call goes
   back in and the ledger stays as defence in depth.

8. **Studio is the approval UI.** Rejection reasons arrive as
   `{ approved: false, reason: "..." }` through the workflow resume form. There
   is no custom UI, per §1.

9. **The reviewer's "never says all three are fine" is enforced as
   structure, not sentiment.** `VerdictSchema` requires a total ranking with no
   duplicates and exactly one `winnerId`. It does not forbid three `pass`
   verdicts — a schema that banned the string "pass" would just teach the model
   to say "acceptable". The instruction handles the tone; the schema handles the
   ranking.

10. **The reviewer's output is repaired, not re-prompted.** If the model drops a
    concept out of `ranking`, `repairVerdict` rebuilds the order from the scores
    rather than failing the run. Formatting slips are not review failures.

11. **`estimate_spend` is deliberately *not* on the read-only allowlist.** Its
    name has no allowlisted prefix, and no gate fires on it, so it passes on
    substance rather than on naming convention. That gives the demo three
    distinct outcomes in one run — allowlisted pass, unlisted pass, gate — which
    is what proves the policy discriminates.

12. **Approved audiences and human approval grants are module-level, so they
    reset on restart.** §1 says no database. See pushback #3 — this now applies
    to the approval ledger too, which is a stronger argument for persisting it.

12b. **Spend and targeting are read from the top level of the tool arguments
    only;** regulated-claim scanning stays deep. A call that spends money names
    the money in its own arguments. An audience nested inside a concept payload
    is data, not targeting — scanning at any depth made `draft_asset` gate on a
    segment it does not target, which is exactly how a gate becomes noise.

13. **The policy log is in-process memory,** scoped by the workflow's run id. It
    is surfaced three ways: stdout, the suspend payload the human reads, and
    `policyLog[]` in the workflow output.

14. **The policy never calls a tool.** `exceedsSpendThreshold` reads a number
    out of the args and the request context; it does not call `estimate_spend`.
    A policy function that awaits I/O is a policy function that can hang, and a
    gate that hangs is a gate that gets removed.

15. **Deploy is `mastra server deploy`** (verified present in CLI 1.21.0), which
    requires an interactive `mastra auth` login.

---

## Part B — where I would push back

### 1. §3 and §4 contradict each other, and Mastra resolves the contradiction the wrong way

§3 says `publishCampaign` "**requires approval**". §4 says do not use
`requireApproval: true`, use the function form. In Mastra those are not two ways
of saying the same thing — **a tool's own `requireApproval` takes precedence
over the agent-level `requireToolApproval` function.** Set both and the
predicates still run, the log still fills up, and none of it decides anything.
The expressive primitive is silently overridden by the crude one.

**Recommendation:** say that `publishCampaign` is *gated by policy*, not that it
declares approval. **Built:** `publish_campaign` sets no `requireApproval`. It
pauses only because `isExternalSideEffect` fires on it, and there is a comment
in the file explaining why the flag is absent, because the flag's absence is
load-bearing.

### 2. "Compose with OR" does not work for the allowlist

Four of the five predicates answer "does this need a human". `readOnlyAllowlist`
answers a different question — "should the others be consulted at all" — and OR
is the wrong operator for mixing them. Worse, if the allowlist is just another
OR term, a tool named `check_and_publish` names its way past the gate.

**Recommendation:** state the precedence explicitly rather than calling it OR.
**Built:** the four gates OR together; the allowlist is an early allow that is
strictly weaker than `isExternalSideEffect`. All five still evaluate and all
five appear in the log, so an allow shows you what it overrode. There is a test
that a spoofed allowlist match cannot open the publish gate.

### 3. `isFirstTimeAudience` in memory is theatre across a restart

"A segment not previously approved" is a claim about history. History in a
module-level `Set` resets on every deploy, which means after any restart every
segment is first-time — the predicate fires constantly, humans start
rubber-stamping, and the gate becomes noise. This is the failure mode that kills
real approval systems, and it is caused here by "no database" (§1).

**Recommendation:** persist just this one fact. There is already a LibSQL store
in the project (approval needs it for snapshots) — one table, four lines. This
is the one place I would break §1.
**Built:** in-memory, per spec, flagged here.

### 4. The model composes the arguments the gate is evaluated against

This is the most serious structural problem and the spec does not mention it. If
the publisher writes the `budgetUsd` and `audience` it passes to
`publish_campaign`, then a model that understands the policy can understate the
budget to stay under the threshold. The gate would be checking the model's
account of the action rather than the action.

**Recommendation:** gate on facts the workflow knows independently.
**Built (this is a change beyond the spec, and I think it is required for the
thesis to hold):** the workflow writes the committed budget and the winning
concept's segment into the Mastra request context; `exceedsSpendThreshold` and
`isFirstTimeAudience` read both sources and gate on whichever is stricter; and
`publish_campaign` refuses outright if the arguments disagree with the committed
budget. Model-supplied numbers can make the gate tighter, never looser. Covered
by tests in `tests/one-door.test.ts`.

### 5. "Fail closed" is partly already Mastra's behaviour

The docs state that if the `requireToolApproval` function throws, the call
requires approval. So the spec's rule 1 is not the novel part.

**Recommendation:** keep the wrapper, but for the right reason — Mastra's
fail-safe produces an approval with *no record of why*. Ours guarantees a logged
decision with `failedClosed: true` and the error text, which is the difference
between a gate that held and a gate you can prove held.
**Built:** fail-closed at three levels — a throwing predicate counts as fired, a
throwing composition returns `require-approval`, and a throwing *log sink*
cannot change the decision or throw into Mastra. All tested.

### 6. "One publish path" is a claim, not a mechanism — and it needed to be more than one check

The spec asserts there is exactly one call site. Nothing in the design stops
someone importing the tool and calling `execute` directly in six months.

**Recommendation:** make it enforceable.
**Built, first pass:** `publish_campaign` refuses to run unless the decision log
contains a `require-approval` decision for that concept id.

**That was not enough, and finding out why was the most useful hour of the
build.** In `@mastra/core` 1.21.0, `declineToolCall()` and
`declineToolCallGenerate()` **execute the tool they are declining** — reproduced
standalone in `scripts/repro-decline.ts`. A human pressing reject published the
thing they rejected. The gate-was-consulted check did not catch it and could not
have: the gate *had* been consulted and had correctly demanded a human. The
missing question was whether the human then said yes.

**Built, second pass:** a human approval ledger (`policy/human-approvals.ts`).
The workflow records a grant only on a real approval, scoped to one concept in
one campaign run, consumed at the door. The rejection path no longer calls
`decline` at all — it abandons the suspended agent run and re-prompts with the
reason. Five tests cover the exact bug shape.

**The general recommendation:** never let "the framework pauses the tool" be the
whole approval story. That is a bet that the framework has no bugs, and this one
did. A gate should check for evidence that a person decided, and should hold
when the layer beneath it misbehaves.

### 7. `estimate_spend` as an agent tool is a token-expensive calculator

It multiplies two numbers the workflow already has. Making the model call a tool
to do arithmetic costs a round trip and adds a place for the model to pass the
wrong `days`.

**Recommendation:** compute the estimate in the workflow and hand it to the
publisher.
**Built:** kept as a tool, because §3 asks for it and because it is the clearest
demonstration of a tool that is neither allowlisted nor gated. If this were
production I would delete it.

### 8. Three agents where the work is two

`concepter` and `brandReviewer` are the same model with different instructions
and no shared state; they could be two calls to one agent. The separation is
defensible — different failure modes, independently swappable — but it is not
free, and "three agents" reads like an architecture decision when it is a
prompting decision.

**Recommendation:** keep three, but do not claim the number as a design result.
**Built:** three, per spec.

### 9. "No database" and "deployed at a live URL" pull against each other

Suspended runs live in storage. On a serverless deploy with file-backed LibSQL,
an approval that arrives after a cold start or on another instance cannot find
its snapshot — the run is simply lost, which is a worse outcome than blocking.

**Recommendation:** deploy somewhere with persistent storage (Mastra Cloud) or
point `TURSO_DATABASE_URL` at a real Turso database.
**Built:** LibSQL, file-backed by default, `TURSO_DATABASE_URL` honoured if set.
Documented in the README.

### 10. The keyword list will be wrong in both directions

`touchesRegulatedClaim` will fire on "no risk of waking up at 3am" and miss
"you'll finally sleep through the night". A keyword list is not a claims
classifier.

**Recommendation:** treat it as a tripwire, not a verdict — which is exactly
what it is, because its outcome is "ask a human", not "block". A false positive
costs one click. Do not upgrade it to an auto-reject.
**Built:** as described, and the log records which keyword fired so a human can
see instantly that it was a false positive.

### 11. "The policy log is the demo" — but the spec gives it nowhere to appear

The log is written by a function whose return type is `boolean`. There is no
return channel for a reason, so the log has to be a side effect, and side
effects do not show up in Studio.

**Recommendation:** decide where a human reads it.
**Built:** three places — stdout while the server runs, the `policyLog` array
inside the suspend payload the approver sees in Studio, and `policyLog[]` in the
final workflow output.

### 12. Scope: §7 asks for a public repo and a live deploy in "one working
session", but the deploy needs an interactive login

`mastra server deploy` requires `mastra auth`, which opens a browser. That is a
step only you can take, so the session cannot be fully autonomous by
construction.

**Recommendation:** none needed, just naming it. **Built:** everything up to the
login, with the exact commands in the README.
