---
"disk": patch
---

Sandbox process handling moved into a core shared line for line with the Python SDK. A process that fails on output it cannot represent now detaches once rather than twice, and a lost connection reports `connection_closed: Process connection closed before exit` without an `Error:` prefix in the message.
