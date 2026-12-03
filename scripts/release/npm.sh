#!/usr/bin/env sh
# Releases the npm package in the current directory: see publish.mjs.
set -eu

name="$(node -p 'require("./package.json").name')"
version="$(node -p 'require("./package.json").version')"

if [ -n "$(npm view "$name@$version" version --prefer-online 2>/dev/null)" ]; then
  echo "$name@$version is already on npm."
  exit 0
fi

if [ -n "${RELEASE_DRY_RUN:-}" ]; then
  echo "Would publish $name@$version to npm under $RELEASE_CHANNEL."
else
  # npm can answer the check above from a stale read just after a publish, so a
  # rerun may try a version that is already out. npm refuses that publish; treat
  # its refusal as the version being on npm.
  log="$(mktemp)"
  status="$(mktemp)"
  { pnpm publish --no-git-checks --access public --tag "$RELEASE_CHANNEL" 2>&1; echo $? > "$status"; } | tee "$log"
  if [ "$(cat "$status")" != 0 ]; then
    if grep -q "cannot publish over the previously published versions" "$log"; then
      echo "$name@$version is already on npm."
      exit 0
    fi
    exit 1
  fi
fi
printf 'npm/%s@%s\n' "$name" "$version" > "$RELEASE_TAG_FILE"
