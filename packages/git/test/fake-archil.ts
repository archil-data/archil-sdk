/**
 * An in-memory Archil control plane and port proxy, served through a fetch function: the disks,
 * sandboxes, ports and images routes that discovery and bootstrap call, plus `/healthz` on each
 * exposed sandbox.
 */
export interface FakeSandbox {
  sandbox_id: string;
  name: string;
  status: string;
  labels: Record<string, string>;
  created_at: string;
  base_image?: string;
  image_id?: string;
  vcpu_count?: number;
  mem_size_mib?: number;
  ports?: number[];
  on_timeout?: string;
  idle_ttl_seconds?: number;
  /** Set by the test's exec once setup ran; /healthz answers 502 until then. */
  serving?: boolean;
}

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: unknown;
  authorization?: string | null;
}

export const CONTROL = "https://control.test";

export class FakeArchil {
  disks: { id: string; name: string; organization: string }[] = [];
  sandboxes: FakeSandbox[] = [];
  images: { image_id: string; status: string; polls: number }[] = [];
  calls: Call[] = [];
  organization = "org_test";
  /** Runs right after a sandbox is created (e.g. to simulate a concurrent creator). */
  afterCreate?: (sb: FakeSandbox) => void;
  private seq = 0;

  addSandbox(partial: Partial<FakeSandbox> & { status: string }): FakeSandbox {
    const sb: FakeSandbox = {
      sandbox_id: `sbx-${++this.seq}`,
      name: `sb-${this.seq}`,
      labels: { app: "archil-git", role: "front" },
      created_at: new Date(Date.UTC(2026, 10, 1, 0, 0, this.seq)).toISOString(),
      ...partial,
    };
    this.sandboxes.push(sb);
    return sb;
  }

  hostname(id: string): string {
    return `8080-${id}.proxy.test`;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    if (url.hostname.endsWith(".proxy.test")) {
      const sb = this.sandboxes.find((s) => this.hostname(s.sandbox_id) === url.hostname);
      return new Response(null, { status: sb?.serving ? 200 : 502 });
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path: url.pathname, query: url.searchParams, body, authorization: headers.get("authorization") });
    return this.route(method, url, body);
  };

  callsTo(method: string, path: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  private route(method: string, url: URL, body: any): Response {
    const p = url.pathname;
    let m: RegExpMatchArray | null;
    if (method === "GET" && p === "/api/disks") {
      const q = url.searchParams.get("q") ?? "";
      return ok(this.disks.filter((d) => d.name.includes(q)));
    }
    if (method === "POST" && p === "/api/disks") {
      const id = `dsk-${(++this.seq).toString(16).padStart(16, "0")}`;
      this.disks.push({ id, name: body.name, organization: this.organization });
      return ok({ diskId: id, authorizedUsers: [{ type: "token", token: "disk-mount-token" }] });
    }
    if ((m = p.match(/^\/api\/disks\/([^/]+)$/)) && method === "GET") {
      const d = this.disks.find((x) => x.id === m![1]);
      return d ? ok(d) : fail(404, "disk not found");
    }
    if (method === "GET" && p === "/api/sandboxes") {
      const labels = url.searchParams.getAll("label").map((l) => l.split("="));
      return ok({ sandboxes: this.sandboxes.filter((s) => labels.every(([k, v]) => s.labels[k!] === v)) });
    }
    if (method === "POST" && p === "/api/sandboxes") {
      const sb = this.addSandbox({ ...body, status: "pending" });
      this.afterCreate?.(sb);
      return ok(sb);
    }
    if ((m = p.match(/^\/api\/sandboxes\/([^/]+)(?:\/(.+))?$/))) {
      const sb = this.sandboxes.find((s) => s.sandbox_id === m![1]);
      if (!sb || sb.status === "deleted") return fail(404, "sandbox not found");
      const rest = m[2];
      if (method === "GET" && !rest) {
        // A pending sandbox runs by the next look.
        const snapshot = { ...sb };
        if (sb.status === "pending") sb.status = "running";
        return ok(snapshot);
      }
      if (method === "PUT" && rest === "ports/8080") return ok({ port: 8080, hostname: this.hostname(sb.sandbox_id) });
      if (method === "POST" && rest === "resume") return (sb.status = "running"), ok(null);
      if (method === "POST" && rest === "start") return (sb.status = "running"), ok(null);
      if (method === "POST" && rest === "stop") return (sb.status = "stopped"), ok(null);
      if (method === "DELETE" && !rest) {
        if (sb.status !== "stopped") return fail(409, "stop it first");
        sb.status = "deleted";
        return ok(null);
      }
    }
    if (method === "POST" && p === "/api/images") {
      const image = { image_id: `img-${++this.seq}`, status: "building", polls: 0 };
      this.images.push(image);
      return ok({ image_id: image.image_id, status: image.status });
    }
    if ((m = p.match(/^\/api\/images\/([^/]+)$/)) && method === "GET") {
      const image = this.images.find((i) => i.image_id === m![1])!;
      if (++image.polls >= 2) image.status = "ready";
      return ok({ image_id: image.image_id, status: image.status });
    }
    return fail(404, `no route ${method} ${p}`);
  }
}

function ok(data: unknown): Response {
  return Response.json({ success: true, data });
}

function fail(status: number, error: string): Response {
  return Response.json({ success: false, error }, { status });
}
