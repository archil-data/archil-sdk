# Shared SDK spec

The JS (`packages/disk`) and Python (`python`) SDKs implement the sandbox process
protocol (`archil.connect.v2`) the same way. What they share lives here so a
change is made once and checked against both.

## How the process code is laid out

| | JS | Python |
|---|---|---|
| Core: every protocol decision, no I/O | `src/process-core.ts` | `archil/_process_core.py` |
| Socket shell: opening, pooling, timers, writes | `src/process-connection.ts` | `archil/_process_connection.py` |
| Handle shell: promises/awaits and the output iterator | `src/sandbox-process.ts` | `archil/_sandbox_process.py` |
| Generated constants and error messages | `src/generated/process-spec.ts` | `archil/_process_spec.py` |
| Protocol schema | `@archildata/api-types/process` | `archil_api_types.process_pb2`, from `archil-api-types[process]` |

The two cores are line-for-line copies: the same classes, methods, and branches
in the same order. The shells differ only where the languages do.

## Changing process behavior

1. Write the case in `scenarios/process/` first.
2. Change `process-core.ts`, then make the same change in `_process_core.py`.
3. For a new constant or error message, edit `process.json` and run
   `pnpm generate:process`.
4. Run both: `pnpm --filter disk exec vitest run test/process-scenarios.test.ts`
   and `cd python && uv run pytest tests/test_process_scenarios.py`.
5. Add one changeset naming both packages.

The archil repo publishes `@archildata/api-types` and `archil-api-types` together,
at one version, from the same schema. Bump both pins together
(`packages/disk/package.json` and `python/pyproject.toml`); `pnpm generate:process`
fails while they differ, and CI fails while any generated file is stale.

## Scenarios

Each file in `scenarios/process/` is a list of scenarios. A scenario drives one
connection core through `steps`. Each step does one thing and may `expect`
results afterwards.

Steps:

- `start` / `attach`: open a channel and connect a process to it (`request`,
  `processId`, `offset`, `shared`, `collectOutput`).
- `control`: send a kill or resize (`request`) for the process named in `of`.
- `receive`: one frame or a list, as protobuf JSON; `rawSuffix` appends hex
  bytes, for fields a newer runtime might add.
- `input` (`text` or `bytes`, named by `as`), `closeStdin`, `closeStdinFailed`,
  `beginIterating`, `next`, `stoppedIterating`, `disconnect`, `disconnected`,
  `checkResize`: call that method on the process.
- `sendFails`: the next frame of that kind fails to send.
- `writable`: whether the socket can take more writes.
- `open`, `drain`, `idleExpired`, `socketClosed`: act on the connection.
- `peerClosed`: the socket closed, but the shell has not yet told the core.
- `check`: nothing, for an `expect` on its own.

Expectations:

- `sent`: the frames sent since the last `sent` check, as protobuf JSON.
- `process`: fields of named processes, such as `ready`, `error`, `result`,
  `cursor` or `connected`.
- `writes`, `control`: the outcome of named writes and controls.
- `connection`: `canOpen`, `closed`, `idleTimer`, `socketClosed`, `channels`.
- `throws`: the error the step raises.
- `next`: what `next` returned.

An outcome is `"pending"`, `"ready"`, `"sent"`, `"done"`, `null` for none, or an
error. An error is named by its key in `process.json` (`"disconnected"`), or
given as `{"message": key, "args": {...}}` or `{"text": "..."}`. In frames,
`{"$zeros": n}` and `{"$text": "..."}` stand for bytes.

## Known differences

- JS claims a process's output when its iterator is created; Python claims it on
  the iterator's first step, because `output()` is an async generator so that
  `output.aio()` exists for async callers. A `wait()` started between the two
  consumes the output itself.
- A Python `run()` or `attach()` cancelled before the process starts releases its
  channel, and a cancelled `wait()` leaves the process attached for a later
  `wait()`. JS promises cannot be cancelled.
- Breaking out of `async for ... in process.output.aio()` closes the iterator only
  once Python collects it, while a JS `break` always closes it. Until then the
  process stays attached and `wait()` waits for the output left behind; use
  `contextlib.aclosing()` to close it at once.
