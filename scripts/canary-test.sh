#!/usr/bin/env bash
#
# canary-test.sh — try a canary on the API home endpoint of a named environment.
#
#   scripts/canary-test.sh all        # baseline, canary, check (the full experiment)
#   scripts/canary-test.sh baseline   # deploy revision v1 at 100%
#   scripts/canary-test.sh canary     # deploy v2 at CANARY_WEIGHT%, previous revision stays at the rest
#   scripts/canary-test.sh check      # call /api/health REQUESTS times and count revisions
#   scripts/canary-test.sh promote    # deploy v2 again without canary: 100% to the newest revision
#   scripts/canary-test.sh status     # show endpoint URL and revision ids
#
# The canary changes only the REVISION_ID label, which is an environment variable of the
# revision, so no code edit is needed. The stable revision is read from the ApiRevisionId
# output of the functions stack, so run `canary` once per baseline: a second `canary`
# would take the first canary revision as the stable one.
#
# Requires TRIVIA_ENV_NAME, or CANARY_ALLOW_DEFAULT=1 for the default environment (it creates
# new revisions and changes traffic weights there), AWS credentials, jq, curl,
# and the supporting stack (`scripts/cdk.sh deploy serverlessq-<env>`) already deployed.
#
# Env overrides:
#   CANARY_WEIGHT   percent for the new revision, 1-99 (default 10)
#   REQUESTS        calls made by `check` (default 100)
#   V1_LABEL, V2_LABEL   REVISION_ID labels (defaults v1, v2)
#
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/environment.sh"
log() { printf '\033[1;93m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
USAGE="Usage: scripts/canary-test.sh all|baseline|canary|check|promote|status"
CMD="${1:-}"
[[ -n "$CMD" && "$#" -eq 1 ]] || die "$USAGE"
case "$CMD" in all | baseline | canary | check | promote | status) ;; *) die "Unknown command '$CMD'. $USAGE" ;; esac
if [[ -z "${TRIVIA_ENV_NAME:-}" && "${CANARY_ALLOW_DEFAULT:-}" != "1" ]]; then
  die "Set TRIVIA_ENV_NAME, or CANARY_ALLOW_DEFAULT=1 to run on the default environment (stacks serverlessq, serverlessq-functions)."
fi
command -v jq >/dev/null 2>&1 || die "jq is required"
command -v curl >/dev/null 2>&1 || die "curl is required"
trivia_select_environment "$ROOT_DIR"
CANARY_WEIGHT="${CANARY_WEIGHT:-10}"
REQUESTS="${REQUESTS:-100}"
V1_LABEL="${V1_LABEL:-v1}"
V2_LABEL="${V2_LABEL:-v2}"
[[ "$CANARY_WEIGHT" =~ ^[0-9]+$ && "$CANARY_WEIGHT" -ge 1 && "$CANARY_WEIGHT" -le 99 ]] ||
  die "CANARY_WEIGHT must be an integer from 1 to 99"
[[ "$REQUESTS" =~ ^[0-9]+$ && "$REQUESTS" -ge 1 ]] || die "REQUESTS must be a positive integer"
INFRA_OUT="$("$TRIVIA_INFRA_OUTPUTS")" || die "Reading stack outputs failed"
[[ "$INFRA_OUT" != "{}" ]] ||
  die "Stack '$TRIVIA_STACK_NAME' has no outputs. Run 'scripts/cdk.sh deploy $TRIVIA_STACK_NAME' first."
REGION="$(jq -r '.primary_region.value' <<<"$INFRA_OUT")"
[[ -n "$REGION" && "$REGION" != "null" ]] || die "Stack output 'primary_region' is missing"
functions_output() {
  aws cloudformation describe-stacks --stack-name "$TRIVIA_FUNCTIONS_STACK_NAME" --region "$REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text 2>/dev/null |
    sed 's/^None$//'
}
baseline() {
  log "Baseline: revision label $V1_LABEL at 100% on $TRIVIA_FUNCTIONS_STACK_NAME"
  env -u CANARY_WEIGHT -u CANARY_API_STABLE_REVISION_ID -u CANARY_WEB_STABLE_REVISION_ID \
    REVISION_ID="$V1_LABEL" "$ROOT_DIR/scripts/deploy.sh"
}
canary() {
  local stable
  stable="$(functions_output ApiRevisionId)"
  [[ -n "$stable" ]] || die "No ApiRevisionId on $TRIVIA_FUNCTIONS_STACK_NAME. Run '$0 baseline' first."
  # The service rejects two weights on the same revision ID, which is what happens when this
  # deploy creates no new revision. Check the deployed template before deploying.
  local template
  template="$(aws cloudformation get-template --stack-name "$TRIVIA_FUNCTIONS_STACK_NAME" --region "$REGION" \
    --query TemplateBody --output json)"
  local weights label
  weights="$(jq -r '[.Resources | to_entries[] | select(.key | startswith("ApiEndpoint")) | .value.Properties.RevisionWeights | length] | first // 1' <<<"$template")"
  [[ "$weights" -le 1 ]] ||
    die "A canary is already active on $TRIVIA_FUNCTIONS_STACK_NAME. Run '$0 promote' (or deploy the previous code) first."
  label="$(jq -r '[.Resources | to_entries[] | select(.key | startswith("ApiRevision")) | .value.Properties.ServiceConfig.EnvironmentVariables.REVISION_ID] | first // ""' <<<"$template")"
  [[ "$label" != "$V2_LABEL" ]] ||
    die "The deployed API revision already has REVISION_ID=$V2_LABEL, so this deploy would create no new revision. Use another label, for example V2_LABEL=${V2_LABEL}b, or change the code."
  log "Canary: $V2_LABEL at ${CANARY_WEIGHT}%, stable revision $stable at $((100 - CANARY_WEIGHT))%"
  CANARY_WEIGHT="$CANARY_WEIGHT" CANARY_API_STABLE_REVISION_ID="$stable" \
    REVISION_ID="$V2_LABEL" "$ROOT_DIR/scripts/deploy.sh"
}
check() {
  local url
  url="$(functions_output ApiEndpointUrl)"
  [[ -n "$url" ]] || die "No ApiEndpointUrl on $TRIVIA_FUNCTIONS_STACK_NAME. Deploy first."
  log "Calling $url/api/health $REQUESTS times"
  local i
  for ((i = 0; i < REQUESTS; i++)); do
    curl -fsS --max-time 20 "$url/api/health" | jq -r '.revision' || echo "request-failed"
  done | sort | uniq -c | sort -rn
  echo "Expected about $CANARY_WEIGHT% $V2_LABEL and $((100 - CANARY_WEIGHT))% $V1_LABEL while the canary is active."
}
promote() {
  log "Promote: $V2_LABEL at 100% (no canary variables)"
  env -u CANARY_WEIGHT -u CANARY_API_STABLE_REVISION_ID -u CANARY_WEB_STABLE_REVISION_ID \
    REVISION_ID="$V2_LABEL" "$ROOT_DIR/scripts/deploy.sh"
}
status() {
  echo "stack:       $TRIVIA_FUNCTIONS_STACK_NAME ($REGION)"
  echo "api url:     $(functions_output ApiEndpointUrl)"
  echo "api revision: $(functions_output ApiRevisionId)"
  echo "web revision: $(functions_output WebRevisionId)"
}
case "$CMD" in
  all) baseline; canary; check; log "Done. Run '$0 promote' to send 100% to $V2_LABEL, or '$0 status' to inspect." ;;
  baseline) baseline ;;
  canary) canary ;;
  check) check ;;
  promote) promote ;;
  status) status ;;
esac
