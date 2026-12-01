---
"@archildata/python": minor
---

Add `archil.git`, a preview client for archil-git (git hosting on Archil disks in your own account): repos with the read API, scoped tokens with `git_env`/`credentials` helpers, webhook signature verification, and endpoint discovery through the sandboxes API, which verifies the front holds the same API key before sending it anything. `Archil().git` returns one that shares the client's key and region.
