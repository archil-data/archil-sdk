import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { ArchilError, controlPlaneUrl, resolveCredentials, resolveRegionalCredentials } from "../src/index.js";

afterEach(() => vi.unstubAllEnvs());

test("options win over the environment", () => {
  vi.stubEnv("ARCHIL_API_KEY", "key-env");
  vi.stubEnv("ARCHIL_REGION", "aws-us-east-1");
  assert.deepEqual(resolveCredentials({ apiKey: "key-opt", region: "aws-us-west-2" }), {
    apiKey: "key-opt",
    region: "aws-us-west-2",
  });
  assert.deepEqual(resolveCredentials(), { apiKey: "key-env", region: "aws-us-east-1" });
});

test("a missing key throws, a missing region only when required", () => {
  vi.stubEnv("ARCHIL_API_KEY", "");
  vi.stubEnv("ARCHIL_REGION", "");
  assert.throws(() => resolveCredentials(), /Missing API key/);
  assert.deepEqual(resolveCredentials({ apiKey: "key-x" }), { apiKey: "key-x", region: undefined });
  assert.throws(() => resolveRegionalCredentials({ apiKey: "key-x" }), /Missing region/);
});

test("regions resolve to control-plane URLs", () => {
  assert.equal(controlPlaneUrl("aws-us-west-2"), "https://control.green.us-west-2.aws.prod.archil.com");
  assert.throws(() => controlPlaneUrl("mars-1"), /Unknown region "mars-1"/);
});

test("ArchilError carries status, code and request ID", () => {
  const err = new ArchilError("boom", 404, "not_found", "req-1");
  assert.ok(err instanceof Error);
  assert.equal(err.name, "ArchilError");
  assert.equal(err.status, 404);
  assert.equal(err.code, "not_found");
  assert.equal(err.requestId, "req-1");
});
