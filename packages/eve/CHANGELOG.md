# @archildata/eve

## 0.0.40

### Patch Changes

- Updated dependencies [c148d4a]
  - disk@1.22.0

## 0.0.39

### Patch Changes

- Updated dependencies [a63adbb]
  - disk@1.21.1

## 0.0.38

### Patch Changes

- Updated dependencies [ebf7202]
- Updated dependencies [172ceea]
  - disk@1.21.0

## 0.0.37

### Patch Changes

- Updated dependencies [76a8fde]
- Updated dependencies [a21d17f]
  - disk@1.20.0

## 0.0.36

### Patch Changes

- Updated dependencies [19b45aa]
- Updated dependencies [c945640]
  - disk@1.19.2

## 0.0.35

### Patch Changes

- Updated dependencies [2f8f905]
- Updated dependencies [8159bd3]
  - disk@1.19.1

## 0.0.34

### Patch Changes

- Updated dependencies [81947fe]
  - disk@1.19.0

## 0.0.33

### Patch Changes

- Updated dependencies [b472fcd]
  - disk@1.18.1

## 0.0.32

### Patch Changes

- Updated dependencies [a8e4f57]
- Updated dependencies [a8e4f57]
  - disk@1.18.0

## 0.0.31

### Patch Changes

- c4c744b: `@archildata/eve` now supports eve 1.x (`eve@^1.0.0`) and no longer loads with eve 0.x. Install it with `npm install eve@1 disk @archildata/eve`.
  
  The sandbox is now an eve sandbox provider that runs each eve session in its own Archil sandbox, forked from a template sandbox that `eve build` prepares. `archilBackend({ disk })` is replaced by `ArchilSandbox.environment({ ... })`, opened with `defineSandbox(() => environment.open())`. It takes any `sandboxes.create()` setting, such as `baseImage` or `vcpuCount`, plus `client`, a `namespace` for sandbox names, and eve's `prepare` option for customizing the template. eve pauses a session's sandbox when the session goes idle and deletes it when the session ends.
  
  `createDiskTools` reuses eve's default tool names (`bash`, `read_file`, `write_file`, `glob`, `grep`), and eve 1.x keeps a built-in tool over a dynamic one with the same name, so set `defaultTools: false` in `agent/agent.ts`.
- 1a202b9: Each package's README is now a short guide to install, credentials, and a working example, with links to the full documentation at docs.archil.com. The `createArchilNetworkSandboxSession` example in `@archildata/ai-sdk-harness` passes the session to `agent.createSession({ sandboxSession })`.
- Updated dependencies [1a202b9]
- Updated dependencies [056d841]
  - disk@1.17.0

## 0.0.30

### Patch Changes

- b22c833: Archil sandboxes for the AI SDK. `@archildata/ai-sdk` adds `createArchilSandboxSession`, which gives tools an Archil sandbox through `experimental_sandbox`. The new `@archildata/ai-sdk-harness` package creates and resumes Archil sandboxes for `HarnessAgent`, with private port endpoints, egress policy, credential injection outside the sandbox, and templates.
  
  `@archildata/ai-sdk` is now ESM-only, like the `ai` package it extends: the CommonJS build and its `require` export are removed, so load it with `import`.
  
  `@archildata/eve`: `spawn({ stdin: true })` now rejects before starting the command, as the AI SDK sandbox contract requires of sessions without writable stdin, and the session type-checks against current `ai` releases.

## 0.0.29

### Patch Changes

- Updated dependencies [276acbf]
- Updated dependencies [83a5af3]
- Updated dependencies [83a5af3]
- Updated dependencies [dc0c275]
- Updated dependencies [b707a80]
  - disk@1.16.0

## 0.0.28

### Patch Changes

- Updated dependencies [ef0aa63]
- Updated dependencies [6321093]
  - disk@1.15.1

## 0.0.27

### Patch Changes

- Updated dependencies [5ff2d85]
  - disk@1.15.0

## 0.0.26

### Patch Changes

- Updated dependencies [3c02ca5]
- Updated dependencies [e7e73bf]
  - disk@1.14.0

## 0.0.25

