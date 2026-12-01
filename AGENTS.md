# archil-sdk

The JS SDK (`packages/disk`) and the Python SDK (`python`) are kept up to date
and at parity with each other: the same features, options, defaults, and
errors. A change to either goes into both, in the same PR, with one changeset
naming both packages.

The public docs at docs.archil.com describe every feature and package Archil
supports: what each one does and how to use it. A change that adds a feature
or package, or changes how one is used, needs a matching docs change made
alongside it.

`spec/README.md` explains the code they share:

- Control-plane calls and their retry policy: `spec/operations.json`, then
  `pnpm generate:spec`.
- Retry decisions: `http-core.ts` and `_http_core.py`, line for line.
- The sandbox process protocol: `process-core.ts` and `_process_core.py`, line
  for line.

This repository is public. Don't reveal anything about Archil's internal
codebase or services anywhere on GitHub: code, comments, commit messages, PR
titles and descriptions, review replies, or issues. That includes private repo
names and links, internal file paths, function and struct names, service
internals, hostnames, and incidents. Describe behavior through the public API
instead.
