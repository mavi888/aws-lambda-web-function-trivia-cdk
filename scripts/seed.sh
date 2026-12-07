#!/usr/bin/env bash
# Seed the tables belonging to TRIVIA_ENV_NAME using the stack outputs.
#
# Optionally bootstrap an administrator in the same step:
#   ADMIN_EMAIL=you@example.com scripts/seed.sh
# creates that user in the stack's Cognito pool (if absent) and adds it to the
# `admins` group. Cognito emails a temporary password; no password passes
# through this script. Re-running is safe.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/environment.sh"
trivia_select_environment "$ROOT_DIR"
INFRA_OUT="$("$TRIVIA_INFRA_OUTPUTS")"
trivia_load_outputs "$INFRA_OUT"
export DDB_REGION="$(trivia_output "$INFRA_OUT" ddb_region)"
ROLE_ARN="$(trivia_output "$INFRA_OUT" api_execution_role_arn)"
[[ -n "$DDB_REGION" && -n "$ROLE_ARN" ]] || {
  echo "✗ Stack outputs are missing. Run scripts/cdk.sh deploy first." >&2
  exit 1
}
trivia_check_account "$ROLE_ARN"

ADMIN_EMAIL="${ADMIN_EMAIL:-}"
if [[ -n "$ADMIN_EMAIL" ]]; then
  # Validate before seeding so a typo does not leave a half-finished run.
  [[ "$ADMIN_EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] || {
    echo "✗ ADMIN_EMAIL is not an email address: $ADMIN_EMAIL" >&2
    exit 1
  }
  COGNITO_REGION="$(trivia_output "$INFRA_OUT" cognito_region)"
  COGNITO_USER_POOL_ID="$(trivia_output "$INFRA_OUT" cognito_user_pool_id)"
  [[ -n "$COGNITO_REGION" && -n "$COGNITO_USER_POOL_ID" ]] || {
    echo "✗ Cognito stack outputs are missing. Run scripts/cdk.sh deploy first." >&2
    exit 1
  }
fi

export SERVERLESSQ_TABLE_PREFIX="$TABLE_PREFIX"
npm --prefix "$ROOT_DIR" run seed

[[ -n "$ADMIN_EMAIL" ]] || exit 0
ERROR_FILE="$(mktemp)"
trap 'rm -f "$ERROR_FILE"' EXIT
if aws cognito-idp admin-get-user --user-pool-id "$COGNITO_USER_POOL_ID" \
  --username "$ADMIN_EMAIL" --region "$COGNITO_REGION" >/dev/null 2>"$ERROR_FILE"; then
  echo "· Administrator $ADMIN_EMAIL already exists"
elif grep -q "UserNotFoundException" "$ERROR_FILE"; then
  echo "▶ Creating administrator $ADMIN_EMAIL (Cognito emails a temporary password)"
  aws cognito-idp admin-create-user --user-pool-id "$COGNITO_USER_POOL_ID" \
    --username "$ADMIN_EMAIL" \
    --user-attributes Name=email,Value="$ADMIN_EMAIL" Name=email_verified,Value=true \
    --desired-delivery-mediums EMAIL \
    --region "$COGNITO_REGION" >/dev/null
else
  cat "$ERROR_FILE" >&2
  echo "✗ Unable to look up administrator $ADMIN_EMAIL" >&2
  exit 1
fi
# Adding an existing member is a no-op, so this also repairs a user created
# earlier without the group.
aws cognito-idp admin-add-user-to-group --user-pool-id "$COGNITO_USER_POOL_ID" \
  --username "$ADMIN_EMAIL" --group-name admins --region "$COGNITO_REGION"
echo "▶ $ADMIN_EMAIL is in the admins group"
