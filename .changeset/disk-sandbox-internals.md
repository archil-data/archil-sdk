---
"disk": minor
"@archildata/ai-sdk": patch
"@archildata/ai-sdk-harness": patch
"@archildata/eve": patch
"@archildata/python": minor
---

Add `stat`, `list`, streaming `read`, `readText` (`read_text`), streaming `write`, `delete`, and `mkdir` filesystem operations to `sandbox.files` in TypeScript and Python, extract shared sandbox lifecycle, process, egress policy, and Standard Webhooks helpers into `disk/internal/sandbox` (and `archil._internal.sandbox`), and migrate `@archildata/ai-sdk`, `@archildata/ai-sdk-harness`, and `@archildata/eve` onto them.
