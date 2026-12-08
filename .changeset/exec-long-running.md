---
"disk": patch
"@archildata/python": patch
---

`disk.exec()`, `disks.exec()` and `archil.exec()` now wait for a command that is still running when the exec request's own wait runs out. Before, they returned a result with no exit code or output. They now follow the exec through `GET /api/exec/{execId}` until it ends. A command that times out, is cancelled or can't run raises `ArchilApiError` with code `EXEC_FAILED`, and so does one still running six minutes after the hand-off.
