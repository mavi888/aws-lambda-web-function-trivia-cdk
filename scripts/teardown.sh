#!/usr/bin/env bash
#
# teardown.sh — destroy the whole ServerlessQ environment, in the order AWS
# actually requires. Counterpart to deploy.sh and scripts/cdk.sh.
#
#   scripts/teardown.sh              # prompts for confirmation
#   scripts/teardown.sh --yes        # no prompt (CI / scripted rebuilds)
#   scripts/teardown.sh --dry-run    # print what WOULD be destroyed, touch nothing
#
# Order matters:
#
#   1. The Web Functions are managed by CloudFormation stacks, so they go first,
#      before the data plane they use: the multi-region stack, the replica log
#      stacks, then the functions stack. Nothing keeps serving traffic while its
#      tables disappear underneath it.
#   2. Log groups the Lambda service created itself (per-revision subgroups) are
#      not owned by any stack, so they outlive the stacks and are removed here.
#
# Everything is idempotent: each step skips what is already gone, so this is safe
# to re-run against a half-torn-down environment.
#
# Env overrides:
#   TRIVIA_ENV_NAME   selects the environment to destroy
#   REGION            defaults to the stack's primary region, else AWS_REGION
#   REPLICA_REGIONS   also look for replica log stacks in these regions
#   API_FUNCTION      defaults to serverlessq-api
#   WEB_FUNCTION      defaults to serverlessq-web
#
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/environment.sh"
trivia_select_environment "$ROOT_DIR"
ASSUME_YES=0
DRY_RUN=0

log() { printf '\033[1;93m▶ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }
skip() { printf '\033[0;90m· %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    --yes | -y) ASSUME_YES=1 ;;
    --dry-run | -n) DRY_RUN=1 ;;
    *) die "Unknown argument '$arg' (expected: --yes | --dry-run)" ;;
  esac
done

command -v jq >/dev/null 2>&1 || die "jq is required"

# ── Resolve targets ──────────────────────────────────────────────────────────
# Read from the stack when it still exists. After a previous teardown there are
# no outputs to read, so every value falls back to the same naming convention the
# CDK app uses — that is what keeps a re-run able to finish a job it started.
INFRA_OUT="$("$TRIVIA_INFRA_OUTPUTS")" || die "Cannot read this environment's stack outputs"
stack_out() { jq -r --arg k "$1" '.[$k].value // empty' <<<"$INFRA_OUT"; }
if jq -e 'length > 0' <<<"$INFRA_OUT" >/dev/null; then
  trivia_load_outputs "$INFRA_OUT"
else
  # A deleted stack has no outputs. Restrict reruns to
  # this environment's known names rather than falling back to the shared ones.
  TRIVIA_API_NAME="$TRIVIA_RESOURCE_PREFIX-api"
  TRIVIA_WEB_NAME="$TRIVIA_RESOURCE_PREFIX-web"
  if [[ -n "${TRIVIA_ENV_NAME:-}" && -n "${TABLE_PREFIX+x}" && "$TABLE_PREFIX" != "$TRIVIA_ENV_NAME-" ]]; then
    die "TABLE_PREFIX differs from the selected environment. Unset TABLE_PREFIX and retry."
  fi
  TABLE_PREFIX="${TABLE_PREFIX:-${TRIVIA_ENV_NAME:+$TRIVIA_ENV_NAME-}}"
fi
API_FUNCTION="${API_FUNCTION:-$TRIVIA_API_NAME}"
WEB_FUNCTION="${WEB_FUNCTION:-$TRIVIA_WEB_NAME}"
trivia_check_function "$API_FUNCTION" "$TRIVIA_API_NAME"
trivia_check_function "$WEB_FUNCTION" "$TRIVIA_WEB_NAME"
FUNCTIONS=("$WEB_FUNCTION" "$API_FUNCTION")
FUNCTION_NAMES="$(printf '%s\n' "${FUNCTIONS[@]}" | sort -u | awk 'BEGIN {s=""} {printf "%s%s", s, $0; s=", "} END {printf "\n"}')"
TABLE_NAMES="$(stack_out table_names)"
if [[ -z "$TABLE_NAMES" ]]; then
  TABLE_NAMES="$(jq -n --arg prefix "$TABLE_PREFIX" \
    '["question-sets", "questions", "games", "participants", "answers", "scores"]
     | map($prefix + "serverlessq-" + .)')"
fi

REGION="${REGION:-$(stack_out primary_region)}"
REGION="${REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-}}}"
[[ -n "$REGION" ]] || die "Cannot determine the region — set REGION=<region>"
STACK_REGION="$(stack_out primary_region)"
if [[ -n "$STACK_REGION" && "$REGION" != "$STACK_REGION" ]]; then
  die "REGION differs from this environment's region"
