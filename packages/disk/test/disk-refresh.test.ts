// Disk.refresh() and Disk.waitUntilReady(). Python counterpart: the
// refresh / wait_until_ready cases in python/tests/test_disks.py.

import { test } from "vitest";
import assert from "node:assert/strict";
import { Disks } from "../src/disks.js";
import type { ApiClient } from "../src/client.js";

function diskJson(status: string) {
  return {
    id: "dsk-1",
    name: "d1",
    organization: "org",
    status,
    provider: "aws",
    region: "aws-us-east-1",
    createdAt: "2026-01-01T00:00:00Z",
    capabilities: ["checkpoints"],
  };
}

/** A client whose GET /api/disks/{id} answers with each status in turn, then repeats the last. */
function disksWithStatuses(statuses: string[]): { disks: Disks; gets: () => number } {
  let gets = 0;
  const client = {
    GET: async () => {
      const status = statuses[Math.min(gets, statuses.length - 1)];
      gets++;
      return { data: { success: true, data: diskJson(status) }, response: new Response(null, { status: 200 }) };
    },
  } as unknown as ApiClient;
  return { disks: new Disks(client, "aws-us-east-1"), gets: () => gets };
}

test("refresh() returns a fresh snapshot and leaves the disk unchanged", async () => {
  const { disks } = disksWithStatuses(["creating", "available"]);
  const disk = await disks.get("dsk-1");

  const fresh = await disk.refresh();

  assert.equal(disk.status, "creating");
  assert.equal(fresh.status, "available");
  assert.deepEqual(fresh.capabilities, ["checkpoints"]);
});

test("waitUntilReady() polls until available, and throws on a terminal status or the timeout", async () => {
  const ready = disksWithStatuses(["creating", "creating", "available"]);
  const disk = await (await ready.disks.get("dsk-1")).waitUntilReady({ pollIntervalSeconds: 0 });
  assert.equal(disk.status, "available");
  assert.equal(ready.gets(), 3);

  const failed = disksWithStatuses(["creating", "failed"]);
  await assert.rejects(
    (await failed.disks.get("dsk-1")).waitUntilReady({ pollIntervalSeconds: 0 }),
    /reached terminal status 'failed'/,
  );

  const stuck = disksWithStatuses(["creating"]);
  await assert.rejects(
    (await stuck.disks.get("dsk-1")).waitUntilReady({ timeoutSeconds: 0, pollIntervalSeconds: 0 }),
    /not ready after 0s \(status 'creating'\)/,
  );
});
