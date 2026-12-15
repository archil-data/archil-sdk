import type { components } from "@archildata/api-types";
import type { ApiClient } from "./client.js";
import {
  ServiceTemplates,
  type DiskServiceTemplateParams,
  type TemplateOptions,
  type TemplateSecrets,
} from "./generated/service-templates.js";
import * as ops from "./generated/operations.js";

type Schemas = components["schemas"];
export type DiskServiceTemplateId = keyof DiskServiceTemplateParams;

export interface DiskServiceMount {
  /** Defaults to the owning disk. */
  diskId?: string;
  /** Absolute path in the service. Defaults to /mnt/archil. */
  path?: string;
  subdirectory?: string;
  readOnly?: boolean;
}

export interface UpdateDiskServiceOptions {
  /** For a template, supply only the params to change. */
  params?: Record<string, unknown>;
  baseImage?: string;
  imageId?: string;
  command?: string[];
  args?: string[];
  workingDir?: string;
  env?: Record<string, string>;
  port?: number;
  /** For custom services, token requires the HTTP X-Archil-Token header. */
  authMode?: "public" | "token";
  stopSignal?: string;
  stopTimeoutSeconds?: number;
}

type TemplateInstall = {
  [Id in DiskServiceTemplateId]: { template: Id; params?: DiskServiceTemplateParams[Id] }
}[DiskServiceTemplateId];

type RuntimeOptions = Omit<UpdateDiskServiceOptions, "params"> & { mounts?: DiskServiceMount[] };
type CustomInstall = RuntimeOptions & {
  port: number;
  template?: never;
  params?: never;
} & ({ baseImage: string; imageId?: never } | { imageId: string; baseImage?: never });

export type InstallDiskServiceOptions = {
  name: string;
  /** Wait for the service to start. Check status on the returned service. */
  wait?: boolean;
} & (CustomInstall | (TemplateInstall & { [K in keyof RuntimeOptions]?: never }));

interface ServiceDetails {
  id: string;
  owner: Schemas["DiskServiceOwner"];
  name: string;
  hostname: string;
  status: string;
  template?: string;
  templateVersion?: number;
  params?: Record<string, unknown>;
  /** Generated credentials are available only on the call that created them. */
  secrets?: Record<string, string>;
  port: number;
  authMode: "public" | "token";
  createdAt: Date;
  updatedAt: Date;
}

export interface DiskService extends ServiceDetails {
  /** Image and launch settings are available on custom services only. */
  baseImage?: string;
  imageId?: string;
  command?: string[];
  args?: string[];
  workingDir?: string;
  mounts?: DiskServiceMount[];
  stopSignal?: string;
  stopTimeoutSeconds?: number;
}

export interface DiskServiceToken {
  id: string;
  serviceId: string;
  createdAt: Date;
  expiresAt?: Date;
}

export interface CreatedDiskServiceToken extends DiskServiceToken {
  hostname: string;
  /** Send in X-Archil-Token. Save it now, as later reads omit it. */
  token: string;
}

function updateBody(options: UpdateDiskServiceOptions): Omit<Schemas["UpdateDiskServiceRequest"], "startup_probe"> {
  return {
    params: options.params,
    base_image: options.baseImage,
    image_id: options.imageId,
    command: options.command,
    args: options.args,
    working_dir: options.workingDir,
    env: options.env,
    port: options.port,
    auth_mode: options.authMode,
    stop_signal: options.stopSignal,
    stop_timeout_seconds: options.stopTimeoutSeconds,
  };
}

function serviceFromWire(data: Schemas["DiskServiceResponse"]): DiskService {
  const service: DiskService = {
    id: data.service_id,
    owner: data.owner,
    name: data.name,
    hostname: data.hostname,
    status: data.status,
    template: data.template,
    templateVersion: data.template_version,
    params: data.params,
    port: data.port,
    authMode: data.auth_mode,
    createdAt: new Date(data.created_at),
    updatedAt: new Date(data.updated_at),
  };
  if (!data.template) {
    service.baseImage = data.base_image;
    service.imageId = data.image_id;
    service.command = data.command;
    service.args = data.args;
    service.workingDir = data.working_dir;
    service.mounts = (data.mounts ?? []).map(mount => ({
      diskId: mount.disk_id,
      path: mount.path,
      subdirectory: mount.subdirectory,
      readOnly: mount.read_only,
    }));
    service.stopSignal = data.stop_signal;
    service.stopTimeoutSeconds = data.stop_timeout_seconds;
  }
  // Keep generated credentials out of JSON and routine object inspection.
  if (data.secrets) Object.defineProperty(service, "secrets", { value: data.secrets });
  return service;
}

function tokenFromWire(data: Schemas["DiskServiceToken"]): DiskServiceToken {
  return {
    id: data.id,
    serviceId: data.service_id,
    createdAt: new Date(data.created_at),
    expiresAt: data.expires_at ? new Date(data.expires_at) : undefined,
  };
}

