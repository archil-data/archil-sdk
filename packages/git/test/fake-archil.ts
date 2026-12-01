/**
 * An in-memory Archil control plane, port proxy and sandbox process API, served through a fetch function
 * and an exec function: the disks and sandboxes routes that discovery and bootstrap call, each exposed
 * sandbox's `/healthz` and gateway routes, and the two commands bootstrap runs in a front (the proof and
 * `archil-git install front`), simulated against the sandbox's `/etc/archil-git/env`.
 */
import { createHash } from "node:crypto";
import type { ExecRequest, ExecResult } from "../src/exec.js";
import { FRONT_PROOF_SCRIPT } from "../src/trust.js";

export interface FakeSandbox {
  sandbox_id: string;
  name: string;
  status: string;
  labels: Record<string, string>;
  created_at: string;
  /** The API key in its /etc/archil-git/env, if archil-git was installed in it. */
  installedKey?: string;
  /** The version /healthz reports once it serves. */
  version?: string;
  /** /healthz answers 502 until set. */
  serving?: boolean;
  /** Every create-request field, as sent. */
  request?: Record<string, unknown>;
}

export interface Call {
  method: string;
  url: URL;
  path: string;
  query: URLSearchParams;
  body?: unknown;
  authorization?: string | null;
}

export const CONTROL = "https://control.test";
export const INSTALL_COMMAND = "/usr/local/bin/archil-git install front";

export class FakeArchil {
  disks: { id: string; name: string; organization?: string }[] = [];
  sandboxes: FakeSandbox[] = [];
  /** Control-plane calls. */
  calls: Call[] = [];
  /** Requests to sandbox port-proxy URLs. */
  proxyCalls: Call[] = [];
  execs: ExecRequest[] = [];
  organization = "org_test";
  /** Runs right after a sandbox is created (e.g. to simulate a concurrent creator). */
  afterCreate?: (sb: FakeSandbox) => void;
  /** Runs right after a disk is created. */
  afterCreateDisk?: (id: string) => void;
  /** Exit code for `archil-git install front`. */
  installExit = 0;
  /** Whether a successful install makes the front serve /healthz. */
  installServes = true;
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

  /** A front archil-git installed with `key`, running and serving `version`. */
  addFront(key: string, partial: Partial<FakeSandbox> = {}): FakeSandbox {
    return this.addSandbox({ status: "running", installedKey: key, version: "v0.0.9", serving: true, ...partial });
  }

  hostname(id: string): string {
    return `8080-${id}.proxy.test`;
  }

  endpoint(sb: FakeSandbox): string {
    return `https://${this.hostname(sb.sandbox_id)}`;
  }

  proxyCallsTo(sb: FakeSandbox): Call[] {
    return this.proxyCalls.filter((c) => c.url.hostname === this.hostname(sb.sandbox_id));
  }

  execsIn(sb: FakeSandbox): ExecRequest[] {
    return this.execs.filter((e) => e.sandboxId === sb.sandbox_id);
  }

