---
"disk": minor
---

Add `archil.git` to the `Archil` client: git hosting on Archil disks in your own account (`import { Archil } from "disk"`). Enable git hosting in the Archil console and pass the endpoint it shows as `new Archil({ git: { endpoint } })` (or set `ARCHIL_GIT_URL`); without one, `archil.git` calls throw `ArchilGitError` with code `not_configured` before any request. `archil.git.repos`, `archil.git.tokens` (with `gitEnv` and `credentials` helpers), `archil.git.webhook` and `archil.git.setShardCount` cover repos, scoped tokens, push webhooks and sharding, and `disk/webhooks` verifies webhook signatures. `ArchilGitError` is an `ArchilError`. The `archil` alias gets all of this from `disk`, and `archil/webhooks` mirrors `disk/webhooks`.
