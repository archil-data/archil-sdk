---
"disk": minor
"@archildata/python": minor
---

Support disks with ACLs. Create a disk with an initial `acl`, and manage its entries with `disk.listAclEntries()`, `getAclEntry()`, `createAclEntry()`, `replaceAclEntry()` and `deleteAclEntry()` (`list_acl_entries()` and so on in Python). Give API keys and disk credentials ACL tags with `authTags` (`auth_tags`), and replace them with `tokens.setAuthTags()` and `disk.setUserAuthTags()`. Exec and sandbox mounts take `authTags` to mount a disk with tags other than the API key's own. The CLI adds `disk acl`, `disk create --acl`, `disk exec --auth-tags`, `api-keys create --auth-tags` and `api-keys set-auth-tags`.
