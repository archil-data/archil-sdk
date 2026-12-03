# archil-sdk

The JS SDK (`packages/disk`) and the Python SDK (`python`) are kept up to date
and at parity with each other: the same features, options, defaults, and
errors. A change to either goes into both, in the same PR, with one changeset
naming both packages.

Each SDK also has what fits its language:

- The JS package ships the `archil`, `disk`, and `sandbox` CLIs, Node port
  forwarding and desktop tunnels in `disk/tunnel`, `toJSON()` on its objects,
  and `Disk.mount()` through the native client.
- Agent tools come from the `@archildata/*` integration packages in JS and are
  built into the Python SDK (`agent_tools()`, with OpenAI Agents and LangChain
  adapters).
- The Python SDK is sync and async (`.aio`), its clients are context managers
  with `close()`, and its request timeout defaults to 30 seconds; JS requests
  have no timeout unless `timeout` is set.
- The Python SDK keeps the deprecated `Disk.refresh()` and
  `Disk.wait_until_ready()` until they're removed.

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
