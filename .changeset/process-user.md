---
"disk": minor
"@archildata/python": minor
---

Run sandbox processes as a user other than root. `sandbox.run()` and `sandbox.exec()` take `user` (`name`, `uid`, `name:group` or `uid:gid`, looked up in the sandbox image), and `sandbox run` takes `--user`. Without `user`, a process runs as the image's `USER`, or root when the image sets none; pass `user: "root"` to run as root.
