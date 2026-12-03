---
"disk": minor
"@archildata/ai-sdk": patch
"@archildata/ai-sdk-harness": patch
"@archildata/eve": patch
"@archildata/python": minor
---

Extract shared sandbox lifecycle, file, process, egress policy, and Standard Webhooks helpers into `disk/internal/sandbox` (and `archil._internal.sandbox` in Python), and migrate `@archildata/ai-sdk`, `@archildata/ai-sdk-harness`, and `@archildata/eve` onto them.
