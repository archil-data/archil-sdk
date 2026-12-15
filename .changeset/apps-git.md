---
"disk": minor
"@archildata/git": minor
"@archildata/python": minor
---

The Git preview now uses one Git app instance per private repository. Remove the Git endpoint option and use the instance ID as the repository ID. Existing repositories need to be copied to a new remote. Tokens now cover exactly one repo. Git apps start on main and do not support forks, LFS, push webhook registration or shard settings.