fi
SERVING_REGIONS=()
while IFS= read -r serving_region; do
  [[ -n "$serving_region" ]] && SERVING_REGIONS+=("$serving_region")
done < <(jq -r '.regions.value[]? // empty' <<<"$INFRA_OUT")
if [[ "${#SERVING_REGIONS[@]}" -eq 0 ]]; then
  SERVING_REGIONS=("$REGION")
fi
IFS=',' read -r -a EXTRA_REGIONS <<<"${REPLICA_REGIONS:-}"
for extra_region in ${EXTRA_REGIONS[@]+"${EXTRA_REGIONS[@]}"}; do
  [[ -n "$extra_region" ]] && SERVING_REGIONS+=("$extra_region")
done
if ! printf '%s\n' "${SERVING_REGIONS[@]}" | grep -Fxq "$REGION"; then
  SERVING_REGIONS+=("$REGION")
fi

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text --region "$REGION")" ||
  die "Unable to resolve the AWS account — check your credentials"
STACK_ROLE="$(stack_out api_execution_role_arn)"
if [[ -n "$STACK_ROLE" && "$(cut -d: -f5 <<<"$STACK_ROLE")" != "$ACCOUNT_ID" ]]; then
  die "AWS credentials do not match this environment's account"
fi

CODE_BUCKET="$(stack_out code_bucket)"
if [[ -z "$CODE_BUCKET" ]]; then
  CODE_BUCKET="$TRIVIA_RESOURCE_PREFIX-web-code-$ACCOUNT_ID-$REGION"
  if [[ "${#CODE_BUCKET}" -gt 63 ]]; then
    CODE_BUCKET="$TRIVIA_RESOURCE_PREFIX-$ACCOUNT_ID-$REGION"
  fi
fi
COGNITO_USER_POOL_ID="$(stack_out cognito_user_pool_id)"
# Count the stack's resources; a stack that does not exist has none.
STACK_ERROR_FILE="$(mktemp)"
trap 'rm -f "$STACK_ERROR_FILE"' EXIT
if STACK_RESOURCES="$(aws cloudformation list-stack-resources --stack-name "$TRIVIA_STACK_NAME" \
  --region "$REGION" --query 'length(StackResourceSummaries)' --output text </dev/null 2>"$STACK_ERROR_FILE")"; then
  :
elif grep -q "does not exist" "$STACK_ERROR_FILE"; then
  STACK_RESOURCES=0
else
  cat "$STACK_ERROR_FILE" >&2
  die "Cannot read this environment's stack resources"
fi

cat <<SUMMARY

  Account          $ACCOUNT_ID
  Environment      ${TRIVIA_ENV_NAME:-default (original deployment)}
  Region           $REGION
  Web Functions    $FUNCTION_NAMES (stacks $TRIVIA_FUNCTIONS_STACK_NAME, $TRIVIA_MULTI_STACK_NAME, replica log stacks)
  Stack            $TRIVIA_STACK_NAME: $STACK_RESOURCES resource(s) — tables, IAM, S3, Cognito
  Code bucket      $CODE_BUCKET  (all object versions)
  Cognito pool     ${COGNITO_USER_POOL_ID:-managed by the stack}  (users and groups)
  Log groups       Exact groups, .local companions, and subgroups for the functions above

  This destroys this environment's question pool, games, and public endpoints.
  New URLs are generated on the next deploy.

SUMMARY

if [[ "$DRY_RUN" -eq 1 ]]; then
  log "Dry run — nothing was touched."
  exit 0
fi

if [[ "$ASSUME_YES" -ne 1 ]]; then
  # A typed word, not y/N: this is unrecoverable, so a stray keystroke must not
  # be enough to trigger it.
  read -r -p "Type 'destroy' to proceed: " reply
  [[ "$reply" == "destroy" ]] || die "Aborted — nothing was destroyed."
fi
CLEANUP_DIR="$(mktemp -d)"
trap 'rm -rf "$CLEANUP_DIR" "$STACK_ERROR_FILE"' EXIT

