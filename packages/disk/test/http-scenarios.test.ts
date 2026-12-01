/**
 * Runs spec/scenarios/http/retry.json against the retry core. The Python SDK
 * runs the same file (python/tests/test_http_scenarios.py). spec/README.md
 * describes the format.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { RetryCore, type RetryOutcome, type RetryStep } from "../src/http-core.js";

type Json = any;

const scenarios: Json[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../spec/scenarios/http/retry.json"), "utf8"),
);

function outcome(value: Json): RetryOutcome {
  if (value.connectError) return { type: "connectError" };
  if (value.transportError) return { type: "transportError" };
  return { type: "response", status: value.status, code: value.code, retryAfter: value.retryAfter };
}

function expected(value: Json): RetryStep {
  if (value === "stop") return { type: "stop" };
  if ("retry" in value) return { type: "retry", delayMs: value.retry };
  return { type: "wait", delayMs: value.wait, warn: value.warn };
}

for (const scenario of scenarios) {
  test(`retry: ${scenario.name}`, () => {
    const core = new RetryCore(scenario.mode, scenario.maxThrottleWaitMs);
    scenario.steps.forEach((step: Json, i: number) => {
      const actual = core.next(outcome(step.outcome), step.elapsedMs, step.random);
      assert.deepEqual(actual, expected(step.expect), `step ${i}`);
    });
  });
}
