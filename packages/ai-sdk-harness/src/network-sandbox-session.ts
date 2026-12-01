import {
  HarnessCapabilityUnsupportedError,
  type HarnessV1NetworkPolicy,
  type HarnessV1NetworkSandboxSession,
  type HarnessV1PortEndpoint,
  type HarnessV1RequestTransformation,
} from "@ai-sdk/harness";
import { ArchilSandboxSession } from "@archildata/ai-sdk";
import type { Experimental_SandboxSession as SandboxSession } from "ai";
import type { CreatedSandboxPortToken, Sandbox, SandboxNetwork } from "disk";
import { ARCHIL_PROVIDER_ID, toArchilNetwork, hostScopedTransformations } from "./network-policy.js";

const PORT_TOKEN_HEADER = "X-Archil-Token";

interface NetworkState {
  /** The harness policy, or null while the sandbox's own policy applies. */
  policy: HarnessV1NetworkPolicy | null;
  transformations: HarnessV1RequestTransformation[];
}

export interface ArchilNetworkSandboxSessionInput {
  sandbox: Sandbox;
  workingDirectory: string;
  /** Ports the harness may reach; see {@link ArchilNetworkSandboxSession.getPortEndpoint}. */
  ports: ReadonlyArray<number>;
  /** The sandbox's network policy when the session was created. */
  network: SandboxNetwork;
}

/**
 * `HarnessV1NetworkSandboxSession` backed by an Archil sandbox. Its `id` is the
 * sandbox name, which resume looks up.
 *
 * Ports are never exposed publicly: each endpoint carries a port token that
 * Archil's proxy checks. `stop()` pauses the sandbox, keeping memory and
 * processes for resume, and `destroy()` deletes it.
 *
 * Network policy and request transformations are unavailable on sandboxes
 * with Archil's managed free-plan network policy, which cannot be changed, so
 * harness adapters fall back to their own credential handling there.
 */
export class ArchilNetworkSandboxSession
  extends ArchilSandboxSession
  implements HarnessV1NetworkSandboxSession
{
  readonly id: string;
  readonly defaultWorkingDirectory: string;
  readonly setNetworkPolicy?: (policy: HarnessV1NetworkPolicy) => Promise<void>;
  readonly setRequestTransformations?: (
    transformations: ReadonlyArray<HarnessV1RequestTransformation>,
  ) => Promise<void>;
  readonly addRequestTransformations?: (
    transformations: ReadonlyArray<HarnessV1RequestTransformation>,
  ) => Promise<void>;

  private advertisedPorts: number[];
  private readonly portTokens = new Map<number, Promise<CreatedSandboxPortToken>>();
  private readonly baselineNetwork: SandboxNetwork;
  private networkState: NetworkState = { policy: null, transformations: [] };
  private networkQueue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private destroyed = false;

  constructor(input: ArchilNetworkSandboxSessionInput) {
    super(input.sandbox, { workingDirectory: input.workingDirectory });
    this.id = input.sandbox.name;
    this.defaultWorkingDirectory = input.workingDirectory;
    this.advertisedPorts = [...input.ports];
    this.baselineNetwork = input.network;
    if (input.network.managed !== true) {
      this.setNetworkPolicy = async (policy) => {
        await this.updateNetwork((current) => ({ ...current, policy }));
      };
      this.setRequestTransformations = async (transformations) => {
        const replacement = hostScopedTransformations(transformations);
        await this.updateNetwork((current) => ({ ...current, transformations: replacement }));
      };
      this.addRequestTransformations = async (transformations) => {
        const added = hostScopedTransformations(transformations);
        await this.updateNetwork((current) => ({
          ...current,
          transformations: [...current.transformations, ...added],
        }));
      };
    }
  }

  get ports(): ReadonlyArray<number> {
    return this.advertisedPorts;
  }

  restricted(): SandboxSession {
    return new ArchilSandboxSession(this.sandbox, { workingDirectory: this.defaultWorkingDirectory });
  }

  /**
   * Any port can be reached, not only the advertised ones. The first request
   * for a port creates a non-expiring port token, which is reused for the
   * life of this session object and revoked when the port is removed with
   * `setPorts`.
   */
  getPortEndpoint = async ({
    port,
    protocol = "https",
  }: {
    port: number;
    protocol?: "http" | "https" | "ws";
  }): Promise<HarnessV1PortEndpoint> => {
    let token = this.portTokens.get(port);
    if (token === undefined) {
      token = this.sandbox.createPortToken(port);
      this.portTokens.set(port, token);
      token.catch(() => this.portTokens.delete(port));
    }
    const { hostname, token: secret } = await token;
    // Archil terminates TLS for every port hostname.
    return {
      url: `${protocol === "ws" ? "wss" : "https"}://${hostname}`,
      headers: { [PORT_TOKEN_HEADER]: secret },
    };
  };

  /** @deprecated Use `getPortEndpoint`; Archil port endpoints need a token header a bare URL cannot carry. */
  getPortUrl = async (): Promise<string> => {
    throw new HarnessCapabilityUnsupportedError({
      harnessId: ARCHIL_PROVIDER_ID,
      message: "Archil port endpoints require a token header; use getPortEndpoint instead of getPortUrl.",
    });
  };

  setPorts = async (ports: ReadonlyArray<number>, options?: { abortSignal?: AbortSignal }): Promise<void> => {
    options?.abortSignal?.throwIfAborted();
    const kept = new Set(ports);
    const revoked = [...this.portTokens].filter(([port]) => !kept.has(port));
    for (const [port] of revoked) this.portTokens.delete(port);
    this.advertisedPorts = [...ports];
    await Promise.all(
      revoked.map(async ([, token]) => {
        const created = await token.catch(() => undefined);
        if (created) await this.sandbox.deletePortToken(created.id);
      }),
    );
  };

  stop = async (): Promise<void> => {
    if (this.stopped || this.destroyed) return;
    try {
      await this.sandbox.pause();
    } catch (error) {
      // Already paused or stopped by someone else counts as stopped.
      await this.sandbox.refresh();
      if (this.sandbox.status !== "paused" && this.sandbox.status !== "stopped") throw error;
    }
    this.stopped = true;
  };

  destroy = async (): Promise<void> => {
    if (this.destroyed) return;
    await deleteSandbox(this.sandbox);
    this.destroyed = true;
  };

  // Archil replaces the whole policy on every update, so updates run one at a
  // time and the session's state changes only once the sandbox accepts it.
  private updateNetwork(next: (current: NetworkState) => NetworkState): Promise<void> {
    const run = this.networkQueue.then(async () => {
      const state = next(this.networkState);
      await this.sandbox.updateNetwork(toArchilNetwork(this.baselineNetwork, state.policy, state.transformations));
      this.networkState = state;
    });
    this.networkQueue = run.catch(() => {});
    return run;
  }
}

/**
 * Delete a sandbox in any state. Archil deletes only inactive sandboxes, so a
 * live one is stopped first; one that is already gone counts as deleted.
 */
export async function deleteSandbox(sandbox: Sandbox): Promise<void> {
  try {
    await sandbox.refresh();
    if (!["stopped", "exited", "failed", "deleting", "deleted"].includes(sandbox.status)) await sandbox.stop();
    await sandbox.delete();
  } catch (error) {
    if ((error as { status?: unknown }).status !== 404) throw error;
  }
}
