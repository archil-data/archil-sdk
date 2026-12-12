// Unit tests for what the SDK adds for disks with ACLs: a disk's ACL entries,
// and the ACL tags of disk credentials, API keys and exec mounts.

import { test } from "vitest";
import assert from "node:assert/strict";
import { Disk } from "../src/disk.js";
import { Tokens } from "../src/tokens.js";
import type { ApiClient } from "../src/client.js";
import type { AclEntry, DiskResponse } from "../src/types.js";

const diskData = {
  id: "dsk-0123456789abcdef",
  name: "acl-test",
  organization: "org",
  status: "available",
  provider: "aws",
  region: "aws-us-east-1",
  createdAt: "2026-01-01T00:00:00Z",
} as DiskResponse;

const entry: AclEntry = { aclId: "k7_Nw4rQ6p2xYb3dT9sLmA", path: "/reports", tags: ["analytics"], mode: "lr" };

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface RecordedCall {
  method: Method;
  path: string;
  params?: unknown;
  body?: unknown;
}

function fakeClient(data: unknown): { client: ApiClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const method = (name: Method) => async (path: string, opts?: { params?: unknown; body?: unknown }) => {
    calls.push({ method: name, path, params: opts?.params, body: opts?.body });
    return { data: { success: true, data }, response: new Response(null, { status: 200 }) };
  };
  const client = {
    GET: method("GET"),
    POST: method("POST"),
    PUT: method("PUT"),
    PATCH: method("PATCH"),
    DELETE: method("DELETE"),
  } as unknown as ApiClient;
  return { client, calls };
}

function disk(data: unknown) {
  const { client, calls } = fakeClient(data);
  return { disk: new Disk(diskData, client, "aws-us-east-1"), calls };
}

test("listAclEntries() returns the disk's entries", async () => {
  const { disk: d, calls } = disk({ entries: [entry] });

  assert.deepEqual(await d.listAclEntries(), [entry]);
  assert.deepEqual(calls, [
    { method: "GET", path: "/api/disks/{id}/acl", params: { path: { id: diskData.id } }, body: undefined },
  ]);
});

test("ACL entries are created, read, replaced and deleted by aclId", async () => {
  const { disk: d, calls } = disk(entry);
  const input = { path: "/reports", tags: ["analytics"], mode: "lr" };
  const byId = { path: { id: diskData.id, aclId: entry.aclId } };

  assert.deepEqual(await d.createAclEntry(input), entry);
  assert.deepEqual(await d.getAclEntry(entry.aclId), entry);
  // An empty mode and no tags are both meaningful: nothing, for everyone.
  assert.deepEqual(await d.replaceAclEntry(entry.aclId, { path: "/reports", tags: [], mode: "" }), entry);
  await d.deleteAclEntry(entry.aclId);

  assert.deepEqual(calls, [
    { method: "POST", path: "/api/disks/{id}/acl", params: { path: { id: diskData.id } }, body: input },
    { method: "GET", path: "/api/disks/{id}/acl/{aclId}", params: byId, body: undefined },
    { method: "PUT", path: "/api/disks/{id}/acl/{aclId}", params: byId, body: { path: "/reports", tags: [], mode: "" } },
    { method: "DELETE", path: "/api/disks/{id}/acl/{aclId}", params: byId, body: undefined },
  ]);
});

test("addUser() passes a credential's ACL tags, and setUserAuthTags() replaces them", async () => {
  const user = { type: "awssts", identifier: "arn:aws:iam::123456789012:role/app", authTags: ["writer"] };
  const { disk: d, calls } = disk(user);

  await d.addUser({ type: "awssts", principal: "arn:aws:iam::123456789012:role/app", authTags: ["reader"] });
  const updated = await d.setUserAuthTags("awssts", "arn:aws:iam::123456789012:role/app", ["writer"]);

  assert.deepEqual(updated.authTags, ["writer"]);
  assert.deepEqual(calls[0].body, {
    type: "awssts",
    principal: "arn:aws:iam::123456789012:role/app",
    authTags: ["reader"],
  });
  assert.deepEqual(calls[1], {
    method: "PATCH",
    path: "/api/disks/{id}/users/{userType}",
    params: {
      path: { id: diskData.id, userType: "awssts" },
      query: { identifier: "arn:aws:iam::123456789012:role/app" },
    },
    body: { authTags: ["writer"] },
  });
});

test("an API key is created with ACL tags, and setAuthTags() replaces them", async () => {
  const { client, calls } = fakeClient({ id: "tok-1", authTags: [] });
  const tokens = new Tokens(client);

  await tokens.create({ name: "ci", authTags: ["reader"] });
  // An empty list clears the tags; it is not the same as leaving them alone.
  assert.deepEqual(await tokens.setAuthTags("tok-1", []), []);

  assert.deepEqual(calls[0].body, { name: "ci", authTags: ["reader"] });
  assert.deepEqual(calls[1], {
    method: "PATCH",
    path: "/api/tokens/{tokenId}",
    params: { path: { tokenId: "tok-1" } },
    body: { authTags: [] },
  });
});

test("disk.exec() mounts the disk with the ACL tags it is given", async () => {
  const { disk: d, calls } = disk({ exitCode: 0, stdout: "", stderr: "", timing: { totalMs: 1, queueMs: 0, executeMs: 1 } });

  await d.exec("ls", { authTags: ["reader"] });
  await d.exec("ls");

  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((call) => call.body))), [
    { authTags: ["reader"], command: "ls" },
    { command: "ls" },
  ]);
});
