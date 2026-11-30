---
"disk": minor
"@archildata/python": minor
---

`exec` (JS `archil.exec`, `disk.exec`, `disks.exec`; Python `Archil.exec`, `Disk.exec`) waits for a command that is still running after the control plane's 4.5-minute request window: the control plane hands it off as an `execId`, which the SDK polls until the command ends. A handed-off command that times out, is cancelled, or can't run throws `ExecFailedError`. `timeoutSeconds` (Python `timeout_seconds`) sets how long the command may run (default 300, at most 86400). Python exec requests no longer give up at the client's 30-second request timeout.
