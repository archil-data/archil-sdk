# archil-sdk

The JS SDK (`packages/disk`) and the Python SDK (`python`) are kept up to date
and at parity with each other: the same features, options, defaults, and
errors. A change to either goes into both, in the same PR, with one changeset
naming both packages.

`spec/README.md` explains the code they share:

- Control-plane calls and their retry policy: `spec/operations.json`, then
  `pnpm generate:spec`.
- Retry decisions: `http-core.ts` and `_http_core.py`, line for line.
- The sandbox process protocol: `process-core.ts` and `_process_core.py`, line
  for line.