/** A snapshot with operations bound to this template and service ID. */
export type TemplateService<T extends DiskServiceTemplateId> = Omit<ServiceDetails, "secrets" | "params" | "template"> & {
  readonly template: T;
  readonly params: Omit<TemplateOptions[T], keyof TemplateSecrets[T]>;
  /** Only populated when this install or update generated a credential. */
  readonly secrets: TemplateSecrets[T];
  toJSON(): Omit<ServiceDetails, "secrets">;
  update(options: TemplateOptions[T]): Promise<TemplateService<T>>;
  createToken(options?: { ttl?: string }): Promise<CreatedDiskServiceToken>;
  listTokens(): Promise<DiskServiceToken[]>;
  deleteToken(tokenId: string): Promise<void>;
  delete(): Promise<void>;
};

// Convert only the template helpers' top-level keys. The generic API uses
// parameter names directly and may also carry structured values.
function templateParams(options: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [
    key.replace(/[A-Z]/g, c => "_" + c.toLowerCase()), value,
  ]));
}

function templateFields(fields: Record<string, unknown> = {}) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), value,
  ]));
}

function templateHandle<T extends DiskServiceTemplateId>(
  services: DiskServices,
  template: T,
  service: DiskService,
): TemplateService<T> {
  const id = service.id;
  const snapshot = {
    ...service,
    template,
    params: templateFields(service.params) as TemplateService<T>["params"],
  };
  const handle: TemplateService<T> = {
    ...snapshot,
    toJSON: () => snapshot,
    secrets: templateFields(service.secrets) as TemplateSecrets[T],
    async update(options) {
      const updated = await services.update(id, { params: templateParams(options) });
      return templateHandle(services, template, updated);
    },
    createToken: options => services.createToken(id, options),
    listTokens: () => services.listTokens(id),
    deleteToken: tokenId => services.deleteToken(id, tokenId),
    delete: () => services.delete(id),
  };
  Object.defineProperty(handle, "secrets", { enumerable: false });
  return handle;
}

/** Services installed on a single disk. */
export class DiskServices extends ServiceTemplates {
  /** @internal */
  constructor(private readonly client: ApiClient, private readonly diskId: string) {
    super();
  }

  protected async installTemplate<T extends DiskServiceTemplateId>(
    name: string, template: T, options: TemplateOptions[T] & { wait?: boolean },
  ): Promise<TemplateService<T>> {
    const { wait, ...params } = options;
    const service = await this.installBody({ name, template, params: templateParams(params) }, wait);
    return templateHandle(this, template, service);
  }

  async install(options: InstallDiskServiceOptions): Promise<DiskService> {
    return this.installBody({
      name: options.name,
      template: options.template,
      ...updateBody(options),
      mounts: options.mounts?.map(mount => ({
        disk_id: mount.diskId,
        path: mount.path,
        subdirectory: mount.subdirectory,
        read_only: mount.readOnly,
      })),
    }, options.wait);
  }

  private async installBody(body: Schemas["CreateDiskServiceRequest"], wait?: boolean): Promise<DiskService> {
    const { data } = await ops.installDiskService(this.client, {
      params: { path: { id: this.diskId }, query: { wait } },
      body,
    });
    return serviceFromWire(data);
  }

  async list(): Promise<DiskService[]> {
    const { data } = await ops.listDiskServices(this.client, { params: { path: { id: this.diskId } } });
    return (data.services ?? []).map(serviceFromWire);
  }

  async get(serviceId: string): Promise<DiskService> {
    const { data } = await ops.getDiskService(this.client, {
      params: { path: { id: this.diskId, service_id: serviceId } },
    });
    return serviceFromWire(data);
  }

  /** Change only the supplied fields. A runtime change takes effect on the next connection. */
  async update(serviceId: string, options: UpdateDiskServiceOptions): Promise<DiskService> {
    const { data } = await ops.updateDiskService(this.client, {
      params: { path: { id: this.diskId, service_id: serviceId } },
      body: updateBody(options),
    });
    return serviceFromWire(data);
  }

  async delete(serviceId: string): Promise<void> {
    await ops.deleteDiskService(this.client, { params: { path: { id: this.diskId, service_id: serviceId } } });
  }

  /** Omit ttl for a token that lasts until revoked, or pass a duration such as "24h". */
  async createToken(serviceId: string, options: { ttl?: string } = {}): Promise<CreatedDiskServiceToken> {
    const { data } = await ops.createDiskServiceToken(this.client, {
      params: { path: { id: this.diskId, service_id: serviceId } },
      body: { ttl: options.ttl },
    });
    if (!data?.token || !data.id) {
      throw new Error("Server did not return a disk service token and ID");
    }
    const created = { ...tokenFromWire(data), hostname: data.hostname, token: data.token };
    Object.defineProperty(created, "token", { enumerable: false });
    return created;
  }

  async listTokens(serviceId: string): Promise<DiskServiceToken[]> {
    const { data } = await ops.listDiskServiceTokens(this.client, {
      params: { path: { id: this.diskId, service_id: serviceId } },
    });
    return (data.tokens ?? []).map(tokenFromWire);
  }

  async deleteToken(serviceId: string, tokenId: string): Promise<void> {
    await ops.deleteDiskServiceToken(this.client, {
      params: { path: { id: this.diskId, service_id: serviceId, token_id: tokenId } },
    });
  }
}
