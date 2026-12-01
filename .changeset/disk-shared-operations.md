---
"disk": minor
---

Control-plane calls come from the same list as the Python SDK's, with the same retry policy for each:

- Sandbox create, start, resume and fork keep retrying while the region has no capacity or rate-limits (429, or 503 `no_capacity` / `runtime_retryable`), honoring `Retry-After` and logging a warning once a minute, for up to `maxThrottleWait` seconds before throwing. The new `maxThrottleWait` option falls back to `ARCHIL_MAX_THROTTLE_WAIT`, then 10. A fork that paused a running source does not wait, so the source is not left paused.
- `disk.share()` is typed against the API.