  exec = async (req: ExecRequest): Promise<ExecResult> => {
    this.execs.push(req);
    const sb = this.sandboxes.find((s) => s.sandbox_id === req.sandboxId);
    if (!sb || sb.status !== "running") throw new Error(`sandbox ${req.sandboxId} is not running`);
    if (req.command === FRONT_PROOF_SCRIPT) {
      if (!sb.installedKey) return { exitCode: 2, output: "/bin/sh: 3: .: cannot open /etc/archil-git/env: No such file\n" };
      // What the script prints: sha256sum's "<hex>  -".
      const message = `archil-git-front-proof-v1\n${sb.sandbox_id}\n${req.env.ARCHIL_GIT_PROOF_CHALLENGE}\n${sb.installedKey.replace(/^key-/, "")}\n`;
      return { exitCode: 0, output: `${createHash("sha256").update(message).digest("hex")}  -\n` };
    }
    if (req.command === INSTALL_COMMAND) {
      if (this.installExit !== 0) return { exitCode: this.installExit, output: "install: pulling the image: 404 Not Found\n" };
      sb.installedKey = req.env.ARCHIL_API_KEY;
      sb.version = req.env.ARCHIL_GIT_VERSION;
      sb.serving = this.installServes;
      return { exitCode: 0, output: "archil-git-setup-ok\n" };
    }
    return { exitCode: 127, output: "unexpected command\n" };
  };

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call: Call = { method, url, path: url.pathname, query: url.searchParams, body, authorization: headers.get("authorization") };
    if (url.hostname.endsWith(".proxy.test")) {
      this.proxyCalls.push(call);
      return this.proxy(url);
    }
    this.calls.push(call);
    return this.route(method, url, body);
  };

  callsTo(method: string, path: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  /** A front: /healthz, and enough of the gateway to list and get repos. remote_url names the host asked. */
  private proxy(url: URL): Response {
    const sb = this.sandboxes.find((s) => this.hostname(s.sandbox_id) === url.hostname && s.status !== "deleted");
    if (!sb?.serving) return new Response("no upstream", { status: 502 });
    if (url.pathname === "/healthz") return Response.json({ ok: true, version: sb.version });
    const repo = { id: "repo_1", name: "demo", remote_url: `${url.origin}/${this.organization}/demo.git`, created_at: "2026-11-30T12:00:00Z" };
    if (url.pathname === "/v1/repos") return Response.json({ repos: [repo] });
    if (url.pathname === "/v1/repos/repo_1") return Response.json(repo);
    if (url.pathname === "/v1/tokens") return Response.json({ token: "tok", expires_at: "2026-12-01T00:00:00Z" });
    if (url.pathname === "/v1/shards") return Response.json({ count: 2 });
    return new Response("not found", { status: 404 });
  }

  private route(method: string, url: URL, body: any): Response {
    const p = url.pathname;
    let m: RegExpMatchArray | null;
    if (method === "GET" && p === "/api/disks") {
      const q = url.searchParams.get("q") ?? "";
      return ok(this.disks.filter((d) => d.name.includes(q)));
    }
    if (method === "POST" && p === "/api/disks") {
      const id = `dsk-${(0xf00 + ++this.seq).toString(16).padStart(16, "0")}`;
      this.disks.push({ id, name: body.name, organization: this.organization });
      this.afterCreateDisk?.(id);
      return ok({ diskId: id, authorizedUsers: [{ type: "token", token: "disk-mount-token" }] });
    }
    if ((m = p.match(/^\/api\/disks\/([^/]+)$/))) {
      const i = this.disks.findIndex((x) => x.id === m![1]);
      if (i < 0) return fail(404, "disk not found");
      if (method === "GET") return ok(this.disks[i]);
      if (method === "DELETE") return this.disks.splice(i, 1), ok(null);
    }
    if (method === "GET" && p === "/api/sandboxes") {
      const labels = url.searchParams.getAll("label").map((l) => l.split("="));
      return ok({ sandboxes: this.sandboxes.filter((s) => labels.every(([k, v]) => s.labels[k!] === v)).map(view) });
    }
    if (method === "POST" && p === "/api/sandboxes") {
      const sb = this.addSandbox({ labels: body.labels, name: body.name, status: "pending", request: body });
      this.afterCreate?.(sb);
      return ok(view(sb));
    }
    if ((m = p.match(/^\/api\/sandboxes\/([^/]+)(?:\/(.+))?$/))) {
      const sb = this.sandboxes.find((s) => s.sandbox_id === m![1]);
      if (!sb || sb.status === "deleted") return fail(404, "sandbox not found");
      const rest = m[2];
      if (method === "GET" && !rest) {
        // A pending sandbox runs by the next look.
        const snapshot = view(sb);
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
    return fail(404, `no route ${method} ${p}`);
  }
}

function view(sb: FakeSandbox) {
  return { sandbox_id: sb.sandbox_id, name: sb.name, status: sb.status, labels: sb.labels, created_at: sb.created_at };
}

function ok(data: unknown): Response {
  return Response.json({ success: true, data });
}

function fail(status: number, error: string): Response {
  return Response.json({ success: false, error }, { status });
}
