import { ArchilError } from "@archildata/core";
import { ArchilGitError, statusCode } from "./errors.js";

export interface Instance {
  app: string;
  id: string;
  name?: string;
  created_at: string;
  outputs: Record<string, string>;
}

export interface Apps {
  create(name: string): Promise<Instance>;
  list(): Promise<Instance[]>;
  get(id: string, secrets: boolean): Promise<Instance>;
  delete(id: string): Promise<void>;
}

export async function appCall<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ArchilError) {
      throw new ArchilGitError(err.message, err.status, err.code ?? statusCode(err.status), err.requestId);
    }
    throw new ArchilGitError(err instanceof Error ? err.message : String(err), 0, "network_error");
  }
}

export function remote(instance: Instance, id?: string): URL {
  if (instance.app !== "git" || (id !== undefined && id !== instance.id)) {
    throw new ArchilGitError("Git repository not found", 404, "not_found");
  }
  const url = instance.outputs?.remote_url;
  if (!url || !/^https:\/\/[^/?#@\\\s]+\/repo\.git$/.test(url) || !URL.canParse(url)) {
    throw new ArchilGitError("Invalid Git app remote", 0, "invalid_instance");
  }
  return new URL(url);
}
