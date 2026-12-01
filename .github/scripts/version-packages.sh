#!/usr/bin/env bash
# Versions every package from its changesets, then lets packages whose own
# manifest also carries the version (pyproject.toml, for instance) copy it
# there. Arguments go to `changeset version`: `--snapshot next` versions
# prereleases.
set -euo pipefail

pnpm changeset version "$@"
pnpm -r --if-present run version:sync
