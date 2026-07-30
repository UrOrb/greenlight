# Greenlight

**A campaign review pipeline where nothing publishes without a human.**

Three agents draft ad concepts, review them against a brand brief, and try to
publish. The publish tool suspends and waits for a person. Approve it, or reject
it with a reason that gets handed back to the agent.

In generative marketing the interesting engineering problem is not generation.
Anyone can make an agent write ad copy. The question is what structurally cannot
reach an audience without a person releasing it.

---

## What it does

```
input: { product, brief, constraints, budgetUsd, days }
  │
  ├─ concepter          three distinct concepts
  ├─ check_brand_rules  pure function over brand-rules.json — no model
  ├─ brandReviewer      ranks all three, picks one, cites the brief
  └─ publisher          ⏸  suspends at publish_campaign
                            │
                            ├─ approve  →  published
                            └─ reject   →  revised once, back to the gate

output: { approved, concept, publish, policyLog[], ... }
```

The rules check runs **before** the reviewer. A string match is cheaper, faster
and more repeatable than a model, so the model should not be spending tokens
deciding whether the copy contains the word "cure". It should be spending them
on the judgment a string match cannot make: whether a concept that breaks no
rule still makes a promise the brand cannot make. Deterministic checks first,
models on what is left over — that ordering is an opinion about where models
belong, and it is worth being explicit about it.

## Why approval is a policy function, not a boolean

Mastra will let you write `requireApproval: true` on a tool. That primitive can
answer exactly one question — *always?* — and in practice teams answer it one of
two ways. Gate nothing, and the agent is unsupervised. Gate everything, and
within a week people are clicking through the gate without reading it, which is
the same as gating nothing but with more steps.

The interesting question is never *does this tool need approval*. It is *does
this call need approval* — this budget, this audience, these claims. That is a
question about arguments, so the answer has to be a function of arguments:

```ts
await publisher.generate(prompt, {
  requireToolApproval: approvalPolicy,   // ({ toolName, args, requestContext }) => boolean
  requestContext,
})
```

[`src/mastra/policy/approval-policy.ts`](src/mastra/policy/approval-policy.ts)
is five composable predicates:

| predicate | fires when |
| --- | --- |
| `readOnlyAllowlist` | tool name starts with `get_` / `list_` / `check_` — an early **allow** |
| `isExternalSideEffect` | the tool is declared as leaving the system |
| `exceedsSpendThreshold` | committed spend is over the configured figure |
| `touchesRegulatedClaim` | health, financial, or efficacy language in the args |
| `isFirstTimeAudience` | the segment has not been approved before |

The four gates compose with OR. The allowlist does **not** — it is an early
allow, and it is deliberately weaker than `isExternalSideEffect`, so a tool
named `check_and_publish` cannot name its way through the door. All five
evaluate on every call, and all five appear in the log, so an allow shows you
what it overrode.

Three rules are enforced in code rather than asserted in a README:

**1. Fail closed.** A throwing predicate counts as fired. A throwing composition
returns `require-approval` with `failedClosed: true` and the error text. A
throwing *log sink* cannot change the decision or throw into Mastra. There is no
code path that returns "allow" from an error, and there is a test for each one.

**2. One publish path, with three checks at it.** `publish_campaign` refuses to
execute unless (a) the decision log holds a `require-approval` decision for that
concept id, (b) a human approval is on record for that concept in that campaign
run and has not already been spent, and (c) the arguments match the budget the
gate was evaluated against. Import the tool and call it directly and it throws.
Check (b) exists because the framework let us down — see below.

**3. The model does not get to write the facts it is judged on.** The workflow
writes the committed budget and the winning segment into the request context.
The predicates read both those and the model's arguments, and gate on whichever
is stricter; `publish_campaign` refuses outright if the arguments disagree with
the committed budget. A model that understands the policy can make the gate
tighter. It cannot make it looser.

Every decision is logged — allows included — with the predicates that fired, the
arguments, and the outcome:

