---
"disk": patch
---

Sandbox process handling moved into a core shared line for line with the Python SDK. A process that fails on output it cannot represent now detaches once rather than twice, and a lost connection reports `connection_closed: Process connection closed before exit` without an `Error:` prefix in the message.

`@archildata/api-types` moves to the release the Python SDK pins. With it, `disk.lastMountedAt` is the latest recorded time a client mounted the disk or refreshed its mount, and `disk.lastAccessed` is deprecated, since the API no longer returns it. `disk info` shows "last mounted" in place of "last accessed".
