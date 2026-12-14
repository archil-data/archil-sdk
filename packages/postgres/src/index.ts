const REGION_URLS: Readonly<Record<string, string>> = {
  "aws-us-east-1": "https://control.green.us-east-1.aws.prod.archil.com",
  "aws-us-west-2": "https://control.green.us-west-2.aws.prod.archil.com",
  "aws-eu-west-1": "https://control.green.eu-west-1.aws.prod.archil.com",
  "gcp-us-central1": "https://control.blue.us-central1.gcp.prod.archil.com",
};

const PORT = 443;

export interface PostgresOptions {
  /** Defaults to the ARCHIL_API_KEY environment variable. */
  apiKey?: string;
  /** Defaults to the ARCHIL_REGION environment variable. */
  region?: string;
  /** The API's base URL, in place of the region's. */
  baseUrl?: string;
  /** Replaces the global fetch. */
  fetch?: typeof fetch;
}

export type DatabaseStatus =
  "pending" | "running" | "paused" | "stopped" | (string & {});

export interface CreateDatabaseOptions {
  /** Unique among the account's databases: 1-63 letters, digits, `-` or `_`. */
  name?: string;
}

export class ArchilPostgresError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ArchilPostgresError";
  }
}

interface InstanceWire {
  id: string;
  name?: string;
  status: string;
  created_at: string;
  outputs: Record<string, string>;
}

export class PostgresDatabase {
  readonly id: string;
  readonly name: string | undefined;
  readonly status: DatabaseStatus;
  readonly createdAt: Date;
  readonly host: string;
  readonly port = PORT;
  readonly database: string;
  readonly username: string;
  /** Present on a database from `createDatabase` or `getDatabase`; `listDatabases` leaves it out. */
  readonly password: string | undefined;

  /** @internal */
  constructor(
    wire: InstanceWire,
    private readonly client: PostgresClient,
  ) {
    this.id = wire.id;
    this.name = wire.name;
    this.status = wire.status;
    this.createdAt = new Date(wire.created_at);
    this.host = wire.outputs.host ?? "";
    this.database = wire.outputs.database ?? "";
    this.username = wire.outputs.username ?? "";
    this.password = wire.outputs.password;
  }

  /** A `postgresql://` URL that verifies the server's certificate. Needs the password. */
  get connectionString(): string {
    if (this.password === undefined) {
      throw new Error(
        `Database ${this.id} has no password here; get it with getDatabase(id)`,
      );
    }
    const user = encodeURIComponent(this.username);
    const password = encodeURIComponent(this.password);
    return `postgresql://${user}:${password}@${this.host}:${this.port}/${encodeURIComponent(this.database)}?sslmode=verify-full`;
  }

  /** Deletes the database and its data. Deleting one that is already gone is no error. */
  delete(): Promise<void> {
    return this.client.delete(this.id);
  }

  toJSON() {
    const { client: _client, password: _password, ...rest } = this;
    return rest;
  }
}

export class PostgresClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(opts: PostgresOptions = {}) {
    const apiKey = opts.apiKey ?? envVar("ARCHIL_API_KEY");
    if (!apiKey) {
      throw new Error(
        "Missing API key: pass apiKey in options or set ARCHIL_API_KEY environment variable",
      );
    }
    let baseUrl = opts.baseUrl;
    if (!baseUrl) {
      const region = opts.region ?? envVar("ARCHIL_REGION");
      if (!region) {
        throw new Error(
          "Missing region: pass region in options or set ARCHIL_REGION environment variable",
        );
      }
      baseUrl = REGION_URLS[region];
      if (!baseUrl) {
        throw new Error(
          `Unknown region "${region}". Valid regions: ${Object.keys(REGION_URLS).join(", ")}`,
        );
      }
    }
    this.#apiKey = apiKey;
    this.#baseUrl = baseUrl.replace(/\/$/, "");
    this.#fetch = opts.fetch ?? fetch;
  }

  async create(opts: CreateDatabaseOptions = {}): Promise<PostgresDatabase> {
    const created = await this.#request<InstanceWire>(
      "POST",
      "/api/apps/postgres/instances",
      {
        name: opts.name,
      },
    );
    return new PostgresDatabase(created, this);
  }

  async get(id: string): Promise<PostgresDatabase> {
    const wire = await this.#request<InstanceWire>(
      "GET",
      `/api/app-instances/${encodeURIComponent(id)}?include_secrets=true`,
    );
    return new PostgresDatabase(wire, this);
  }

  async list(): Promise<PostgresDatabase[]> {
    const { instances } = await this.#request<{ instances: InstanceWire[] }>(
      "GET",
      "/api/apps/postgres/instances",
    );
    return instances.map((wire) => new PostgresDatabase(wire, this));
  }

  async delete(id: string): Promise<void> {
    try {
      await this.#request(
        "DELETE",
        `/api/app-instances/${encodeURIComponent(id)}`,
      );
    } catch (err) {
      if (err instanceof ArchilPostgresError && err.status === 404) return;
      throw err;
    }
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    let json:
      | { success?: boolean; data?: T; error?: string; code?: string }
      | undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!response.ok || !json?.success) {
      throw new ArchilPostgresError(
        json?.error ??
          (text || `${method} ${path} failed with ${response.status}`),
        response.status,
        json?.code,
      );
    }
    return json.data as T;
  }
}

let defaultOptions: PostgresOptions | undefined;
let defaultClient: PostgresClient | undefined;

/** Sets the credentials the top-level functions use, in place of ARCHIL_API_KEY and ARCHIL_REGION. */
export function configure(options: PostgresOptions): void {
  defaultOptions = options;
  defaultClient = undefined;
}

function client(): PostgresClient {
  defaultClient ??= new PostgresClient(defaultOptions);
  return defaultClient;
}

/**
 * Creates a database and returns without waiting for it to start: the first
 * connection waits until it accepts connections.
 */
export function createDatabase(
  opts?: CreateDatabaseOptions,
): Promise<PostgresDatabase> {
  return client().create(opts);
}

/** Gets a database with its password. */
export function getDatabase(id: string): Promise<PostgresDatabase> {
  return client().get(id);
}

/** Lists the account's databases, oldest first, without their passwords. */
export function listDatabases(): Promise<PostgresDatabase[]> {
  return client().list();
}

function envVar(name: string): string | undefined {
  return typeof process !== "undefined" && process.env
    ? process.env[name]
    : undefined;
}
