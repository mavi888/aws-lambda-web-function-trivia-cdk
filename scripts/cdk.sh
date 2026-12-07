#!/usr/bin/env bash
# Run the AWS CDK app in the environment selected by TRIVIA_ENV_NAME.
#   export TRIVIA_ENV_NAME=demo1
#   scripts/cdk.sh deploy serverlessq-demo1            # supporting stack only
#   scripts/cdk.sh synth --all                         # packages the code first
#   scripts/cdk.sh diff
# synth, diff and deploy run scripts/package-functions.sh first, so the CDK app
# can publish the function code. Skip it with TRIVIA_SKIP_PACKAGE=1. When the
# explicit stack arguments name only the supporting stack, no code is needed and
# the app receives TRIVIA_CODE_PLACEHOLDER=1 instead. This script never deploys
# on its own; it only passes the arguments you give it to the CDK CLI.
# Settings (all optional): PRIMARY_REGION, REPLICA_REGIONS, TABLE_PREFIX,
# ENABLE_TTL. See infra/cdk/bin/app.ts.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT_DIR/scripts/environment.sh"
trivia_select_environment "$ROOT_DIR"

case "${1:-}" in
  synth|synthesize|diff|deploy)
    # Collect the positional stack names, skipping options and their values.
    STACK_ARGS=()
    SKIP_VALUE=0
    for ARG in "${@:2}"; do
      if [[ "$SKIP_VALUE" -eq 1 ]]; then
        SKIP_VALUE=0
      elif [[ "$ARG" == --all ]]; then
        STACK_ARGS+=("$ARG")
      elif [[ "$ARG" =~ ^(-o|--output|-c|--context|--parameters|--profile|--require-approval|--outputs-file|-O|--role-arn|-r|--toolkit-stack-name|--concurrency|--progress|--method|-m|--build-exclude)$ ]]; then
        SKIP_VALUE=1
      elif [[ "$ARG" != -* ]]; then
        STACK_ARGS+=("$ARG")
      fi
    done
    SUPPORTING_ONLY=0
    if [[ "${#STACK_ARGS[@]}" -gt 0 ]]; then
      SUPPORTING_ONLY=1
      for ARG in "${STACK_ARGS[@]}"; do
        [[ "$ARG" == "$TRIVIA_STACK_NAME" ]] || SUPPORTING_ONLY=0
      done
    fi
    if [[ "$SUPPORTING_ONLY" -eq 1 ]]; then
      export TRIVIA_CODE_PLACEHOLDER=1
    elif [[ "${TRIVIA_SKIP_PACKAGE:-}" != 1 ]]; then
      "$ROOT_DIR/scripts/package-functions.sh" all
    fi
    ;;
esac

cd "$TRIVIA_CDK_DIR"
# The CDK app reads the account from CDK_DEFAULT_ACCOUNT, which the CDK CLI
# sets from the active credentials.
exec npx --no-install cdk "$@"
