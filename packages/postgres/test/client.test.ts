import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Archil, ArchilApiError, configure } from "disk";
import { createDatabase, listDatabases, postgres } from "../src/index.js";

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: string;
}

type Answer = { status?: number; json: unknown } | undefined;

const servers: Array<{ close(): void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

// A local control plane: answers with the first route that matches and
// records every request, so tests see what the disk client really sent.
async function controlPlane(routes: Array<(seen: Seen) => Answer>) {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const request: Seen = {
      method: req.method ?? "",
      path: req.url ?? "",
      authorization: req.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    };
    seen.push(request);
    const answer = routes.map((route) => route(request)).find(Boolean) ?? {
      status: 404,
      json: { success: false, error: "not found", code: "not_found" },
    };
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.json));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, baseUrl };
}

const client = (baseUrl: string, apiKey = "key-a") =>
  new Archil({ apiKey, region: "aws-us-east-1", baseUrl });

const instance = (status: string, outputs: Record<string, string>) => ({
  id: "app-1",
  name: "orders",
  status,
  created_at: "2026-12-10T00:00:00Z",
  outputs,
});

const plain = {
  host: "db.example.test",
  database: "postgres",
  username: "postgres",
};

describe("postgres(archil)", () => {
  it("creates a database with the client's API key in one request", async () => {
    const { seen, baseUrl } = await controlPlane([
      (req) =>
        req.method === "POST"
          ? {
              status: 201,
              json: {
                success: true,
                data: instance("pending", { ...plain, password: "p@ss/word" }),
              },
            }
          : undefined,
    ]);

    const db = await postgres(client(baseUrl)).create({ name: "orders" });

    expect(db.status).toBe("pending");
    expect(db.connectionString).toBe(
      "postgresql://postgres:p%40ss%2Fword@db.example.test:443/postgres?sslmode=verify-full",
    );
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/apps/postgres/instances",
    ]);
    expect(seen[0].authorization).toContain("key-a");
    expect(JSON.parse(seen[0].body)).toEqual({ name: "orders" });
  });

  it("asks for the password on get and leaves it out of list", async () => {
    const { seen, baseUrl } = await controlPlane([
      (req) =>
        req.path.startsWith("/api/app-instances/app-1")
          ? {
              json: {
                success: true,
                data: instance("running", { ...plain, password: "pw" }),
              },
            }
          : undefined,
      (req) =>
        req.path === "/api/apps/postgres/instances"
          ? {
              json: {
                success: true,
                data: { instances: [instance("running", plain)] },
              },
            }
          : undefined,
    ]);
    const databases = postgres(client(baseUrl));

    expect((await databases.get("app-1")).password).toBe("pw");
    const [listed] = await databases.list();
    expect(listed.password).toBeUndefined();
    expect(() => listed.connectionString).toThrow(/getDatabase/);
    expect(JSON.stringify(await databases.get("app-1"))).not.toContain("pw");
    expect(seen[0].path).toBe("/api/app-instances/app-1?include_secrets=true");
  });

  it("raises the API's error and treats deleting a missing database as done", async () => {
    const { baseUrl } = await controlPlane([
      (req) =>
        req.method === "POST"
          ? {
              status: 409,
              json: {
                success: false,
                error: "an instance of this app already has this name",
                code: "app_instance_name_conflict",
              },
            }
          : undefined,
    ]);
    const databases = postgres(client(baseUrl));

    const err = await databases.create({ name: "orders" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArchilApiError);
    expect(err).toMatchObject({
      status: 409,
      code: "app_instance_name_conflict",
    });
    await expect(databases.delete("app-gone")).resolves.toBeUndefined();
  });
});

describe("top-level functions", () => {
  it("use the client disk's configure() sets, including after it changes", async () => {
    const first = await controlPlane([
      () => ({ json: { success: true, data: { instances: [] } } }),
    ]);
    const second = await controlPlane([
      (req) =>
        req.method === "POST"
          ? {
              status: 201,
              json: {
                success: true,
                data: instance("pending", { ...plain, password: "pw" }),
              },
            }
          : undefined,
    ]);

    configure({ apiKey: "key-a", region: "aws-us-east-1", baseUrl: first.baseUrl });
    expect(await listDatabases()).toEqual([]);
    configure({ apiKey: "key-b", region: "aws-us-east-1", baseUrl: second.baseUrl });
    expect((await createDatabase()).id).toBe("app-1");

    expect(first.seen).toHaveLength(1);
    expect(first.seen[0].authorization).toContain("key-a");
    expect(second.seen).toHaveLength(1);
    expect(second.seen[0].authorization).toContain("key-b");
  });
});
