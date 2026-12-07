---
"disk": patch
"@archildata/python": patch
---

Sandbox process output keeps up with fast writers. Each process now accepts up to 8 MiB of unread output instead of the protocol's initial 256 KiB, so output from a sandbox far from the client is no longer held to 256 KiB per round trip. In Python, collecting a process's output no longer slows down as it grows: collecting 100 MB takes tens of milliseconds, where it took over a minute.
