---
"@archildata/python": minor
---

Add `archil.git` on the `Archil` client (`Archil(region=..., git_endpoint=...).git`, or `ARCHIL_GIT_URL`), a preview of git hosting on Archil disks in your own account: repos with the read API, scoped tokens with `git_env`/`credentials` helpers, webhook signature verification (`archil.git.verify_webhook`) and `set_shard_count`. Enable git hosting in the Archil console and pass the endpoint it shows; without one, `archil.git` calls raise `ArchilGitError` with code `not_configured` before any request.
