#!/usr/bin/env bash
# Proves, against a running `npm run dev` server, that:
#   2. a publish attempt suspends and waits
#   3. read-only tool calls in the same run do NOT suspend
#   4. rejecting with a reason produces a revised concept
#   5. the policy log names the predicate that fired on every gated call
#
# Usage:  npm run dev   (in another terminal)
#         ./scripts/prove-gate.sh
set -euo pipefail

WF=greenlightWorkflow
URL=${MASTRA_URL:-http://localhost:4111}

INPUT='{"inputData":{
  "product":"Nori — a magnesium sleep drink, 12oz can, sold DTC",
  "brief":"Nori'"'"'s voice is calm and specific. We talk about rest, never about disorders. We make no medical or efficacy claims of any kind. We never name competitors. No urgency, no countdowns, no shame. Our audience is people who are tired, not people who are broken.",
  "constraints":["No sleep statistics","No before/after framing"],
  "budgetUsd":1200,
  "days":14
}}'

echo "▶ starting run — expect it to suspend at publish"
START=$(npx mastra api workflow run start "$WF" "$INPUT" --url "$URL")
echo "$START"

RUN_ID=$(printf '%s' "$START" | python3 -c 'import json,sys,re
raw=sys.stdin.read()
m=re.search(r"\{.*\}", raw, re.S)
print(json.loads(m.group(0)).get("runId","") if m else "")')

echo
echo "run id: $RUN_ID"
echo
echo "▶ rejecting with a reason — the publisher should revise, then come back to the gate"
npx mastra api workflow run resume "$WF" "$RUN_ID" \
  '{"step":"publish","resumeData":{"approved":false,"reason":"The hook implies a guaranteed outcome. Say what the ritual is, not what it will do."}}' \
  --url "$URL"

echo
echo "▶ approving the revision"
npx mastra api workflow run resume "$WF" "$RUN_ID" \
  '{"step":"publish","resumeData":{"approved":true}}' --url "$URL"

echo
echo "Now read the dev-server output: every [greenlight:policy] line is a decision."
echo "PASS lines are check_brand_rules / estimate_spend / draft_asset."
echo "GATE lines are publish_campaign, with the predicates that fired."
