---
"disk": patch
"@archildata/python": patch
---

`archil.git` fixes. `repoMount` (Python `repo_mount`) refuses a fork with `ArchilGitError` code `unsupported` instead of mounting the source repo's data, and `Repo` exposes `diskBranch` (`disk_branch`). Python's `repo_mount` now returns a `SandboxMountSpec` that `sandboxes.create` accepts. GETs and `tokens.mint` retry up to 3 attempts while the git service wakes from a pause (a dropped connection, 502, 503 or 504), honoring `Retry-After`. A commit is resent only when the server says nothing was applied, and `create`, `fork`, `delete` and `webhook.set` never are. Error codes are normalized across routes to one documented set, listed in the README.
