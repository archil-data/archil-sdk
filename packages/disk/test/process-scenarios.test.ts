/**
 * Runs spec/scenarios/process/*.json against the process core. The Python SDK
 * runs the same files (python/tests/test_process_scenarios.py), so a behavior
 * either SDK changes is one both must agree on. spec/README.md
 * describes the format.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { create, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ClientFrameSchema, ServerFrameSchema, type ClientFrame } from "@archildata/api-types/process";
import {
  ChannelCore,
  ConnectionCore,
  ControlCore,
  MAX_DATA,
  ProcessCore,
  execSandbox,
  type ConnectionHost,
  type ProcessRequest,
} from "../src/process-core.js";
import { messages } from "../src/generated/process-spec.js";

const dir = join(import.meta.dirname, "../../../spec/scenarios/process");

type Json = any;

/** Replaces {"$zeros": n} and {"$text": s} with base64 bytes, as protobuf JSON spells them. */
function expand(value: Json): Json {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    if ("$zeros" in value) return Buffer.alloc(value.$zeros).toString("base64");
    if ("$text" in value) return Buffer.from(value.$text, "utf8").toString("base64");
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, expand(v)]));
  }
  return value;
}

/** Expands {"$zeroRun": {channelId, stream, offset, bytes}} into that much zero output in full-size messages. */
function frames(entry: Json): Json[] {
  const run = entry.$zeroRun;
  if (!run) return [entry];
  const result = [];
  for (let offset = run.offset; offset < run.offset + run.bytes; offset += MAX_DATA) {
    const length = Math.min(MAX_DATA, run.offset + run.bytes - offset);
    result.push({ channelId: run.channelId, [run.stream]: { offset: String(offset), data: { $zeros: length } } });
  }
  return result;
}

function bytes(step: Json): Uint8Array {
  if (step.text !== undefined) return new TextEncoder().encode(step.text);
  return new Uint8Array(step.bytes);
}

