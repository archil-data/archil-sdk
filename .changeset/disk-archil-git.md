---
"disk": minor
---

Add `archil.git` to the `Archil` client: git hosting on Archil disks in your own account (`import { Archil } from "disk"`). `archil.git.enable()` installs archil-git with the client's own credentials and sandboxes, or upgrades it to the release this SDK was tested with; there is no version to pick. `archil.git.repos`, `archil.git.tokens` (with `gitEnv` and `credentials` helpers) and `archil.git.webhook` cover repos, scoped tokens and push webhooks, and `disk/webhooks` verifies webhook signatures. `ArchilGitError` is an `ArchilError`. The `archil` alias gets all of this from `disk`, and `archil/webhooks` mirrors `disk/webhooks`.
