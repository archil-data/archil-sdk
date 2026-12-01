---
"disk": minor
"archil": minor
---

Remove the `--api-key` / `-k` flags from the disk, sandbox, and archil CLIs so API keys are no longer accepted in process arguments. Use `ARCHIL_API_KEY`, `archil login`, or a saved profile instead. Existing profile creation and login behavior is unchanged.