### Patch Changes

- Updated dependencies [e8dc843]
- Updated dependencies [af464f1]
- Updated dependencies [3dd5c8f]
  - disk@1.13.0

## 0.0.24

### Patch Changes

- Updated dependencies [20dc96c]
  - disk@1.12.1

## 0.0.23

### Patch Changes

- 036417b: `disk` now depends only on `@archildata/api-types` and `undici`. It no longer installs `uuid`, `openapi-fetch`, `fast-xml-parser`, `commander`, or `@clack/prompts`: the control-plane client, S3 XML parsing, and the `disk`/`sandbox` command-line parsing, spinner, and API-key prompt are built in. `zod` is now an optional peer dependency used only by `disk/internal/tools`, so installing `disk` no longer pulls it in; `@archildata/eve` now depends on `zod` directly. `undici` is updated to 8.12.3 and no longer pinned to an exact version (`^8.12.3`), and `@archildata/api-types` to 0.0.79. S3 listings now keep leading and trailing spaces in object keys (they were trimmed) and decode numeric character references such as `&#233;`.
- Updated dependencies [340d4bb]
- Updated dependencies [036417b]
- Updated dependencies [e282728]
- Updated dependencies [4516a02]
- Updated dependencies [e491563]
  - disk@1.12.0

## 0.0.22

### Patch Changes

- Updated dependencies [2135fc1]
  - disk@1.11.0

## 0.0.21

### Patch Changes

- Updated dependencies [d44913a]
  - disk@1.10.0

## 0.0.20

### Patch Changes

- Updated dependencies [edcccb7]
  - disk@1.9.0

## 0.0.19

### Patch Changes

- Updated dependencies [8b2000c]
  - disk@1.8.0

## 0.0.18

### Patch Changes

- Updated dependencies [df67b51]
- Updated dependencies [ca2e89e]
- Updated dependencies [5326863]
  - disk@1.7.0

## 0.0.17

### Patch Changes

- Updated dependencies [1ecc788]
  - disk@1.6.0

## 0.0.16

### Patch Changes

- Updated dependencies [76f5d06]
  - disk@1.5.0

## 0.0.15

### Patch Changes

- Updated dependencies [0bbf053]
  - disk@1.4.0

## 0.0.14

### Patch Changes

- Updated dependencies [019334e]
- Updated dependencies [6929bbe]
  - disk@1.3.0

## 0.0.13

### Patch Changes

- Updated dependencies [c48da00]
- Updated dependencies [68620ac]
- Updated dependencies [a525194]
  - disk@1.2.0

## 0.0.12

### Patch Changes

- Updated dependencies [3a8b100]
  - disk@1.1.2

## 0.0.11

### Patch Changes

- Updated dependencies [763c659]
- Updated dependencies [dc930d0]
- Updated dependencies [aa5728c]
  - disk@1.1.1

## 0.0.10

### Patch Changes

- Updated dependencies [eda614b]
  - disk@1.1.0

## 0.0.9

### Patch Changes

- Updated dependencies [3a499ac]
- Updated dependencies [c42a823]
  - disk@1.0.0

## 0.0.8

### Patch Changes

- Updated dependencies [ae19201]
- Updated dependencies [36be5e2]
  - disk@0.11.0

## 0.0.7

### Patch Changes

- Updated dependencies [1548884]
  - disk@0.10.0

## 0.0.6

### Patch Changes

- Updated dependencies [9aa3141]
- Updated dependencies [bb2e683]
- Updated dependencies [b9610a3]
- Updated dependencies [b9610a3]
  - disk@0.9.0

## 0.0.5

### Patch Changes

- Updated dependencies [45df6fe]
  - disk@0.8.23

## 0.0.4

### Patch Changes

- Updated dependencies [6250abe]
  - disk@0.8.22

## 0.0.3

### Patch Changes

- Updated dependencies [7d1d144]
  - disk@0.8.21

## 0.0.2

### Patch Changes

- Updated dependencies [a60afde]
  - disk@0.8.20

## 0.0.1

### Patch Changes

- Updated dependencies [da5ab50]
  - disk@0.8.19
