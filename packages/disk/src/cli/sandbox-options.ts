import type { SandboxProcessStartOptions } from "../sandbox-process.js";
import type { SandboxTimeoutAction } from "../sandbox.js";
import type { CreateSandboxRequest } from "../sandboxes.js";
import { DESKTOP_IMAGE, DESKTOP_MAX_TTL_SECONDS, DESKTOP_MEMORY_MIB, DESKTOP_VCPUS } from "../sandbox-desktop.js";

const DEFAULT_IMAGE = "ubuntu:26.04";

export interface CreateSandboxCliOptions {
  vcpuCount?: string;
  memSizeMib?: string;
  baseImage?: string;
  maxTtlSeconds?: string;
  idleTtlSeconds?: string;
  onTimeout?: string;
  maxConcurrentProcesses?: string;
  env: string[];
  desktop?: boolean;
}

export function validateSandboxName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const value = name.trim();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) {
    throw new Error("Name must be 1–63 lowercase letters, numbers, or hyphens and cannot start or end with a hyphen");
  }
  return value;
}

export function optionalInteger(value: string | undefined, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function optionalTimeoutAction(value: string | undefined): SandboxTimeoutAction | undefined {
  if (value === undefined || value === "pause" || value === "delete") return value;
  throw new Error("On timeout must be 'pause' or 'delete'");
}

export function parseEnvironment(entries: string[]): Record<string, string> | undefined {
  if (entries.length === 0) return undefined;
  const environment: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new Error(`Invalid environment entry '${entry}'; use NAME=value`);
    const name = entry.slice(0, separator);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid environment variable name '${name}'`);
    }
    environment[name] = entry.slice(separator + 1);
  }
  return environment;
}

export function parseCreateSandboxOptions(name: string | undefined, options: CreateSandboxCliOptions): CreateSandboxRequest {
  const desktop = options.desktop ?? false;
  return {
    name: validateSandboxName(name),
    vcpuCount: optionalInteger(options.vcpuCount, "CPU count", 1, 32) ?? (desktop ? DESKTOP_VCPUS : undefined),
    memSizeMiB: optionalInteger(options.memSizeMib, "Memory", 256, 65_536) ?? (desktop ? DESKTOP_MEMORY_MIB : undefined),
    baseImage: options.baseImage ?? (desktop ? DESKTOP_IMAGE : DEFAULT_IMAGE),
    maxTtlSeconds: optionalInteger(options.maxTtlSeconds, "Max TTL", 1, 2_147_483_647)
      ?? (desktop ? DESKTOP_MAX_TTL_SECONDS : undefined),
    // Viewer traffic doesn't count as activity, so an idle timeout would pause
    // a desktop while someone is using it.
    idleTtlSeconds: optionalInteger(options.idleTtlSeconds, "Idle TTL", 0, 86_400) ?? (desktop ? 0 : undefined),
    onTimeout: optionalTimeoutAction(options.onTimeout),
    maxConcurrentExecs: optionalInteger(options.maxConcurrentProcesses, "Max concurrent processes", 1, 1024),
    env: parseEnvironment(options.env),
  };
}

export function parseRunOptions(options: { env: string[]; timeout?: string; user?: string }): Pick<SandboxProcessStartOptions, "env" | "timeoutSeconds" | "user"> {
  return {
    env: parseEnvironment(options.env),
    timeoutSeconds: optionalInteger(options.timeout, "Timeout", 1, 2_147_483_647),
    user: options.user,
  };
}
