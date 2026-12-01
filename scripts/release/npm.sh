#!/usr/bin/env sh
# Releases the npm package in the current directory: see publish.mjs.
set -eu

name="$(node -p 'require("./package.json").name')"
version="$(node -p 'require("./package.json").version')"

if [ -n "$(npm view "$name@$version" version 2>/dev/null)" ]; then
  echo "$name@$version is already on npm."
  exit 0
fi

if [ -n "${RELEASE_DRY_RUN:-}" ]; then
  echo "Would publish $name@$version to npm under $RELEASE_CHANNEL."
else
  pnpm publish --no-git-checks --access public --tag "$RELEASE_CHANNEL"
fi
printf 'npm/%s@%s\n' "$name" "$version" > "$RELEASE_TAG_FILE"