```
[greenlight:policy] PASS check_brand_rules fired=[—] (allowlist) run=wf_01j…
[greenlight:policy] PASS estimate_spend   fired=[—] run=wf_01j…
[greenlight:policy] PASS draft_asset      fired=[—] run=wf_01j…
[greenlight:policy] GATE publish_campaign fired=[isExternalSideEffect, isFirstTimeAudience] run=wf_01j…
```

That log is the demo. Four tool calls in one run, one of them stopped, and you
can see exactly which predicate stopped it. It reaches a human three ways:
stdout, the `policyLog` array inside the suspend payload shown in Studio, and
`policyLog[]` in the workflow's final output.

## One thing about Mastra that fought me

**Declining a tool call executes it.**

In `@mastra/core` 1.55.0, `declineToolCall()` and `declineToolCallGenerate()`
both run the tool they are declining. Not "resume and let the model try again" —
the declined call's `execute` runs, with the original arguments.

I found it the way you find these things: the demo worked, and then a number
was wrong. After a rejection, `isFirstTimeAudience` stopped firing on the
revision. The only code that marks a segment approved lives inside
`publish_campaign`, so the publish must have run — on the call a human had just
rejected. [`scripts/repro-decline.ts`](scripts/repro-decline.ts) reproduces it
in about forty lines with no Greenlight code involved:

```
finishReason: suspended
executions after gate (expect 0): 0
declining…
  >>> TOOL EXECUTED (1) label=alpha
executions after DECLINE via declineToolCallGenerate (expect 0): 1
```

