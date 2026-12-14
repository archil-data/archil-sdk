import { expect, test } from "vitest";
import { createClient } from "../src/api-fetch.js";
import { Disk, ArchilApiError } from "../src/index.js";
import type { DiskResponse } from "../src/types.js";

const service = {
  service_id: "svc-1",
  owner: { kind: "disk", id: "dsk-1" },
  name: "files",
  hostname: "files.example.test",
  status: "stopped",
  mounts: [{ disk_id: "dsk-1", path: "/srv" }],
  port: 8080,
  auth_mode: "token",
  stop_timeout_seconds: 15,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

function setup(...responses: unknown[]) {
  const requests: Request[] = [];
  const client = createClient({
    baseUrl: "https://api.test",
    headers: {},
    fetch: async request => {
      requests.push(request);
      const data = responses.shift();
      if (data instanceof Response) return data;
      return Response.json({ success: true, data });
    },
  });
  const disk = new Disk({ id: "dsk-1" } as DiskResponse, client, "aws-us-east-1");
  return { disk, requests };
}

test("install a preset directly and patch a single false-valued param", async () => {
  const files = { ...service, template: "fileserver" };
  const { disk, requests } = setup(files, files, new Response(null, { status: 204 }));
  const installed = await disk.services.install({
    name: "files", template: "fileserver", params: { auth_mode: "token" }, wait: true,
  });
  await disk.services.update(installed.id, { params: { browse: false } });
  await disk.services.delete(installed.id);

  expect(requests.map(r => [r.method, r.url])).toEqual([
    ["POST", "https://api.test/api/disks/dsk-1/services?wait=true"],
    ["PATCH", "https://api.test/api/disks/dsk-1/services/svc-1"],
    ["DELETE", "https://api.test/api/disks/dsk-1/services/svc-1"],
  ]);
  expect(await requests[0].json()).toEqual({ name: "files", template: "fileserver", params: { auth_mode: "token" } });
  expect(await requests[1].json()).toEqual({ params: { browse: false } });
});

test("only custom services expose launch settings", async () => {
  const custom = { ...service, base_image: "example", command: ["serve"], args: ["/srv"] };
  const preset = { ...custom, template: "fileserver" };
  const { disk } = setup(preset, preset, { services: [preset, custom] });
  const handle = await disk.services.fileServer("files");
  const updated = await handle.update({ browse: false });
  const [listed, web] = await disk.services.list();
  for (const snapshot of [handle, updated, updated.toJSON(), listed]) {
    expect(snapshot.hostname).toBe(service.hostname);
    for (const key of ["baseImage", "command", "args", "mounts", "stopTimeoutSeconds"]) {
      expect(snapshot).not.toHaveProperty(key);
    }
  }
  expect(web.baseImage).toBe("example");
  expect(web.command).toEqual(["serve"]);
  expect(web.mounts?.[0].path).toBe("/srv");
});

test("custom services preserve mount options and can clear runtime overrides", async () => {
  const { disk, requests } = setup(service, service);
  const installed = await disk.services.install({
    name: "files", baseImage: "nginx", port: 80, authMode: "token",
    mounts: [{ path: "/srv", subdirectory: "site", readOnly: true }],
  });
  expect(await requests[0].json()).toEqual({
    name: "files", base_image: "nginx", port: 80, auth_mode: "token",
    mounts: [{ path: "/srv", subdirectory: "site", read_only: true }],
  });
  await disk.services.update(installed.id, { env: {}, args: [], workingDir: "" });
  expect(await requests[1].json()).toEqual({ env: {}, args: [], working_dir: "" });
});

test("generated passwords stay on the creating response and out of serialized data", async () => {
  const { disk } = setup({ ...service, secrets: { password: "generated" } }, service, { services: [service] });
  const installed = await disk.services.install({ name: "db", template: "postgres" });
  expect(installed.secrets?.password).toBe("generated");
  expect(JSON.stringify(installed)).not.toContain("generated");
  expect((await disk.services.get(installed.id)).secrets).toBeUndefined();
  expect((await disk.services.list())[0].secrets).toBeUndefined();
});

test("create a timed token, list metadata and revoke by id", async () => {
  const token = { id: "t/1", service_id: "svc-1", created_at: service.created_at, expires_at: "2026-01-01T01:00:00Z" };
  const { disk, requests } = setup(
    { ...token, hostname: service.hostname, token: "one-time" },
    { tokens: [token] },
    new Response(null, { status: 204 }),
  );
  const created = await disk.services.createToken("svc-1", { ttl: "1h" });
  expect(created.token).toBe("one-time");
  expect(JSON.stringify(created)).not.toContain("one-time");
  expect(await requests[0].json()).toEqual({ ttl: "1h" });
  const [listed] = await disk.services.listTokens("svc-1");
  expect(listed).not.toHaveProperty("token");
  expect(listed.expiresAt?.getTime()).toBe(created.createdAt.getTime() + 3600000);
  await disk.services.deleteToken(listed.serviceId, listed.id);
  expect(requests[2].url).toBe("https://api.test/api/disks/dsk-1/services/svc-1/tokens/t%2F1");
});

test.each(["token", "id"] as const)("rejects a token response missing %s without replaying creation", async field => {
  const { disk, requests } = setup({
    id: "t-1", token: "one-time", service_id: "svc-1", created_at: service.created_at,
    hostname: service.hostname, [field]: undefined,
  });
  await expect(disk.services.createToken("svc-1")).rejects.toThrow("Server did not return a disk service token and ID");
  expect(requests).toHaveLength(1);
});

test("reads recover from 503, but writes with uncertain outcomes aren't replayed", async () => {
  const unavailable = () => Response.json({ success: false, error: "busy", code: "busy" }, { status: 503 });
  const { disk, requests } = setup(unavailable(), { services: null }, unavailable(), unavailable(), unavailable());
  expect(await disk.services.list()).toEqual([]);
  await expect(disk.services.install({ name: "db", template: "postgres" })).rejects.toThrow(ArchilApiError);
  await expect(disk.services.update("svc-1", { params: {} })).rejects.toMatchObject({ status: 503 });
  await expect(disk.services.createToken("svc-1")).rejects.toMatchObject({ code: "busy" });
  expect(requests.map(r => r.method)).toEqual(["GET", "GET", "POST", "PATCH", "POST"]);
});

test("the file server handle keeps its disk and service across updates and token calls", async () => {
  const files = { ...service, template: "fileserver", params: { auth_mode: "token", browse: true } };
  const token = { id: "t-1", service_id: files.service_id, created_at: service.created_at };
  const { disk, requests } = setup(
    files, { ...files, params: { ...files.params, browse: false } },
    { ...token, hostname: files.hostname, token: "one-time" }, { tokens: [token] },
    new Response(null, { status: 204 }), new Response(null, { status: 204 }),
  );
  const installed = await disk.services.fileServer("files", { authMode: "token", directory: "site", wait: true });
  expect(installed.params.authMode).toBe("token");
  const changed = await installed.update({ browse: false });
  expect(installed.params.browse).toBe(true);
  expect(changed.params.browse).toBe(false);
  const access = await changed.createToken({ ttl: "1h" });
  expect((await changed.listTokens())[0].id).toBe(access.id);
  await changed.deleteToken(access.id);
  await changed.delete();

  const root = "/api/disks/dsk-1/services";
  expect(requests.map(r => [r.method, r.url.slice("https://api.test".length)])).toEqual([
    ["POST", root + "?wait=true"],
    ["PATCH", root + "/svc-1"],
    ["POST", root + "/svc-1/tokens"],
    ["GET", root + "/svc-1/tokens"],
    ["DELETE", root + "/svc-1/tokens/t-1"],
    ["DELETE", root + "/svc-1"],
  ]);
  expect(await requests[0].json()).toEqual({
    name: "files", template: "fileserver", params: { auth_mode: "token", directory: "site" },
  });
  expect(await requests[1].json()).toEqual({ params: { browse: false } });
  expect(await requests[2].json()).toEqual({ ttl: "1h" });
});

test("template secrets belong only to the response that generated them", async () => {
  const db = { ...service, template: "postgres", params: { database: "app" } };
  const { disk, requests } = setup(
    { ...db, secrets: { password: "generated" } }, db, { ...db, secrets: { password: "replacement" } },
  );
  const installed = await disk.services.postgres("db", { database: "app", dataDirectory: "db" });
  const unchanged = await installed.update({ database: "orders" });
  const rotated = await unchanged.update({ password: "" });
  expect(installed.secrets.password).toBe("generated");
  expect(unchanged.secrets.password).toBeUndefined();
  expect(rotated.secrets.password).toBe("replacement");
  expect(JSON.stringify([installed, rotated])).not.toMatch(/generated|replacement/);
  expect(await requests[0].json()).toEqual({
    name: "db", template: "postgres", params: { database: "app", data_directory: "db" },
  });
  expect(await requests[1].json()).toEqual({ params: { database: "orders" } });
  expect(await requests[2].json()).toEqual({ params: { password: "" } });
});
