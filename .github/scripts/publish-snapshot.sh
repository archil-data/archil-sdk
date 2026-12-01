#!/usr/bin/env bash
# Publishes every package with unreleased changesets as a prerelease under the
# npm `next` tag, versioned like 1.16.0-next.20261201194134. Nothing is
# committed: the version bump exists only in this job's checkout.
set -euo pipefail

pnpm changeset version --snapshot next
if [ -z "$(git status --porcelain -- '*package.json')" ]; then
  echo "No unreleased changesets; nothing to publish."
  exit 0
fi
pnpm build
pnpm changeset publish --tag next --no-git-tag
