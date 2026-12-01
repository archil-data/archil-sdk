---
"archil": minor
---

Add `archil.git`: git hosting on Archil disks in your own account, as part of the `Archil` client. `archil.git.enable()` installs or upgrades archil-git with the client's own credentials and sandboxes. `archil.git.repos`, `archil.git.tokens` (with `gitEnv` and `credentials` helpers) and `archil.git.webhook` cover repos, scoped tokens and push webhooks, and `archil/webhooks` verifies webhook signatures. Nothing else to install: `@archildata/git` is an internal dependency. Every other export is still `disk`'s.