/** An expected error: a spec message key, {message, args}, or {text}. */
function errorText(expected: Json): string {
  if (typeof expected === "string") {
    const message = (messages as Record<string, unknown>)[expected];
    assert.equal(typeof message, "string", `${expected} is not a spec message without arguments`);
    return message as string;
  }
  if (expected.text !== undefined) return expected.text;
  const template = (messages as Record<string, unknown>)[expected.message] as (...args: unknown[]) => string;
  const names = [...(readSpec().messages[expected.message] as string).matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  return template(...names.map((name) => expected.args[name]));
}

let spec: Json;
function readSpec(): Json {
  spec ??= JSON.parse(readFileSync(join(import.meta.dirname, "../../../spec/process.json"), "utf8"));
  return spec;
}

class ScriptedHost implements ConnectionHost {
  sent: ClientFrame[] = [];
  isWritable = true;
  idleTimer = false;
  socketClosed = false;
  failNext?: string;
  send(frame: ClientFrame): void {
    if (this.failNext === frame.body.case) {
      this.failNext = undefined;
      throw new Error("send failed");
    }
    this.sent.push(frame);
  }
  writable(): boolean { return this.isWritable; }
  socketOpen(): boolean { return !this.socketClosed; }
  closeSocket(): void { this.socketClosed = true; }
  startIdleTimer(): void { this.idleTimer = true; }
  cancelIdleTimer(): void { this.idleTimer = false; }
  closed(): void {}
}

/** An outcome still waiting is "pending". */
function outcome(value: "sent" | "done" | Error | undefined): string | Error {
  return value === undefined ? "pending" : value;
}

const STATES = ["pending", "ready", "sent", "done"];

/** Compares a state ("pending", "ready", "sent", "done"), an error, or null for none. */
function check(actual: string | Error | undefined, expected: Json, what: string): void {
  if (expected === null) assert.equal(actual, undefined, what);
  else if (STATES.includes(expected)) assert.equal(actual instanceof Error ? `error: ${actual.message}` : actual, expected, what);
  else {
    assert.ok(actual instanceof Error, `${what}: expected an error, got ${String(actual)}`);
    assert.equal(actual.message, errorText(expected), what);
  }
}

function runScenario(scenario: Json): void {
  const host = new ScriptedHost();
  const connection = new ConnectionCore(host, scenario.maxChannels);
  const processes = new Map<string, ProcessCore>();
  const controls = new Map<string, ControlCore>();
  const channels = new Map<string, ChannelCore>();
  const writes = new Map<string, { process: string; end: number }>();
  let checked = 0;

  scenario.steps.forEach((step: Json, index: number) => {
    const where = `${scenario.name}, step ${index + 1}`;
    let result: unknown;
    let thrown: unknown;
    try {
      for (let i = 0; i < (step.repeat ?? 1); i++) result = act(step);
    } catch (error) {
      thrown = error;
    }
    const expect = step.expect ?? {};
    if (expect.throws !== undefined) {
      assert.ok(thrown instanceof Error, `${where}: expected a throw`);
      assert.equal(thrown.message, errorText(expect.throws), where);
    } else if (thrown) {
      throw thrown;
    }
    if (expect.next !== undefined) {
      if (typeof expect.next === "string") assert.equal(result, expect.next, where);
      else assert.deepEqual(result, { ...expect.next, data: new Uint8Array(Buffer.from(expand(expect.next.data), "base64")) }, where);
    }
    if (expect.sent !== undefined) {
      const actual = host.sent.slice(checked).map((frame) => toJson(ClientFrameSchema, frame));
      checked = host.sent.length;
      assert.deepEqual(actual, expand(expect.sent), `${where}: frames sent`);
    }
    for (const [name, fields] of Object.entries<Json>(expect.process ?? {})) {
      const core = processes.get(name)!;
      for (const [field, value] of Object.entries<Json>(fields)) {
        const what = `${where}: ${name}.${field}`;
        if (field === "ready") check(core.ready, value, what);
        else if (field === "error") check(core.error, value, what);
        else if (field === "result") assert.deepEqual(core.result ? JSON.parse(JSON.stringify(core.result)) : null, value, what);
        else if (field === "closeStdin") check(outcome(core.channel!.closeStdinOutcome), value, what);
        else assert.deepEqual((core as unknown as Record<string, unknown>)[field], value, what);
      }
    }
    for (const [name, value] of Object.entries<Json>(expect.writes ?? {})) {
      const write = writes.get(name)!;
      check(outcome(processes.get(write.process)!.channel!.stdinOutcome(write.end)), value, `${where}: write ${name}`);
    }
    for (const [name, value] of Object.entries<Json>(expect.control ?? {})) {
      check(outcome(controls.get(name)!.outcome), value, `${where}: control ${name}`);
    }
    for (const [field, value] of Object.entries<Json>(expect.connection ?? {})) {
      const actual = {
        canOpen: connection.canOpen,
        closed: connection.isClosed,
        idleTimer: host.idleTimer,
        socketClosed: host.socketClosed,
        channels: connection.channels.size,
      }[field];
      assert.deepEqual(actual, value, `${where}: connection.${field}`);
    }
  });

  function act(step: Json): unknown {
    if (step.start !== undefined || step.attach !== undefined) {
      const name = step.start ?? step.attach;
      const channel = connection.open();
      channels.set(name, channel);
      const core = new ProcessCore("", step.offset ?? 0, step.collectOutput ?? true, () => {});
      processes.set(name, core);
      const request: ProcessRequest = step.start !== undefined
        ? { type: "start", env: {}, ...step.request }
        : { type: "attach", process_id: step.processId, offset: step.offset ?? 0, ...(step.shared ? { shared: true } : {}) };
      core.connect(channel, request);
      return;
    }
    if (step.exec !== undefined) {
      // The VM is worked out, and may be refused, before a channel opens.
      const sandbox = execSandbox(step.options);
      const channel = connection.open();
      channels.set(step.exec, channel);
      const core = new ProcessCore("", 0, step.collectOutput ?? true, () => {});
      processes.set(step.exec, core);
      core.connect(channel, { type: "exec", start: { env: {}, ...step.request }, sandbox });
      return;
    }
    if (step.control !== undefined) {
      const process = processes.get(step.of)!;
      const control = new ControlCore(connection.open(), { process_id: process.id, ...step.request }, () => {});
      controls.set(step.control, control);
      control.start();
      return;
    }
    if (step.receive !== undefined) {
      for (const frame of [step.receive].flat().flatMap(frames)) {
        const data = toBinary(ServerFrameSchema, fromJson(ServerFrameSchema, expand(frame) as JsonValue));
        const suffix = Buffer.from(step.rawSuffix ?? "", "hex");
        connection.receive(new Uint8Array([...data, ...suffix]));
      }
      return;
    }
    if (step.input !== undefined) {
      const end = processes.get(step.input)!.sendInput(bytes(step));
      writes.set(step.as ?? step.input, { process: step.input, end });
      return;
    }
    if (step.closeStdin !== undefined) return processes.get(step.closeStdin)!.closeStdin();
    if (step.closeStdinFailed !== undefined) return processes.get(step.closeStdinFailed)!.closeStdinFailed();
    if (step.beginIterating !== undefined) return processes.get(step.beginIterating)!.beginIterating();
    if (step.next !== undefined) return processes.get(step.next)!.next();
    if (step.stoppedIterating !== undefined) return processes.get(step.stoppedIterating)!.stoppedIterating();
    if (step.disconnect !== undefined) return processes.get(step.disconnect)!.disconnect();
    if (step.disconnected !== undefined) return processes.get(step.disconnected)!.disconnected();
    if (step.checkResize !== undefined) return processes.get(step.checkResize)!.checkResize();
    if (step.fail !== undefined) return processes.get(step.fail)!.fail(new Error(step.message));
    if (step.sendFails !== undefined) {
      host.failNext = step.sendFails;
      return;
    }
    if (step.writable !== undefined) {
      host.isWritable = step.writable;
      if (step.writable) connection.writable();
      return;
    }
    if (step.open !== undefined) {
      channels.set(step.open, connection.open());
      return;
    }
    if (step.drain) return connection.drain();
    if (step.peerClosed) {
      host.socketClosed = true;
      return;
    }
    if (step.idleExpired) return connection.idleExpired();
    if (step.socketClosed) return connection.close(new Error(messages.closedBeforeExit));
    if (step.check) return;
    throw new Error(`unknown scenario step ${JSON.stringify(step)}`);
  }
}

for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
  const scenarios = JSON.parse(readFileSync(join(dir, file), "utf8"));
  for (const scenario of scenarios) test(`${file}: ${scenario.name}`, () => runScenario(scenario));
}