Both variants. `node --env-file=.env scripts/repro-decline.ts` exits non-zero
while the bug is present. Standalone repo, for filing upstream:
[UrOrb/mastra-decline-repro](https://github.com/UrOrb/mastra-decline-repro).

What makes this the interesting failure rather than just a bug report is that
Greenlight's own door check did not catch it, and could not have. It asked *was
the gate consulted?* — and the gate had been consulted, correctly, and had
demanded a human. The missing half of the sentence was *and did the human say
yes?* The whole project was built on the assumption that the framework's
approval primitive **is** the door, and the framework quietly opened it.

So there is now a [human approval
ledger](src/mastra/policy/human-approvals.ts): the workflow records a grant only
on an actual yes, scoped to one concept in one campaign run and consumed at the
door. The rejection path no longer calls `decline` at all — it abandons the
suspended run and re-prompts. Five tests cover it, including the exact shape of
the bug: gate fired, no human approval, tool invoked anyway, publish refuses.

The lesson generalises past Mastra. If your approval story is "the framework
pauses the tool", then your approval story is "the framework has no bugs". A gate
worth having checks for evidence that a person decided, and it holds when the
layer beneath it does the wrong thing.

## Two smaller things

**A tool's own `requireApproval` silently outranks the policy function.**

If you set `requireApproval: true` on the tool *and* pass a
`requireToolApproval` function, the function still runs, the predicates still
evaluate, the log still fills up — and none of it decides anything. The tool
flag wins. The newest, most expressive primitive is overridden by the oldest,
crudest one, quietly, with no warning. So the *absence* of one line in
[`publish-campaign.ts`](src/mastra/tools/publish-campaign.ts) is load-bearing,
and there is a comment there explaining why, because a future contributor
"tightening security" by adding `requireApproval: true` would in fact disable
the entire policy.

There is a sharper version of the same trap. The function form is unavailable on
durable and stored agents — a function cannot be serialized — and the documented
fallback is to require approval for **every** tool call. So porting this to a
durable agent does not break loudly; it degrades a discriminating policy into
"gate everything", which is the failure mode the whole project exists to avoid.

**`requireToolApproval` has no channel for a reason.** It returns
`boolean | Promise<boolean>`, so a policy that wants to explain itself has to
log as a side effect. The primitive that exists to make approval expressive
gives the decision nowhere to say why.

(And `npm create mastra@latest` rejects `.` as a project name, so a greenfield
directory has to be scaffolded into a subdirectory and moved up.)

## Running it

```bash
npm install
echo "ANTHROPIC_API_KEY=sk-ant-..." > .env
npm run dev          # Studio at http://localhost:4111
```

In Studio, open the **greenlight** workflow and run it with something like:

```json
{
  "product": "Nori — a magnesium sleep drink, 12oz can, sold DTC",
  "brief": "Nori's voice is calm and specific. We talk about rest, never about disorders. We make no medical or efficacy claims of any kind. We never name competitors. No urgency, no countdowns, no shame. Our audience is people who are tired, not people who are broken.",
  "constraints": ["No sleep statistics", "No before/after framing"],
  "budgetUsd": 1200,
  "days": 14
}
```

The run reaches `publish` and **suspends**. The suspend payload shows the tool
call, the arguments, the predicates that fired, and the full policy log. Resume
with:

```json
{ "approved": false, "reason": "The hook implies a guaranteed outcome. Say what the ritual is, not what it will do." }
```

The publisher revises the concept and comes back to the gate. Resume again with
`{ "approved": true }` and it publishes.

```bash
npm test          # 46 tests — policy, fail-closed, brand rules, the one door
node --env-file=.env scripts/repro-decline.ts   # the Mastra decline bug, in isolation
npm run typecheck
```

The publish is simulated. No ad platform is contacted — Greenlight is about the
gate, not the delivery.

## Configuration

| variable | default | meaning |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | — | required |
| `GREENLIGHT_SPEND_THRESHOLD_USD` | `500` | above this, publishing always needs a human |
| `GREENLIGHT_BRAND_RULES` | `./brand-rules.json` | path to the rules file |
| `GREENLIGHT_POLICY_LOG` | verbose | set to `silent` to stop logging decisions to stdout |
| `TURSO_DATABASE_URL` | `file:./greenlight.db` | storage for suspended runs |

Built and verified against `@mastra/core` 1.55.0, `@mastra/libsql` 1.18.0,
`mastra` CLI 1.21.0, Node 24.15.0.

[`brand-rules.json`](brand-rules.json) is editable without a rebuild. Phrases
match case-insensitively; regex patterns do not (a shouting rule like
`[A-Z]{6,}` is meaningless under `/i`).

## Deploying

```bash
npx mastra auth login          # interactive
npx mastra server deploy
```

Storage matters here. Suspending a tool call writes a snapshot and resuming
reads it back, so a file-backed database on ephemeral infrastructure will lose
approvals across a cold start — set `TURSO_DATABASE_URL` to a real Turso
database, or deploy to Mastra Cloud.

## Scope

No database, no auth, no UI — Studio is the interface. No image or video
generation, no real ad-platform integration, no persistence beyond what suspend
and resume require.

Everything I assumed, and everywhere I think the spec is wrong, is written down
in [ASSUMPTIONS.md](ASSUMPTIONS.md) — including the one change I made beyond the
spec, and why the thesis fails without it.

## Layout

```
brand-rules.json                     the rules, editable without a build
src/mastra/
  schemas.ts                         Concept, Verdict, PolicyDecision, …
  policy/
    approval-policy.ts               ← the centre of the project
    config.ts                        thresholds, keywords, side-effect registry
    policy-log.ts                    the decision log
    human-approvals.ts               the ledger of actual human decisions
    brand-rules.ts                   pure-function rule checker
  tools/
    publish-campaign.ts              the one door
    check-brand-rules.ts             allowlisted
    estimate-spend.ts                ungated, not allowlisted
    draft-asset.ts                   ungated
  agents/                            concepter, brand-reviewer, publisher
  workflows/greenlight-workflow.ts   the chain, and the suspend/resume loop
scripts/
  repro-decline.ts                   the Mastra decline bug, minimal
  prove-gate.sh                      end-to-end suspend / reject / approve
tests/                               46 tests
```