# ── 1. Web Function stacks ───────────────────────────────────────────────
# Skips any stack that does not exist, so a re-run finishes a partial teardown.
stack_exists() { # stack name, region
  local error_file
  error_file="$(mktemp)"
  if aws cloudformation describe-stacks --stack-name "$1" --region "$2" \
      </dev/null >/dev/null 2>"$error_file"; then
    rm -f "$error_file"
    return 0
  fi
  if grep -q "does not exist" "$error_file"; then
    rm -f "$error_file"
    return 1
  fi
  cat "$error_file" >&2
  rm -f "$error_file"
  die "Cannot inspect stack $1 in $2"
}
delete_stack() { # stack name, region
  if stack_exists "$1" "$2"; then
    log "Deleting stack $1 in $2"
    aws cloudformation delete-stack --stack-name "$1" --region "$2" </dev/null
    aws cloudformation wait stack-delete-complete --stack-name "$1" --region "$2" </dev/null ||
      die "Stack deletion did not complete — inspect 'aws cloudformation describe-stack-events --stack-name $1 --region $2', then re-run"
  else
    skip "Stack $1 already gone"
  fi
}
WEB_STACKS=("$TRIVIA_MULTI_STACK_NAME:$REGION")
while IFS= read -r LOG_STACK_REGION; do
  [[ -n "$LOG_STACK_REGION" && "$LOG_STACK_REGION" != "$REGION" ]] &&
    WEB_STACKS+=("$TRIVIA_RESOURCE_PREFIX-logs-$LOG_STACK_REGION:$LOG_STACK_REGION")
done < <(printf '%s\n' "${SERVING_REGIONS[@]}" | sort -u)
WEB_STACKS+=("$TRIVIA_FUNCTIONS_STACK_NAME:$REGION")
for WEB_STACK in "${WEB_STACKS[@]}"; do
  delete_stack "${WEB_STACK%%:*}" "${WEB_STACK#*:}"
done

# ── 2. Log groups (service-created, never stack-owned) ───────────────────
# Clean these before the stack disappears. If a regional cleanup fails, the
# retained stack outputs preserve the complete serving-region list for a safe retry.
# Every aws call in this section redirects stdin from /dev/null. The CLI reads
# stdin, and a command that does so inside a loop swallows the rest of the script
# — the loop body silently stops after the call and the remaining log groups are
# never deleted. Cheap to prevent, very easy to misread as "nothing to delete".
matching_log_groups() {
  local prefix="$1"
  local include_base="$2"
  jq -r --arg prefix "$prefix" --argjson include_base "$include_base" '
    .logGroups[]?.logGroupName
    | select(
        (. == ($prefix + ".local")) or
        startswith($prefix + ".local/") or
        ($include_base and (. == $prefix or startswith($prefix + "/")))
      )
  '
}

LOG_GROUP_COUNT=0
while IFS= read -r LOG_REGION; do
  [[ -n "$LOG_REGION" ]] || continue
  INCLUDE_BASE=false
  [[ "$LOG_REGION" == "$REGION" ]] && INCLUDE_BASE=true
  while IFS= read -r FN; do
    PREFIX="/aws/lambda/web/$FN"
    FOUND="$(aws logs describe-log-groups --log-group-name-prefix "$PREFIX" \
      --region "$LOG_REGION" --output json </dev/null 2>/dev/null)" ||
      die "Unable to inspect log groups for $FN in $LOG_REGION"
    MATCHES="$(matching_log_groups "$PREFIX" "$INCLUDE_BASE" <<<"$FOUND")"
    [[ -n "$MATCHES" ]] || continue
    while IFS= read -r GROUP; do
      [[ -n "$GROUP" ]] || continue
      log "Deleting log group $GROUP in $LOG_REGION"
      aws logs delete-log-group --log-group-name "$GROUP" \
        --region "$LOG_REGION" </dev/null
      LOG_GROUP_COUNT=$((LOG_GROUP_COUNT + 1))
    done <<<"$MATCHES"
  done < <(printf '%s\n' "${FUNCTIONS[@]}" | sort -u)
done < <(printf '%s\n' "${SERVING_REGIONS[@]}" | sort -u)
if [[ "$LOG_GROUP_COUNT" -eq 0 ]]; then
  skip "No exact function log groups found in the configured serving regions"
fi

LOG_LEFTOVERS=0
while IFS= read -r LOG_REGION; do
  [[ -n "$LOG_REGION" ]] || continue
  INCLUDE_BASE=false
  [[ "$LOG_REGION" == "$REGION" ]] && INCLUDE_BASE=true
  while IFS= read -r FN; do
    PREFIX="/aws/lambda/web/$FN"
    FOUND="$(aws logs describe-log-groups --log-group-name-prefix "$PREFIX" \
      --region "$LOG_REGION" --output json </dev/null 2>/dev/null)" ||
      die "Unable to verify log groups for $FN in $LOG_REGION"
    while IFS= read -r GROUP; do
      [[ -n "$GROUP" ]] || continue
      warn "STILL PRESENT: log group $GROUP in $LOG_REGION"
      LOG_LEFTOVERS=$((LOG_LEFTOVERS + 1))
    done < <(matching_log_groups "$PREFIX" "$INCLUDE_BASE" <<<"$FOUND")
  done < <(printf '%s\n' "${FUNCTIONS[@]}" | sort -u)
