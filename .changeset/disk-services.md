---
"disk": minor
"@archildata/python": minor
---

Run [serverless networked applications](https://docs.archil.com/disks/services) on your disk with `disk.services`. Services pause automatically after a period of inactivity and wake on the next connection. You pay for compute only while a service is active. Disk storage is billed separately.

Start with a preset template such as `disk.services.postgres("db")` or bring your own image. Template methods return a handle with typed settings, generated credentials, and methods to update or delete the service.
