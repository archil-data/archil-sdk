import type { ApiClient } from "./client.js";
import { completedExec, type DiskExecOptions, execVmBody } from "./exec-options.js";
import * as ops from "./generated/operations.js";
import { Disk, type DiskExecStreamOptions, type ExecResult, type ExecStream, streamDiskExec } from "./disk.js";
import type { SandboxProcess } from "./sandbox-process.js";
import type { AuthorizedUser, CreateDiskRequest, DiskResponse } from "./types.js";

export interface ListDisksOptions {
  /** Cap on the total number of disks returned. */
  limit?: number;
  /** Resume listing from a previous page's `nextCursor`. */
  cursor?: string;
  name?: string;
}

export interface DiskListPage {
  disks: Disk[];
  /**
   * Set when more disks remain beyond this page; pass it back as `cursor` to
   * fetch the next one. Undefined on the last page.
   */
  nextCursor?: string;
}

/** Server-side maximum page size for GET /api/disks. */
const DISK_PAGE_LIMIT = 100;

export interface CreateDiskResult {
  disk: Disk;
  token: string | null;
  tokenIdentifier: string | null;
  authorizedUsers: AuthorizedUser[];
}

export class Disks {
  /** @internal */
  private readonly _client: ApiClient;
  /** @internal */
  private readonly _region: string;
  /** @internal */
  private readonly _s3BaseUrl?: string;

  /** @internal */
  /** @internal */
  private readonly _execStream?: ExecStream;

  /** @internal */
  constructor(client: ApiClient, region: string, s3BaseUrl?: string, execStream?: ExecStream) {
    this._client = client;
    this._region = region;
    this._s3BaseUrl = s3BaseUrl;
    this._execStream = execStream;
  }

  /**
   * List the account's disks. Fetches in cursor-driven pages (bounded server
   * work per request) and follows `nextCursor` until exhausted, so the result
   * is complete even for very large accounts. Use `limit` to cap the total, or
   * {@link listPage} to walk pages yourself.
   */
  async list(opts?: ListDisksOptions): Promise<Disk[]> {
    if (opts?.name !== undefined) {
      return (await this.listPage(opts)).disks;
    }

    const limit = opts?.limit;
    let cursor = opts?.cursor;
    const disks: Disk[] = [];
    for (;;) {
      const remaining = limit === undefined ? undefined : limit - disks.length;
      if (remaining !== undefined && remaining <= 0) {
        return disks;
      }
      const pageLimit = remaining === undefined ? DISK_PAGE_LIMIT : Math.min(remaining, DISK_PAGE_LIMIT);
      const page = await this.listPage({ limit: pageLimit, cursor });
      // A server that predates pagination ignores `limit` and returns the full
      // list; slice so the cap still holds.
      disks.push(...(remaining === undefined ? page.disks : page.disks.slice(0, remaining)));
      // A repeated cursor means no forward progress — never loop forever.
      if (!page.nextCursor || page.nextCursor === cursor) {
        return disks;
      }
      cursor = page.nextCursor;
    }
  }

  /**
   * Fetch a single page of disks. `nextCursor` on the result resumes the
   * listing (it can also be persisted, e.g. across requests of a paginated UI).
   */
  async listPage(opts?: ListDisksOptions): Promise<DiskListPage> {
    const { data, nextCursor } = await ops.listDisks(this._client, {
      params: { query: { limit: opts?.limit, cursor: opts?.cursor, name: opts?.name } },
    });
    // `?? []`: an empty account serializes as JSON null (Go nil slice).
    const disks = ((data ?? []) as DiskResponse[]).map(
      (d) => new Disk(d, this._client, this._region, this._s3BaseUrl, this._execStream),
    );
    return nextCursor ? { disks, nextCursor } : { disks };
  }

  /**
   * Iterate the account's disks a page at a time, following `nextCursor`.
   * Each page's `nextCursor` can be saved to resume listing later. `pageSize`
   * defaults to, and is capped at, the server's maximum page size.
   */
  async *listPages(opts: { cursor?: string; pageSize?: number } = {}): AsyncGenerator<DiskListPage> {
    const limit = Math.min(opts.pageSize ?? DISK_PAGE_LIMIT, DISK_PAGE_LIMIT);
    let cursor = opts.cursor;
    for (;;) {
      const page = await this.listPage({ limit, cursor });
      yield page;
      // A repeated cursor means no forward progress — never loop forever.
      if (!page.nextCursor || page.nextCursor === cursor) return;
      cursor = page.nextCursor;
    }
  }

  async get(id: string): Promise<Disk> {
    const { data } = await ops.getDisk(this._client, { params: { path: { id } } });
    return new Disk(data, this._client, this._region, this._s3BaseUrl, this._execStream);
  }

  /**
   * Create a new disk with an auto-generated mount token.
   *
   * Returns the Disk, the one-time token (save it — it cannot be retrieved
   * again), and the token identifier for later management.
   *
   * `rootAttrs` sets the POSIX owner and mode of the disk's root directory
   * (e.g. `{ uid: 1000, gid: 1000, mode: 0o755 }` so an unprivileged process
   * can create entries under the mount root without a post-mount `chown`).
   * Creation-time only.
   */
  async create(req: CreateDiskRequest): Promise<CreateDiskResult> {
    const { data: resp } = await ops.createDisk(this._client, { body: req });
    if (!resp.diskId) {
      throw new Error("API returned success but no diskId");
    }

    const authorizedUsers = resp.authorizedUsers ?? [];
    const tokenUser = authorizedUsers.find((u) => u.token);

    const disk = await this.get(resp.diskId);
    return {
      disk,
      token: tokenUser?.token ?? null,
      tokenIdentifier: tokenUser?.identifier ?? null,
      authorizedUsers,
    };
  }

  /**
   * Execute a command on a disk that is already known to exist. Accepts the
   * disk ID directly so callers that do not need its metadata can execute
   * without fetching the disk first.
   */
  exec(id: string, command: string, options?: DiskExecOptions & { stream?: false }): Promise<ExecResult>;
  /** Stream an exec of the disk with this ID, as a streamed `disk.exec` does. */
  exec(id: string, command: string, options: DiskExecStreamOptions): Promise<SandboxProcess>;
  async exec(
    id: string,
    command: string,
    options?: (DiskExecOptions & { stream?: false }) | DiskExecStreamOptions,
  ): Promise<ExecResult | SandboxProcess> {
    if (options?.stream) return streamDiskExec(this._execStream, id, command, options);
    const startedAt = Date.now();
    return completedExec(
      this._client,
      await ops.execDisk(this._client, {
        params: { path: { id } },
        body: { ...execVmBody(options), authTags: options?.authTags, command },
      }),
      startedAt,
    );
  }
}
