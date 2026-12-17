# @archildata/ai-sdk-harness

## 0.0.11

### Patch Changes

- Updated dependencies [c148d4a]
  - disk@1.22.0
  - @archildata/ai-sdk@0.0.40

## 0.0.10

### Patch Changes

- Updated dependencies [a63adbb]
  - disk@1.21.1
  - @archildata/ai-sdk@0.0.39

## 0.0.9

### Patch Changes

- Updated dependencies [ebf7202]
- Updated dependencies [172ceea]
  - disk@1.21.0
  - @archildata/ai-sdk@0.0.38

## 0.0.8

### Patch Changes

- Updated dependencies [76a8fde]
- Updated dependencies [a21d17f]
  - disk@1.20.0
  - @archildata/ai-sdk@0.0.37

## 0.0.7

### Patch Changes

- Updated dependencies [19b45aa]
- Updated dependencies [c945640]
  - disk@1.19.2
  - @archildata/ai-sdk@0.0.36

## 0.0.6

### Patch Changes

- Updated dependencies [2f8f905]
- Updated dependencies [8159bd3]
  - disk@1.19.1
  - @archildata/ai-sdk@0.0.35

## 0.0.5

### Patch Changes

- Updated dependencies [81947fe]
  - disk@1.19.0
  - @archildata/ai-sdk@0.0.34

## 0.0.4

### Patch Changes

- Updated dependencies [b472fcd]
  - disk@1.18.1
  - @archildata/ai-sdk@0.0.33

## 0.0.3

### Patch Changes

- Updated dependencies [a8e4f57]
- Updated dependencies [a8e4f57]
  - disk@1.18.0
  - @archildata/ai-sdk@0.0.32

## 0.0.2

### Patch Changes

- 1a202b9: Each package's README is now a short guide to install, credentials, and a working example, with links to the full documentation at docs.archil.com. The `createArchilNetworkSandboxSession` example in `@archildata/ai-sdk-harness` passes the session to `agent.createSession({ sandboxSession })`.
- Updated dependencies [1a202b9]
- Updated dependencies [056d841]
  - disk@1.17.0
  - @archildata/ai-sdk@0.0.31

## 0.0.1

### Patch Changes

- b22c833: Archil sandboxes for the AI SDK. `@archildata/ai-sdk` adds `createArchilSandboxSession`, which gives tools an Archil sandbox through `experimental_sandbox`. The new `@archildata/ai-sdk-harness` package creates and resumes Archil sandboxes for `HarnessAgent`, with private port endpoints, egress policy, credential injection outside the sandbox, and templates.
  
  `@archildata/ai-sdk` is now ESM-only, like the `ai` package it extends: the CommonJS build and its `require` export are removed, so load it with `import`.
  
  `@archildata/eve`: `spawn({ stdin: true })` now rejects before starting the command, as the AI SDK sandbox contract requires of sessions without writable stdin, and the session type-checks against current `ai` releases.
- Updated dependencies [b22c833]
  - @archildata/ai-sdk@0.0.30