done < <(printf '%s\n' "${SERVING_REGIONS[@]}" | sort -u)
[[ "$LOG_LEFTOVERS" -eq 0 ]] ||
  die "$LOG_LEFTOVERS log group(s) survived — the stack was retained for a safe retry"

# ── 3. Code bucket contents ──────────────────────────────────────────────────
# CloudFormation cannot delete a non-empty bucket, and versioning keeps every
# ZIP ever uploaded. Purge all object versions and delete markers, in batches of
# at most 1000 (the DeleteObjects limit), before the stack goes.
purge_bucket() {
  local kind batch
  for kind in Versions DeleteMarkers; do
    while :; do
      aws s3api list-object-versions --bucket "$CODE_BUCKET" --region "$REGION" \
        --max-items 1000 --output json \
        --query "{Objects: ($kind[].{Key:Key,VersionId:VersionId} || \`[]\`)}" \
        </dev/null >"$CLEANUP_DIR/batch.json"
      batch="$(jq '.Objects | length' "$CLEANUP_DIR/batch.json")"
      [[ "$batch" -gt 0 ]] || break
      aws s3api delete-objects --bucket "$CODE_BUCKET" --region "$REGION" \
        --delete "file://$CLEANUP_DIR/batch.json" </dev/null >/dev/null
    done
  done
}
if aws s3api head-bucket --bucket "$CODE_BUCKET" --region "$REGION" </dev/null >/dev/null 2>&1; then
  log "Purging all object versions from $CODE_BUCKET"
  purge_bucket
else
  skip "Code bucket $CODE_BUCKET already gone"
fi

# ── 4. CloudFormation stack ──────────────────────────────────────────────────
if [[ "$STACK_RESOURCES" -gt 0 ]]; then
  log "Deleting stack $TRIVIA_STACK_NAME ($STACK_RESOURCES resources)"
  aws cloudformation delete-stack --stack-name "$TRIVIA_STACK_NAME" --region "$REGION" </dev/null
  aws cloudformation wait stack-delete-complete --stack-name "$TRIVIA_STACK_NAME" --region "$REGION" </dev/null ||
    die "Stack deletion did not complete — inspect 'aws cloudformation describe-stack-events --stack-name $TRIVIA_STACK_NAME --region $REGION', then re-run"
else
  skip "Stack $TRIVIA_STACK_NAME is already gone"
fi
# A bucket can outlive its stack, for example after a stack deleted outside
# these scripts with the bucket retained. It is already empty at this point.
if aws s3api head-bucket --bucket "$CODE_BUCKET" --region "$REGION" </dev/null >/dev/null 2>&1; then
  warn "Bucket $CODE_BUCKET outlived the stack — deleting it"
  aws s3api delete-bucket --bucket "$CODE_BUCKET" --region "$REGION" </dev/null
fi

# ── 5. Verify ────────────────────────────────────────────────────────────────
log "Verifying nothing is left"
LEFTOVERS=0
check() { # label, command...
  local label="$1"
  shift
  if "$@" </dev/null >/dev/null 2>&1; then
    warn "STILL PRESENT: $label"
    LEFTOVERS=$((LEFTOVERS + 1))
  fi
}
for WEB_STACK in "${WEB_STACKS[@]}"; do
  check "stack ${WEB_STACK%%:*}" aws cloudformation describe-stacks \
    --stack-name "${WEB_STACK%%:*}" --region "${WEB_STACK#*:}"
done

check "bucket $CODE_BUCKET" aws s3api head-bucket --bucket "$CODE_BUCKET" --region "$REGION"
if [[ -n "$COGNITO_USER_POOL_ID" ]]; then
  check "Cognito pool $COGNITO_USER_POOL_ID" aws cognito-idp describe-user-pool --user-pool-id "$COGNITO_USER_POOL_ID" --region "$REGION"
fi

while IFS= read -r TABLE; do
  check "DynamoDB table $TABLE" aws dynamodb describe-table --table-name "$TABLE" --region "$REGION"
done < <(jq -r '.[]' <<<"$TABLE_NAMES")

[[ "$LEFTOVERS" -eq 0 ]] || die "$LEFTOVERS resource(s) survived — re-run, or inspect the warnings above"

log "Teardown complete. Rebuild with:"
cat <<'NEXT'

  scripts/cdk.sh deploy serverlessq[-<env>]
  scripts/seed.sh
  scripts/deploy.sh

NEXT
