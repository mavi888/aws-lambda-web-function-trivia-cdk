#!/usr/bin/env bash
#
# deploy.sh — deploy the ServerlessQ Lambda Web Functions with the CDK app.
#
#   scripts/deploy.sh               # home endpoints: api and web, then the exact web origin
#   scripts/deploy.sh multi-region  # publish the home revisions on the global endpoints
#
# Prerequisite: the supporting stack is deployed (`scripts/cdk.sh deploy
# serverlessq[-<env>]`). Every CDK call goes through scripts/cdk.sh, which
# packages the function code into infra/cdk/build first.
#
# Home deploy: CloudFormation cannot express "api needs the web origin, web needs
# the api URL" in one pass, so the functions stack is deployed twice. Pass 1 runs
# without WEB_ORIGIN (browser access closed) unless the stack already carries one
# or the caller sets it. Pass 2 sets WEB_ORIGIN to the deployed web endpoint,
# which creates only a new api revision. A caller-supplied WEB_ORIGIN skips
# pass 2. A smoke test then calls GET /api/health unless ENDPOINT_RATE_LIMIT=0.
#
# Multi-region deploy: needs REPLICA_REGIONS. Reads ApiRevisionId and
# WebRevisionId from the functions stack and passes them to the multi-region
# stack, so the global endpoints serve exactly the revisions that home serves.
#
# Env overrides (read by the CDK app, validated at synth):
#   TRIVIA_ENV_NAME selects the stacks and resource names
#   PRIMARY_REGION, REPLICA_REGIONS, TABLE_PREFIX, ENABLE_TTL
#   WEB_ORIGIN     CORS allowlist for the api (comma-separated)
#   ENDPOINT_RATE_LIMIT endpoint-wide requests/second limit (default 100); one of
#                       0, 100–1000 in 100-RPS steps, or 2000–10000 in 1000-RPS steps
#   ENDPOINT_MAX_ENVIRONMENTS endpoint environment cap per region (default 10; 2–10000)
#   LOG_RETENTION_DAYS CloudWatch Logs retention for function groups (default 14)
#   API_BASE_URL   optional api origin published via /config.json; defaults to
#                  the deployed API endpoint
#   REVISION_ID    revision label surfaced by /api/health; default git short sha
#   EARLY_REVEAL   optional early-reveal flag passed to the functions
#   MULTI_REGION_ENDPOINT_NAME global endpoint name (default global)
#   TRIVIA_SKIP_PACKAGE=1 reuse the existing infra/cdk/build output
#
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/environment.sh"

log() { printf '\033[1;93m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

USAGE="Usage: scripts/deploy.sh [multi-region]"
MODE=home
case "${1:-}" in
  "") ;;
  multi-region) MODE=multi ;;
  *) die "Unknown argument '$1'. $USAGE (the api and web arguments were removed: the CDK app replaces only the revisions that changed)" ;;
esac
[[ "$#" -le 1 ]] || die "Too many arguments. $USAGE"

trivia_select_environment "$ROOT_DIR"
command -v jq >/dev/null 2>&1 || die "jq is required to parse stack outputs"
if [[ "$MODE" == multi ]]; then
  [[ -n "${REPLICA_REGIONS:-}" ]] || die "multi-region requires REPLICA_REGIONS, for example REPLICA_REGIONS=us-west-2,eu-west-1"
fi

# Supporting stack outputs give the primary region and prove the stack exists.
INFRA_OUT="$("$TRIVIA_INFRA_OUTPUTS")" || die "Reading stack outputs failed"
[[ "$INFRA_OUT" != "{}" ]] ||
  die "Stack '$TRIVIA_STACK_NAME' has no outputs. Run 'scripts/cdk.sh deploy $TRIVIA_STACK_NAME' first."
trivia_load_outputs "$INFRA_OUT"
REGION="$(jq -r '.primary_region.value' <<<"$INFRA_OUT")"
[[ -n "$REGION" && "$REGION" != "null" ]] || die "Stack output 'primary_region' is missing"

