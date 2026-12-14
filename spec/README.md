# Shared SDK spec

The JS (`packages/disk`) and Python (`python`) SDKs implement the sandbox process
protocol (`archil.connect.v2`) and their control-plane calls the same way. What
they share lives here so a change is made once and checked against both.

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

## How the control-plane code is laid out

| | JS | Python |
|---|---|---|
| One function per call, with its retry policy | `src/generated/operations.ts` | `archil/_operations.py` |
| Retry core: every retry decision, no I/O | `src/http-core.ts` | `archil/_http_core.py` |
| Transport: sends, sleeps, raises the API's error | `src/operation.ts`, `src/retry.ts` | `archil/_http.py` |
| Generated retry constants | `src/generated/http-spec.ts` | `archil/_http_spec.py` |
| Request and response types | `@archildata/api-types` | `archil_api_types.schemas`, from `archil-api-types` |

`operations.json` lists every call both SDKs make, keyed by its operationId in
the API spec, with its retry mode, whether it waits out capacity errors, and its
request and response schemas. The JS build checks each entry against
`@archildata/api-types`, so a wrong path, method, or schema fails to compile.
`http.json` holds the retry numbers. Resource classes (`disk.ts`, `_disk.py`,
and so on) call the generated functions and map the response into the SDK's
types.

## Changing a control-plane call

1. Edit its entry in `operations.json`, or add one, and run `pnpm generate:spec`.
2. Call it from the resource class in both SDKs.
3. For a retry decision, write the case in `scenarios/http/retry.json`, then
   change `http-core.ts` and `_http_core.py` the same way.
4. Run both: `pnpm --filter disk exec vitest run test/http-scenarios.test.ts`
   and `cd python && uv run pytest tests/test_http_scenarios.py`.

## Updating service templates

Define each preset’s parameter names and types in
`disk-service-templates.json`. For enum parameters, use the array of options.
Run `pnpm generate:spec` to regenerate the template methods, parameter and
credential types, and Python sync and async signatures. The SDK sends only supplied params,
so defaults and generated secrets stay with the service.

## Changing process behavior

1. Write the case in `scenarios/process/` first.
2. Change `process-core.ts`, then make the same change in `_process_core.py`.
3. For a new constant or error message, edit `process.json` and run
   `pnpm generate:spec`.
4. Run both: `pnpm --filter disk exec vitest run test/process-scenarios.test.ts`
   and `cd python && uv run pytest tests/test_process_scenarios.py`.
5. Add one changeset naming both packages.

The archil repo publishes `@archildata/api-types` and `archil-api-types` together,
at one version, from the same schema. Bump both pins together
(`packages/disk/package.json` and `python/pyproject.toml`); `pnpm generate:spec`
fails while they differ, and CI fails while any generated file is stale.

## Retry scenarios

`scenarios/http/retry.json` is a list of scenarios, each driving one retry core
built from `mode` and, for a call that waits for capacity, `maxThrottleWaitMs`.
Each step reports an `outcome` (`{"connectError": true}`,
`{"transportError": true}`, or a response's `status`, `code` and `retryAfter`)
at `elapsedMs` with a `random` number, and `expect`s `"stop"`, `{"retry": ms}`,
or `{"wait": ms, "warn": bool}`.

## Process scenarios

Each file in `scenarios/process/` is a list of scenarios. A scenario drives one
connection core through `steps`. Each step does one thing and may `expect`
results afterwards.

Steps:

- `start` / `attach`: open a channel and connect a process to it (`request`,
  `processId`, `offset`, `shared`, `collectOutput`).
- `control`: send a kill or resize (`request`) for the process named in `of`.
- `receive`: one frame or a list, as protobuf JSON; `rawSuffix` appends hex
  bytes, for fields a newer runtime might add. A frame of
  `{"$zeroRun": {"channelId", "stream", "offset", "bytes"}}` stands for that
  many bytes of zero output in full-size messages.
- `input` (`text` or `bytes`, named by `as`), `closeStdin`, `closeStdinFailed`,
  `beginIterating`, `next`, `stoppedIterating`, `disconnect`, `disconnected`,
  `checkResize`: call that method on the process.
- `sendFails`: the next frame of that kind fails to send.
- `writable`: whether the socket can take more writes.
- `open`, `drain`, `idleExpired`, `socketClosed`: act on the connection.
- `peerClosed`: the socket closed, but the shell has not yet told the core.
- `check`: nothing, for an `expect` on its own.

A step with `repeat` runs that many times before its `expect` is checked.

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
