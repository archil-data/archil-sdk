import { describe, expect, it } from "vitest";
import { ArchilPostgresError, PostgresClient } from "../src/index.js";

type Route = (req: Request) => Response | undefined;

function api(
  routes: Route[],
  answersStartup: () => Promise<boolean> = async () => true,
) {
  const calls: string[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(
      `${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`,
    );
    for (const route of routes) {
      const res = route(req);
      if (res) return res;
    }
    return Response.json(
      { success: false, error: "not found", code: "not_found" },
      { status: 404 },
    );
  };
  return {
    calls,
    client: new PostgresClient({
      apiKey: "key",
      baseUrl: "https://api.test",
      fetch: fetchFn as typeof fetch,
      answersStartup,
    }),
  };
}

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

describe("PostgresClient", () => {
  it("waits until the database runs and keeps the password from the create response", async () => {
    let gets = 0;
    const { client, calls } = api([
      (req) =>
        req.method === "POST"
          ? Response.json(
              {
                success: true,
                data: instance("pending", { ...plain, password: "p@ss/word" }),
              },
              { status: 201 },
            )
          : undefined,
      (req) =>
        req.method === "GET"
          ? Response.json({
              success: true,
              data: instance(++gets < 2 ? "pending" : "running", plain),
            })
          : undefined,
    ]);

    const db = await client.create({ name: "orders" });

    expect(db.status).toBe("running");
    expect(db.password).toBe("p@ss/word");
    expect(db.connectionString).toBe(
      "postgresql://postgres:p%40ss%2Fword@db.example.test:443/postgres?sslmode=verify-full",
    );
    expect(calls).toEqual([
      "POST /api/apps/postgres/instances",
      "GET /api/app-instances/app-1",
      "GET /api/app-instances/app-1",
    ]);
  });

  it("waits until Postgres answers a handshake after the server reports running", async () => {
    let probes = 0;
    const { client } = api(
      [
        (req) =>
          req.method === "POST"
            ? Response.json(
                {
                  success: true,
                  data: instance("pending", { ...plain, password: "pw" }),
                },
                { status: 201 },
              )
            : undefined,
        () =>
          Response.json({ success: true, data: instance("running", plain) }),
      ],
      async () => ++probes >= 3,
    );

    await client.create();
    expect(probes).toBe(3);
  });

  it("times out when a status request never answers", async () => {
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST")
        return Response.json({ success: true, data: instance("pending", plain) });
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
    };
    const client = new PostgresClient({
      apiKey: "key",
      baseUrl: "https://api.test",
      fetch: fetchFn as typeof fetch,
    });
    for (const timeoutMs of [50, 50.5]) {
      const err = await client.create({ name: "orders", timeoutMs }).catch((e) => e);
      expect(err).toBeInstanceOf(ArchilPostgresError);
      expect(err.code).toBe("timeout");
    }
  });

  it("asks for the password on get and leaves it out of list", async () => {
    const { client, calls } = api([
      (req) =>
        new URL(req.url).pathname === "/api/app-instances/app-1"
          ? Response.json({
              success: true,
              data: instance("running", { ...plain, password: "pw" }),
            })
          : undefined,
      (req) =>
        new URL(req.url).pathname === "/api/apps/postgres/instances"
          ? Response.json({
              success: true,
              data: { instances: [instance("running", plain)] },
            })
          : undefined,
    ]);

    expect((await client.get("app-1")).password).toBe("pw");
    const [listed] = await client.list();
    expect(listed.password).toBeUndefined();
    expect(() => listed.connectionString).toThrow(/getDatabase/);
    expect(JSON.stringify(await client.get("app-1"))).not.toContain("pw");
    expect(calls[0]).toBe("GET /api/app-instances/app-1?include_secrets=true");
  });

  it("raises the API's error and treats deleting a missing database as done", async () => {
    const { client } = api([
      (req) =>
        req.method === "POST"
          ? Response.json(
              {
                success: false,
                error: "an instance of this app already has this name",
                code: "app_instance_name_conflict",
              },
              { status: 409 },
            )
          : undefined,
    ]);

    const err = await client.create({ name: "orders" }).catch((e) => e);
    expect(err).toBeInstanceOf(ArchilPostgresError);
    expect(err).toMatchObject({
      status: 409,
      code: "app_instance_name_conflict",
    });
    await expect(client.delete("app-gone")).resolves.toBeUndefined();
  });
});