# Print one functions-stack output, or nothing when the stack or output is absent.
FUNCTIONS_JSON=""
load_functions_stack() {
  local error_file
  error_file="$(mktemp)"
  if ! FUNCTIONS_JSON="$(aws cloudformation describe-stacks \
      --stack-name "$TRIVIA_FUNCTIONS_STACK_NAME" --region "$REGION" --output json 2>"$error_file")"; then
    if grep -q "does not exist" "$error_file"; then
      FUNCTIONS_JSON=""
    else
      cat "$error_file" >&2
      rm -f "$error_file"
      die "Unable to read stack $TRIVIA_FUNCTIONS_STACK_NAME"
    fi
  fi
  rm -f "$error_file"
}
functions_output() {
  [[ -n "$FUNCTIONS_JSON" ]] || return 0
  jq -r --arg key "$1" '.Stacks[0].Outputs[]? | select(.OutputKey == $key) | .OutputValue' <<<"$FUNCTIONS_JSON"
}

if [[ "$MODE" == multi ]]; then
  load_functions_stack
  API_REVISION="$(functions_output ApiRevisionId)"
  WEB_REVISION="$(functions_output WebRevisionId)"
  [[ -n "$API_REVISION" && -n "$WEB_REVISION" ]] ||
    die "Stack $TRIVIA_FUNCTIONS_STACK_NAME has no revision outputs. Run scripts/deploy.sh first."
  STACKS=()
  IFS=',' read -r -a REPLICAS <<<"$REPLICA_REGIONS"
  for replica in "${REPLICAS[@]}"; do
    [[ -n "$replica" ]] && STACKS+=("$TRIVIA_RESOURCE_PREFIX-logs-$replica")
  done
  STACKS+=("$TRIVIA_MULTI_STACK_NAME")
  log "Publishing revisions $API_REVISION (api) and $WEB_REVISION (web) on $TRIVIA_MULTI_STACK_NAME"
  # --exclusively keeps this deploy from touching the functions stack: it would
  # otherwise be re-synthesized from this shell's settings and could create new
  # revisions. The multi-region stack builds its function ARNs from names, so it
  # needs no function code.
  TRIVIA_SKIP_PACKAGE=1 TRIVIA_CODE_PLACEHOLDER=1 "$ROOT_DIR/scripts/cdk.sh" deploy --exclusively \
    --require-approval never "${STACKS[@]}" \
    --parameters "$TRIVIA_MULTI_STACK_NAME:ApiRevisionId=$API_REVISION" \
    --parameters "$TRIVIA_MULTI_STACK_NAME:WebRevisionId=$WEB_REVISION"
  exit 0
fi

# ── Home endpoints ───────────────────────────────────────────────────────────
deploy_functions() {
  local origin="$1"
  if [[ -n "$origin" ]]; then
    WEB_ORIGIN="$origin" "$ROOT_DIR/scripts/cdk.sh" deploy --exclusively \
      --require-approval never "$TRIVIA_FUNCTIONS_STACK_NAME"
  else
    env -u WEB_ORIGIN "$ROOT_DIR/scripts/cdk.sh" deploy --exclusively \
      --require-approval never "$TRIVIA_FUNCTIONS_STACK_NAME"
  fi
}

load_functions_stack
EXPLICIT_ORIGIN="${WEB_ORIGIN:-}"
FIRST_ORIGIN="$EXPLICIT_ORIGIN"
# A stack that already allows an origin keeps it during pass 1, so a code update
# does not close and reopen browser access with two extra api revisions.
[[ -n "$FIRST_ORIGIN" ]] || FIRST_ORIGIN="$(functions_output ApiWebOrigin)"

log "Deploying $TRIVIA_FUNCTIONS_STACK_NAME (origin: ${FIRST_ORIGIN:-closed})"
deploy_functions "$FIRST_ORIGIN"
load_functions_stack
WEB_URL="$(functions_output WebEndpointUrl)"
API_URL="$(functions_output ApiEndpointUrl)"
[[ -n "$WEB_URL" && -n "$API_URL" ]] || die "Stack $TRIVIA_FUNCTIONS_STACK_NAME has no endpoint outputs after deployment"

if [[ -n "$EXPLICIT_ORIGIN" ]]; then
  log "WEB_ORIGIN is set; skipping the exact-origin pass"
elif [[ "$(functions_output ApiWebOrigin)" == "$WEB_URL" ]]; then
  log "The api already allows $WEB_URL"
else
  log "Allowing $WEB_URL on the api"
  deploy_functions "$WEB_URL"
  load_functions_stack
fi

log "Web → $WEB_URL"
log "Api → $API_URL"
if [[ "${ENDPOINT_RATE_LIMIT:-100}" == 0 ]]; then
  log "Endpoint rate is 0; HTTP smoke skipped"
else
  log "Smoke: GET /api/health"
  curl -fsS "$API_URL/api/health"
  echo
fi
