# @archildata/ai-sdk-harness

## 0.0.1

### Patch Changes

- b22c833: Archil sandboxes for the AI SDK. `@archildata/ai-sdk` adds `createArchilSandboxSession`, which gives tools an Archil sandbox through `experimental_sandbox`. The new `@archildata/ai-sdk-harness` package creates and resumes Archil sandboxes for `HarnessAgent`, with private port endpoints, egress policy, credential injection outside the sandbox, and templates.
  
  `@archildata/ai-sdk` is now ESM-only, like the `ai` package it extends: the CommonJS build and its `require` export are removed, so load it with `import`.
  
  `@archildata/eve`: `spawn({ stdin: true })` now rejects before starting the command, as the AI SDK sandbox contract requires of sessions without writable stdin, and the session type-checks against current `ai` releases.
- Updated dependencies [b22c833]
  - @archildata/ai-sdk@0.0.30
