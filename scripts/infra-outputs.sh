#!/usr/bin/env bash
# Print the selected environment's CloudFormation stack outputs as JSON of the
# form {"snake_case_name": {"value": ...}}, which is what deploy.sh, seed.sh,
# teardown.sh and per-region-ddb.sh consume. Lists and maps are decoded from
# their JSON-string output values.
#
# Prints {} when the stack does not exist or has no outputs (never deployed, or
# already torn down), so teardown.sh can finish a job it started. Any other
# failure is an error.
#
# Region lookup: PRIMARY_REGION, REGION, AWS_REGION, AWS_DEFAULT_REGION, the AWS
# CLI configuration, then us-east-1 (the stack default).
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/environment.sh"
trivia_select_environment "$ROOT_DIR"
STACK_REGION="${PRIMARY_REGION:-${REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-}}}}"
if [[ -z "$STACK_REGION" ]]; then
  STACK_REGION="$(aws configure get region 2>/dev/null || true)"
fi
STACK_REGION="${STACK_REGION:-us-east-1}"
ERROR_FILE="$(mktemp)"
trap 'rm -f "$ERROR_FILE"' EXIT
if ! STACK_JSON="$(aws cloudformation describe-stacks --stack-name "$TRIVIA_STACK_NAME" \
  --region "$STACK_REGION" --output json 2>"$ERROR_FILE")"; then
  if grep -q "does not exist" "$ERROR_FILE"; then
    echo '{}'
    exit 0
  fi
  cat "$ERROR_FILE" >&2
  exit 1
fi
jq '
  def snake: gsub("(?<a>[a-z0-9])(?<b>[A-Z])"; "\(.a)_\(.b)") | ascii_downcase;
  # Lists and maps travel as JSON strings because stack outputs are strings.
  def decode: if (.key == "regions" or .key == "table_names") then .value |= fromjson else . end;
  (.Stacks[0].Outputs // []) as $outputs
  | if ($outputs | length) == 0 then {}
    else
      # CloudFormation rejects empty output values, so the default environment
      # omits environment_name; report it as the empty string.
      ({environment_name: ""}
        + ($outputs | map({key: (.OutputKey | snake), value: .OutputValue} | decode) | from_entries))
      | with_entries(.value |= {value: .})
    end
' <<<"$STACK_JSON"
