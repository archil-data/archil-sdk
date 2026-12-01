---
"@archildata/python": minor
---

Add `archil.git` on the `Archil` client (`Archil(region=...).git`), a preview of git hosting on Archil disks in your own account: repos with the read API, scoped tokens with `git_env`/`credentials` helpers, and webhook signature verification (`archil.git.verify_webhook`). It shares the client's key, region and sandboxes, and finds the account's archil-git front only after the front proves it holds the same API key. `Archil(git_endpoint=...)` skips that lookup.
