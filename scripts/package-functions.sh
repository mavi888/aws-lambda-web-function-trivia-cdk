#!/usr/bin/env bash
#
# package-functions.sh — build and stage the Lambda Web Function code that the
# CDK app uploads. Nothing is zipped, uploaded, or deployed here.
#
#   scripts/package-functions.sh        # api and web
#   scripts/package-functions.sh api    # only infra/cdk/build/api
#   scripts/package-functions.sh web    # only infra/cdk/build/web
#
# Output: infra/cdk/build/<function>, recreated on every run. CDK zips the
# directory and publishes it to the code bucket during `scripts/cdk.sh deploy`.
set -euo pipefail

TARGET="${1:-all}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/infra/cdk/build"

log() { printf '\033[1;93m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

case "$TARGET" in
  all) FUNCTIONS=(api web) ;;
  api|web) FUNCTIONS=("$TARGET") ;;
  *) die "Unknown function '$TARGET' (expected: api | web | all)" ;;
esac

# The API runs its TypeScript directly on Node 24. Shared needs compiled output.
log "Building @serverlessq/shared"
npm --prefix "$ROOT_DIR" --workspace @serverlessq/shared run build ||
  die "Shared build failed; nothing was packaged"

package_function() {
  local function_name="$1"
  local pkg_dir="$ROOT_DIR/packages/$function_name"
  local stage="$BUILD_DIR/$function_name"

  if [[ "$function_name" == "web" ]]; then
    log "Building web SPA (Vite)"
    npm --prefix "$ROOT_DIR/packages/web" run build ||
      die "Web build failed; nothing was packaged"
  fi

  log "Staging $function_name into $stage"
  rm -rf "$stage"
  mkdir -p "$stage"

  # index.js plus every sibling runtime module it may import (the web host
  # imports ./security-headers.js). Tests stay out of the package.
  local module
  for module in "$pkg_dir"/*.js; do
    [[ "$module" == *.test.js ]] && continue
    cp "$module" "$stage/"
  done
  [[ -f "$stage/index.js" ]] || die "$pkg_dir/index.js is missing"
  cp "$ROOT_DIR/deploy/locks/$function_name/package.json" \
     "$ROOT_DIR/deploy/locks/$function_name/package-lock.json" "$stage/"
  # The api loads ./src/*.ts at runtime (Node 24 type-stripping). The web host
  # serves the pre-bundled SPA from dist/, so its TSX sources stay out.
  if grep -q './src/' "$pkg_dir/index.js"; then
    cp -R "$pkg_dir/src" "$stage/"
  fi
  [[ -d "$pkg_dir/public" ]] && cp -R "$pkg_dir/public" "$stage/"
  [[ -d "$pkg_dir/dist" ]] && cp -R "$pkg_dir/dist" "$stage/"   # web: built SPA assets

  # The AWS SDK's public @aws/lambda-invoke-store dependency must resolve from
  # npmjs even when a developer's user-level .npmrc routes @aws to CodeArtifact.
  printf 'registry=https://registry.npmjs.org/\n@aws:registry=https://registry.npmjs.org/\n' > "$stage/.npmrc"

  log "Installing production dependencies for $function_name"
  ( cd "$stage" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null ) ||
    die "Locked installation failed for $function_name"

  # npm ci replaces node_modules. Add shared only after the locked external
  # dependencies are installed; the API lock includes shared's runtime deps.
  if [[ "$function_name" == "api" ]]; then
    log "Copying built @serverlessq/shared"
    mkdir -p "$stage/node_modules/@serverlessq/shared"
    cp "$ROOT_DIR/packages/shared/package.json" "$stage/node_modules/@serverlessq/shared/"
    cp -R "$ROOT_DIR/packages/shared/dist" "$stage/node_modules/@serverlessq/shared/"
  fi

  # Keep tests, source maps and local environment files out of the package.
  find "$stage" \( -name '*.test.*' -o -name '*.map' -o -name '.env' \) -type f -delete
}

mkdir -p "$BUILD_DIR"
for function_name in "${FUNCTIONS[@]}"; do
  package_function "$function_name"
done
log "Packaged ${FUNCTIONS[*]} → $BUILD_DIR"
