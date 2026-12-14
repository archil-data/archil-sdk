import { ArchilApiError, type Archil } from "disk";
import { appRequest } from "disk/internal/apps";

const PORT = 443;

export type DatabaseStatus =
  "pending" | "running" | "paused" | "stopped" | (string & {});

export interface CreateDatabaseOptions {
  /** Unique among the account's databases: 1-63 letters, digits, `-` or `_`. */
  name?: string;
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
  /** Present on a database from `create` or `get`; `list` leaves it out. */
  readonly password: string | undefined;

  /** @internal */
  constructor(
    wire: InstanceWire,
    private readonly databases: PostgresDatabases,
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
    return this.databases.delete(this.id);
  }

  toJSON() {
    const { databases: _databases, password: _password, ...rest } = this;
    return rest;
  }
}

/** Postgres databases in the account of an Archil client. */
export class PostgresDatabases {
  /** @internal */
  constructor(private readonly archil: Archil | undefined) {}

  /**
   * Creates a database and returns without waiting for it to start: the first
   * connection waits until it accepts connections.
   */
  async create(opts: CreateDatabaseOptions = {}): Promise<PostgresDatabase> {
    const created = await appRequest<InstanceWire>(this.archil, {
      method: "POST",
      path: "/api/apps/{app}/instances",
      pathParams: { app: "postgres" },
      body: { name: opts.name },
      retry: "connect",
    });
    return new PostgresDatabase(created, this);
  }

  /** Gets a database with its password. */
  async get(id: string): Promise<PostgresDatabase> {
    const wire = await appRequest<InstanceWire>(this.archil, {
      method: "GET",
      path: "/api/app-instances/{id}",
      pathParams: { id },
      query: { include_secrets: true },
      retry: "transient",
    });
    return new PostgresDatabase(wire, this);
  }

  /** Lists the account's databases, oldest first, without their passwords. */
  async list(): Promise<PostgresDatabase[]> {
    const { instances } = await appRequest<{ instances: InstanceWire[] }>(
      this.archil,
      {
        method: "GET",
        path: "/api/apps/{app}/instances",
        pathParams: { app: "postgres" },
        retry: "transient",
      },
    );
    return instances.map((wire) => new PostgresDatabase(wire, this));
  }

  /** Deletes a database and its data. Deleting one that is already gone is no error. */
  async delete(id: string): Promise<void> {
    try {
      await appRequest(this.archil, {
        method: "DELETE",
        path: "/api/app-instances/{id}",
        pathParams: { id },
        retry: "connect",
      });
    } catch (err) {
      if (err instanceof ArchilApiError && err.status === 404) return;
      throw err;
    }
  }
}

/**
 * Postgres databases for an Archil client, with its API key and region. Keep
 * the result to make several calls. The top-level functions use the client
 * behind disk's own top-level functions instead.
 */
export function postgres(archil: Archil): PostgresDatabases {
  return new PostgresDatabases(archil);
}

// No client: each call uses disk's default client, so configure() and the
// environment apply as they do to createDisk().
const defaultDatabases = new PostgresDatabases(undefined);

/**
 * Creates a database and returns without waiting for it to start: the first
 * connection waits until it accepts connections.
 */
export function createDatabase(
  opts?: CreateDatabaseOptions,
): Promise<PostgresDatabase> {
  return defaultDatabases.create(opts);
}

/** Gets a database with its password. */
export function getDatabase(id: string): Promise<PostgresDatabase> {
  return defaultDatabases.get(id);
}

/** Lists the account's databases, oldest first, without their passwords. */
export function listDatabases(): Promise<PostgresDatabase[]> {
  return defaultDatabases.list();
}

/** Deletes a database and its data. Deleting one that is already gone is no error. */
export function deleteDatabase(id: string): Promise<void> {
  return defaultDatabases.delete(id);
}
