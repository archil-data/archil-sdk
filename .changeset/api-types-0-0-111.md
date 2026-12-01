---
"disk": patch
"@archildata/python": patch
---

Both SDKs move to api-types 0.0.111, whose request types leave fields the server defaults optional (such as `timeoutSeconds` on `ExecRequest` and the tuning fields on `GrepDiskRequest`), and whose `SandboxMount` response type marks `read_only` and `conditional` optional, as the API omits them when false.
