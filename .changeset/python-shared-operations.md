---
"@archildata/python": minor
---

Control-plane calls come from the same list as the JS SDK's, with the same retry policy for each. Reads and other calls that are safe to repeat (getting and listing disks, delegations, allowed IPs and tokens) are retried on timeouts and 429/5xx responses, and creations and deletes are retried when the connection never opened. Before, most disk and token calls were not retried.
