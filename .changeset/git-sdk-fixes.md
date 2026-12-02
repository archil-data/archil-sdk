---
"disk": patch
"@archildata/python": patch
---

`archil.git` fixes. `repoMount` (Python `repo_mount`) and `RepoMountSpec` are removed: a fork's disk is the source's, so a mount showed the wrong repo, and sandbox mounts can't name a branch yet; clone a repo with a token instead. `Repo` exposes `diskBranch` (`disk_branch`) for forks. GETs and `tokens.mint` retry up to 3 attempts while the git service wakes from a pause (a dropped connection, 502, 503 or 504), honoring `Retry-After`. A commit is resent only when the server says nothing was applied, and `create`, `fork`, `delete` and `webhook.set` never are. Error codes are normalized across routes to one documented set, listed in the README.
